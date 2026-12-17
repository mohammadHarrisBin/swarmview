import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  AgentEventDraftSchema,
  AgentEventSchema,
  ClientMessageSchema,
  DEFAULT_SERVER_PORT,
  DEV_EMIT_PATH,
  ROLE_AGENT_IDS,
  ROLE_COLORS,
  WaitlistRequestSchema,
  WS_PATH,
  type AgentEvent,
  type AgentEventDraft,
  type AgentEventInput,
  type HealthResponse,
  type RegisterTargetsMessage,
  type Scenario,
  type TargetSource,
} from "@swarmview/protocol";
import type { LlmConfig } from "./analyst";
import { BridgeHub } from "./bridge";
import { SwarmEngine, type EngineTimings } from "./engine";
import { makeLogger, type Logger } from "./log";
import { MarketFeed } from "./market";
import { addToWaitlist, appendEvent, listRuns, readRun } from "./persistence";

export const SERVER_VERSION = "0.1.0";

interface ClientInfo {
  kind: "stream" | "android" | "dev";
  connectedAt: string;
}

export interface RuntimeState {
  seq: number;
  runId: string;
  startedAt: string;
}

export interface SwarmServerOptions {
  port?: number;
  host?: string;
  dryRun?: boolean;
  allowDevEmit?: boolean;
  runId?: string;
  logSink?: Logger;
  dataDir?: string;
  persist?: boolean;
  llm?: LlmConfig;
  market?: MarketFeed;
  symbol?: string;
  simulateFeed?: boolean;
  goal?: string;
  paused?: boolean;
  scenario?: Scenario;
  timings?: Partial<EngineTimings>;
}

export interface SwarmServer {
  readonly port: number;
  readonly state: RuntimeState;
  readonly engine: SwarmEngine;
  readonly httpServer: http.Server;
  emitDraft(draft: AgentEventDraft): AgentEvent;
  close(): Promise<void>;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type",
};

const MAX_WAITLIST_BODY = 16_384;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...CORS,
  });
  res.end(JSON.stringify(body));
}

/** Reads a small request body as UTF-8; resolves null when oversized or errored. */
function readBody(req: http.IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(null));
    req.on("aborted", () => finish(null));
  });
}

export function createSwarmServer(options: SwarmServerOptions = {}): SwarmServer {
  const requestedPort = options.port ?? Number(process.env.PORT ?? DEFAULT_SERVER_PORT);
  const host = options.host ?? process.env.HOST ?? "0.0.0.0";
  const allowDevEmit = options.allowDevEmit ?? (process.env.ALLOW_DEV_EMIT ?? "true").toLowerCase() !== "false";
  const dryRun = options.dryRun ?? (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
  const dataDir = options.dataDir ?? (process.env.DATA_DIR?.trim() || "data");
  const persist = options.persist ?? true;
  const runId = options.runId ?? `run-${Date.now()}`;
  const log = makeLogger("server", options.logSink);

  const state: RuntimeState = {
    seq: 0,
    runId,
    startedAt: new Date().toISOString(),
  };

  const clients = new Map<WebSocket, ClientInfo>();
  const bridge = new BridgeHub();
  const engineRef: { current: SwarmEngine | null } = { current: null };

  const symbol = (options.symbol ?? process.env.SYMBOL ?? "BTCUSDT").toUpperCase();
  const forceSimulated =
    options.simulateFeed ?? (process.env.SIMULATED_FEED ?? "").trim().toLowerCase() === "true";
  const market = options.market ?? new MarketFeed({ symbol, forceSimulated });

  function stampInput(input: AgentEventInput): AgentEvent {
    const role = input.role;
    const seq = state.seq + 1;
    const event: AgentEvent = {
      id: randomUUID(),
      runId: state.runId,
      ts: new Date().toISOString(),
      seq,
      agentId: input.agentId ?? ROLE_AGENT_IDS[role],
      role,
      color: ROLE_COLORS[role],
      status: input.status,
      action: input.action,
      x: input.x,
      y: input.y,
      payload: input.payload ?? {},
      lockHolder: engineRef.current ? engineRef.current.lockHolder : null,
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.box !== undefined ? { box: input.box } : {}),
      ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
    };
    // Validate the complete outbound event, including the role/color invariant.
    return AgentEventSchema.parse(event);
  }

  function emitInput(input: AgentEventInput): AgentEvent {
    let event: AgentEvent;
    try {
      event = stampInput(input);
    } catch (error) {
      log.error("event_validation_failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    state.seq = event.seq;
    broadcast(event);
    if (persist) {
      try {
        appendEvent(dataDir, state.runId, event);
      } catch (error) {
        log.error("persist_failed", { error: error instanceof Error ? error.message : String(error), seq: event.seq });
      }
    }
    log.info("event", {
      seq: event.seq,
      role: event.role,
      action: event.action,
      targetId: event.targetId ?? null,
      lockHolder: event.lockHolder,
    });
    return event;
  }

  function emitDraft(draft: AgentEventDraft): AgentEvent {
    const parsed = AgentEventDraftSchema.parse(draft);
    return emitInput({ ...parsed, payload: parsed.payload ?? {} });
  }

  function pushBridgeState(): void {
    const current = engineRef.current;
    if (!current) return;
    bridge.sendState({
      type: "BRIDGE_STATE",
      killSwitch: current.killSwitch,
      dryRun: current.dryRun,
      scenario: current.scenario,
      goal: current.goal,
      paused: current.paused,
    });
  }

  const engine = new SwarmEngine({
    emit: emitInput,
    log: makeLogger("engine", options.logSink),
    bridge,
    dryRun,
    paused: options.paused ?? false,
    scenario: options.scenario ?? "phone",
    ...(options.goal !== undefined ? { goal: options.goal } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
    market,
    ...(options.timings ? { timings: options.timings } : {}),
    onLockChange: () => pushBridgeState(),
    onStateChange: () => pushBridgeState(),
  });
  engineRef.current = engine;

  /* --------------------------------- HTTP --------------------------------- */

  async function handleWaitlist(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = await readBody(req, MAX_WAITLIST_BODY);
    if (raw === null) {
      sendJson(res, 400, { ok: false, error: "invalid_body" });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
    const parsed = WaitlistRequestSchema.safeParse(json);
    if (!parsed.success) {
      log.error("waitlist_invalid", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
      sendJson(res, 400, {
        ok: false,
        error: "invalid_waitlist",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
      return;
    }
    try {
      const result = addToWaitlist(dataDir, {
        email: parsed.data.email,
        useCase: parsed.data.useCase,
        ts: new Date().toISOString(),
      });
      log.info("waitlist_signup", {
        email: parsed.data.email.toLowerCase(),
        useCase: parsed.data.useCase,
        position: result.position,
        duplicate: result.duplicate,
      });
      sendJson(res, 200, { ok: true, position: result.position });
    } catch (error) {
      log.error("waitlist_failed", { error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { ok: false, error: "waitlist_failed" });
    }
  }

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const health: HealthResponse = {
        ok: true,
        service: "swarmview-server",
        version: SERVER_VERSION,
        DRY_RUN: engine.dryRun,
        dryRun: engine.dryRun,
        killSwitch: engine.killSwitch,
        paused: engine.paused,
        lockHolder: engine.lockHolder,
        scenario: engine.scenario,
        goal: engine.goal,
        goalDone: engine.goalDone,
        runId: state.runId,
        seq: state.seq,
        clients: [...clients.values()].filter((c) => c.kind === "stream" || c.kind === "android").length,
        androidBridgeConnected: bridge.isConnected(),
        androidDevice: engine.androidDevice ?? null,
        targets: engine.targetCounts,
        llm: engine.analystHealth,
        feed: engine.feedHealth,
      };
      sendJson(res, 200, health);
      return;
    }

    if (req.method === "GET" && url.pathname === "/runs") {
      try {
        sendJson(res, 200, { runs: listRuns(dataDir) });
      } catch (error) {
        log.error("runs_list_failed", { error: error instanceof Error ? error.message : String(error) });
        sendJson(res, 500, { ok: false, error: "runs_list_failed" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/runs/")) {
      const rawId = url.pathname.slice("/runs/".length);
      let requestedRunId: string;
      try {
        requestedRunId = decodeURIComponent(rawId);
      } catch {
        sendJson(res, 404, { ok: false, error: "run_not_found" });
        return;
      }
      const run = readRun(dataDir, requestedRunId);
      if (!run) {
        sendJson(res, 404, { ok: false, error: "run_not_found" });
        return;
      }
      sendJson(res, 200, { run: run.summary, events: run.events });
      return;
    }

    if (req.method === "POST" && url.pathname === "/waitlist") {
      void handleWaitlist(req, res);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  });

  /* ------------------------------ WebSocket ------------------------------- */

  const wss = new WebSocketServer({ noServer: true });

  function sendJsonTo(ws: WebSocket, value: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }

  function broadcast(value: unknown): void {
    const raw = JSON.stringify(value);
    for (const [ws, info] of clients) {
      if (info.kind === "dev") continue;
      if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    }
  }

  function handleRegisterTargets(info: ClientInfo, message: RegisterTargetsMessage): void {
    const source: TargetSource = message.source ?? (info.kind === "android" ? "android" : "web");
    engine.registerTargets(source, message);
    log.info("targets_registered", {
      source,
      count: message.targets.length,
      screen: message.screen ?? null,
      ids: message.targets.map((target) => target.targetId).slice(0, 16),
    });
  }

  function handleStreamMessage(ws: WebSocket, raw: string, info: ClientInfo): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      log.error("invalid_json", {
        error: error instanceof Error ? error.message : String(error),
        preview: raw.slice(0, 160),
      });
      sendJsonTo(ws, { type: "ERROR", error: "invalid_json" });
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      log.error("invalid_message", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        preview: raw.slice(0, 160),
      });
      sendJsonTo(ws, { type: "ERROR", error: "invalid_message", issues: parsed.error.issues });
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case "START":
      case "PAUSE":
      case "KILL":
      case "RESET_KILL":
      case "SET_DRY_RUN":
      case "SET_GOAL":
      case "SET_SCENARIO":
        engine.handleCommand(message);
        break;
      case "REGISTER_TARGETS":
        handleRegisterTargets(info, message);
        break;
      case "BRIDGE_HELLO": {
        bridge.handleHello(message.device);
        engine.handleBridgeHello(message.device);
        log.info("bridge_hello", { ...message.device });
        if (info.kind === "android") {
          bridge.sendTo(ws, {
            type: "BRIDGE_STATE",
            killSwitch: engine.killSwitch,
            dryRun: engine.dryRun,
            scenario: engine.scenario,
            goal: engine.goal,
            paused: engine.paused,
          });
        }
        break;
      }
      case "BRIDGE_ACK": {
        bridge.handleAck(message);
        log.info("bridge_ack", { signalId: message.signalId, status: message.status, reason: message.reason ?? null });
        break;
      }
      case "MANUAL_TRADE":
        engine.handleManualTrade(message);
        break;
      case "DEV_EMIT":
        if (info.kind !== "dev") {
          log.error("dev_emit_rejected", { reason: "dev_emit_only_allowed_on_dev_socket" });
          sendJsonTo(ws, { type: "ERROR", error: "dev_emit_not_allowed_here" });
          return;
        }
        try {
          emitDraft(message.event);
        } catch (error) {
          log.error("dev_emit_invalid", { error: error instanceof Error ? error.message : String(error) });
          sendJsonTo(ws, { type: "ERROR", error: "event_validation_failed" });
        }
        break;
    }
  }

  wss.on("connection", (ws, request) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const isAndroid = url.searchParams.get("client") === "android";
    const info: ClientInfo = {
      kind: url.pathname === DEV_EMIT_PATH ? "dev" : isAndroid ? "android" : "stream",
      connectedAt: new Date().toISOString(),
    };
    clients.set(ws, info);
    log.info("ws_connected", { kind: info.kind, total: clients.size });

    if (info.kind === "stream" || info.kind === "android") {
      sendJsonTo(ws, {
        type: "HELLO",
        runId: state.runId,
        seq: state.seq,
        serverTime: new Date().toISOString(),
        dryRun: engine.dryRun,
        killSwitch: engine.killSwitch,
        paused: engine.paused,
        scenario: engine.scenario,
        goal: engine.goal,
        goalDone: engine.goalDone,
        lockHolder: engine.lockHolder,
      });
    }
    if (info.kind === "android") {
      bridge.attach(ws);
      bridge.sendTo(ws, {
        type: "BRIDGE_STATE",
        killSwitch: engine.killSwitch,
        dryRun: engine.dryRun,
        scenario: engine.scenario,
        goal: engine.goal,
        paused: engine.paused,
      });
    }

    ws.on("message", (data) => {
      handleStreamMessage(ws, data.toString(), info);
    });
    ws.on("close", () => {
      clients.delete(ws);
      log.info("ws_disconnected", { kind: info.kind, total: clients.size });
      if (info.kind === "android") {
        bridge.detach(ws);
        if (!bridge.isConnected()) {
          log.info("android_bridge_offline", {});
          engine.handleBridgeDisconnected();
        }
      }
    });
    ws.on("error", (error) => {
      log.error("ws_error", { kind: info.kind, error: error.message });
    });
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const isDev = url.pathname === DEV_EMIT_PATH;
    if (url.pathname !== WS_PATH && !(isDev && allowDevEmit)) {
      log.warn("ws_upgrade_rejected", { path: url.pathname });
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  let actualPort = requestedPort;

  const server: SwarmServer = {
    get port() {
      return actualPort;
    },
    state,
    engine,
    httpServer,
    emitDraft,
    close: () =>
      new Promise<void>((resolve) => {
        engine.close();
        bridge.closeAll();
        for (const ws of clients.keys()) ws.terminate();
        clients.clear();
        let done = 0;
        const maybeResolve = () => {
          done += 1;
          if (done >= 2) resolve();
        };
        wss.close(() => maybeResolve());
        httpServer.close(() => maybeResolve());
        httpServer.closeAllConnections?.();
      }),
  };

  httpServer.on("error", (error) => log.error("http_error", { error: error.message }));
  httpServer.listen(requestedPort, host, () => {
    const address = httpServer.address();
    if (address && typeof address === "object") actualPort = address.port;
    log.info("listening", { host, port: actualPort, ws: WS_PATH, devEmit: allowDevEmit ? DEV_EMIT_PATH : null });
  });

  return server;
}
