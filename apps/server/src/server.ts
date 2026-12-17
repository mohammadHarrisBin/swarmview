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
  WS_PATH,
  type AgentEvent,
  type AgentEventDraft,
  type AgentRole,
  type BridgeHelloMessage,
  type ControlCommand,
  type HealthResponse,
  type RegisterTargetsMessage,
  type Scenario,
  type TargetBox,
  type TargetSource,
} from "@swarmview/protocol";
import { makeLogger, type Logger } from "./log";

export const SERVER_VERSION = "0.1.0";

interface ClientInfo {
  kind: "stream" | "android" | "dev";
  connectedAt: string;
}

interface LastPosition {
  x: number;
  y: number;
  targetId?: string;
  box?: { x: number; y: number; w: number; h: number };
}

export interface RuntimeState {
  dryRun: boolean;
  killSwitch: boolean;
  paused: boolean;
  scenario: Scenario;
  goal: string;
  goalDone: boolean;
  seq: number;
  runId: string;
  lockHolder: AgentRole | null;
  startedAt: string;
  targets: Record<TargetSource, TargetBox[]>;
  targetsUpdatedAt: number;
  androidDevice: BridgeHelloMessage["device"] | null;
}

export interface SwarmServerOptions {
  port?: number;
  host?: string;
  dryRun?: boolean;
  allowDevEmit?: boolean;
  runId?: string;
  logSink?: Logger;
}

export interface SwarmServer {
  readonly port: number;
  readonly state: RuntimeState;
  readonly httpServer: http.Server;
  emitDraft(draft: AgentEventDraft): AgentEvent;
  close(): Promise<void>;
}

const DEFAULT_GOAL = "Open Settings and turn on Wi-Fi";

function normalizeTargets(targets: TargetBox[], source: TargetSource, screen?: string): TargetBox[] {
  return targets.map((target) => ({ ...target, source, screen: target.screen ?? screen }));
}

export function createSwarmServer(options: SwarmServerOptions = {}): SwarmServer {
  const requestedPort = options.port ?? Number(process.env.PORT ?? DEFAULT_SERVER_PORT);
  const host = options.host ?? process.env.HOST ?? "0.0.0.0";
  const allowDevEmit = options.allowDevEmit ?? (process.env.ALLOW_DEV_EMIT ?? "true").toLowerCase() !== "false";
  const log = makeLogger("server", options.logSink);

  const state: RuntimeState = {
    dryRun: options.dryRun ?? (process.env.DRY_RUN ?? "true").toLowerCase() !== "false",
    killSwitch: false,
    paused: false,
    scenario: "phone",
    goal: DEFAULT_GOAL,
    goalDone: false,
    seq: 0,
    runId: options.runId ?? `run-${Date.now()}`,
    lockHolder: null,
    startedAt: new Date().toISOString(),
    targets: { web: [], android: [] },
    targetsUpdatedAt: 0,
    androidDevice: null,
  };

  const clients = new Map<WebSocket, ClientInfo>();
  const lastPositions = new Map<AgentRole, LastPosition>();

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      const health: HealthResponse = {
        ok: true,
        service: "swarmview-server",
        version: SERVER_VERSION,
        DRY_RUN: state.dryRun,
        dryRun: state.dryRun,
        killSwitch: state.killSwitch,
        paused: state.paused,
        lockHolder: state.lockHolder,
        scenario: state.scenario,
        goal: state.goal,
        goalDone: state.goalDone,
        runId: state.runId,
        seq: state.seq,
        clients: [...clients.values()].filter((c) => c.kind === "stream" || c.kind === "android").length,
        androidBridgeConnected: [...clients.values()].some((c) => c.kind === "android"),
        targets: { web: state.targets.web.length, android: state.targets.android.length },
        llm: { configured: false, driver: "heuristic", model: null },
        feed: { symbol: (process.env.SYMBOL ?? "BTCUSDT").toUpperCase(), simulated: true },
      };
      res.writeHead(200, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify(health));
      return;
    }
    res.writeHead(404, { "content-type": "application/json", ...cors });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  const wss = new WebSocketServer({ noServer: true });

  function sendJson(ws: WebSocket, value: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }

  function broadcast(value: unknown): void {
    const raw = JSON.stringify(value);
    for (const [ws, info] of clients) {
      if (info.kind === "dev") continue;
      if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    }
  }

  function currentLockHolder(): AgentRole | null {
    return state.lockHolder;
  }

  function stampDraft(draft: AgentEventDraft): AgentEvent {
    const parsedDraft = AgentEventDraftSchema.parse(draft);
    const role = parsedDraft.role;
    const seq = state.seq + 1;
    const event: AgentEvent = {
      id: randomUUID(),
      runId: state.runId,
      ts: new Date().toISOString(),
      seq,
      agentId: parsedDraft.agentId ?? ROLE_AGENT_IDS[role],
      role,
      color: ROLE_COLORS[role],
      status: parsedDraft.status,
      action: parsedDraft.action,
      x: parsedDraft.x,
      y: parsedDraft.y,
      payload: parsedDraft.payload ?? {},
      lockHolder: currentLockHolder(),
      ...(parsedDraft.targetId !== undefined ? { targetId: parsedDraft.targetId } : {}),
      ...(parsedDraft.box !== undefined ? { box: parsedDraft.box } : {}),
      ...(parsedDraft.reasoning !== undefined ? { reasoning: parsedDraft.reasoning } : {}),
    };
    // Validate the complete outbound event, including the role/color invariant.
    return AgentEventSchema.parse(event);
  }

  function emitDraft(draft: AgentEventDraft): AgentEvent {
    let event: AgentEvent;
    try {
      event = stampDraft(draft);
    } catch (error) {
      log.error("event_validation_failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    state.seq = event.seq;
    lastPositions.set(event.role, {
      x: event.x,
      y: event.y,
      ...(event.targetId !== undefined ? { targetId: event.targetId } : {}),
      ...(event.box !== undefined ? { box: event.box } : {}),
    });
    broadcast(event);
    log.info("event", {
      seq: event.seq,
      role: event.role,
      action: event.action,
      targetId: event.targetId ?? null,
      lockHolder: event.lockHolder,
    });
    return event;
  }

  function emitControlEvent(
    control: "KILL" | "RESET_KILL" | "SET_DRY_RUN" | "SET_GOAL" | "SET_SCENARIO" | "START" | "PAUSE",
    extra: Record<string, unknown> = {},
  ): void {
    const riskPos = lastPositions.get("risk") ?? { x: 0.5, y: 0.5 };
    const isKill = control === "KILL";
    emitDraft({
      role: "risk",
      status: isKill ? "blocked" : "idle",
      action: isKill ? "VETO" : "HOLD",
      x: riskPos.x,
      y: riskPos.y,
      ...(riskPos.targetId !== undefined && control !== "KILL" ? { targetId: riskPos.targetId } : {}),
      ...(riskPos.box !== undefined ? { box: riskPos.box } : {}),
      payload: { control, ...extra },
      reasoning: isKill
        ? "Kill switch engaged — all automation frozen"
        : control === "RESET_KILL"
          ? "Kill switch reset — press Start to resume"
          : control === "START"
            ? "Automation started"
            : control === "PAUSE"
              ? "Automation paused"
              : control === "SET_DRY_RUN"
                ? `DRY_RUN set to ${String(extra.dryRun)}`
                : control === "SET_GOAL"
                  ? `Goal set: ${String(extra.goal ?? state.goal)}`
                  : `Scenario set to ${state.scenario}`,
    });
  }

  function handleCommand(command: ControlCommand): void {
    switch (command.type) {
      case "START":
        if (state.killSwitch) {
          log.warn("command_rejected", { type: "START", reason: "kill_switch_engaged" });
          return;
        }
        state.paused = false;
        emitControlEvent("START");
        break;
      case "PAUSE":
        state.paused = true;
        emitControlEvent("PAUSE");
        break;
      case "KILL":
        state.killSwitch = true;
        state.paused = true;
        emitControlEvent("KILL", { killSwitch: true });
        break;
      case "RESET_KILL":
        state.killSwitch = false;
        emitControlEvent("RESET_KILL", { killSwitch: false });
        break;
      case "SET_DRY_RUN":
        state.dryRun = command.value;
        emitControlEvent("SET_DRY_RUN", { dryRun: command.value });
        break;
      case "SET_GOAL":
        state.goal = command.value;
        state.goalDone = false;
        emitControlEvent("SET_GOAL", { goal: command.value });
        break;
      case "SET_SCENARIO":
        state.scenario = command.value;
        state.goalDone = false;
        emitControlEvent("SET_SCENARIO", { scenario: command.value });
        break;
    }
    log.info("command", { type: command.type, dryRun: state.dryRun, killSwitch: state.killSwitch, paused: state.paused });
  }

  function handleRegisterTargets(info: ClientInfo, message: RegisterTargetsMessage): void {
    const source: TargetSource = message.source ?? (info.kind === "android" ? "android" : "web");
    state.targets[source] = normalizeTargets(message.targets, source, message.screen);
    state.targetsUpdatedAt = Date.now();
    log.info("targets_registered", {
      source,
      count: state.targets[source].length,
      screen: message.screen ?? null,
      ids: state.targets[source].map((t) => t.targetId).slice(0, 12),
    });
  }

  function handleStreamMessage(ws: WebSocket, raw: string, info: ClientInfo): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      log.error("invalid_json", { error: error instanceof Error ? error.message : String(error), preview: raw.slice(0, 160) });
      sendJson(ws, { type: "ERROR", error: "invalid_json" });
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      log.error("invalid_message", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        preview: raw.slice(0, 160),
      });
      sendJson(ws, { type: "ERROR", error: "invalid_message", issues: parsed.error.issues });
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
        handleCommand(message);
        break;
      case "REGISTER_TARGETS":
        handleRegisterTargets(info, message);
        break;
      case "BRIDGE_HELLO":
        state.androidDevice = message.device;
        log.info("bridge_hello", { ...message.device });
        break;
      case "BRIDGE_ACK":
        log.info("bridge_ack", { ...message });
        break;
      case "MANUAL_TRADE":
        log.warn("manual_trade_ignored", { reason: "workers_not_enabled_in_stage_2" });
        break;
      case "DEV_EMIT":
        if (info.kind !== "dev") {
          log.error("dev_emit_rejected", { reason: "dev_emit_only_allowed_on_dev_socket" });
          sendJson(ws, { type: "ERROR", error: "dev_emit_not_allowed_here" });
          return;
        }
        try {
          emitDraft(message.event);
        } catch (error) {
          log.error("dev_emit_invalid", { error: error instanceof Error ? error.message : String(error) });
          sendJson(ws, { type: "ERROR", error: "event_validation_failed" });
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
      sendJson(ws, {
        type: "HELLO",
        runId: state.runId,
        seq: state.seq,
        serverTime: new Date().toISOString(),
        dryRun: state.dryRun,
        killSwitch: state.killSwitch,
        lockHolder: state.lockHolder,
      });
    }

    ws.on("message", (data) => {
      handleStreamMessage(ws, data.toString(), info);
    });
    ws.on("close", () => {
      clients.delete(ws);
      log.info("ws_disconnected", { kind: info.kind, total: clients.size });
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
    httpServer,
    emitDraft,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of clients.keys()) ws.terminate();
        clients.clear();
        wss.close(() => {
          httpServer.close(() => resolve());
        });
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
