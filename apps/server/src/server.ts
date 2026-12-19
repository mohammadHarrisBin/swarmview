import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  AgentEventDraftSchema,
  AgentEventSchema,
  AppSettingsSchema,
  ClientMessageSchema,
  DEFAULT_SERVER_PORT,
  DEV_EMIT_PATH,
  ROLE_AGENT_IDS,
  ROLE_COLORS,
  WaitlistRequestSchema,
  ChatSessionSchema,
  CreateAgentMessageSchema,
  JobSchema,
  SaveRoutineMessageSchema,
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
import { routineView } from "./automation";
import { BridgeHub } from "./bridge";
import { deleteChatSession, loadChats, saveChats, upsertChatSession, type ChatState } from "./chats";
import { loadSettings, saveSettings } from "./config";
import { SwarmEngine, type EngineTimings } from "./engine";
import { makeLogger, type Logger } from "./log";
import { MarketFeed } from "./market";
import { addToWaitlist, appendEvent, listRuns, readRun } from "./persistence";
import { redactAgent, redactSettings, scrubSecrets } from "./redact";
import { buildNetworkInfo, DISCOVERY_PORT, getLanAddresses, startDiscoveryResponder, type DiscoveryResponder } from "./network";
import type { NetworkResponse } from "@swarmview/protocol";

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
  /** How often the server checks scheduled routines (ms). */
  routineTickMs?: number;
  /** Extra browser origins allowed to call the API (besides localhost/127.0.0.1). */
  allowedOrigins?: string[];
  /** UDP discovery port; null disables the responder, undefined uses DISCOVERY_PORT or 47899. */
  discoveryPort?: number | null;
  /** How often the server pings the Android bridge (ms). */
  bridgeHeartbeatMs?: number;
  /** A bridge with no heartbeat/pong for this long is dropped and shown as NO PHONE (ms). */
  bridgeStaleMs?: number;
  /** Called when the HTTP listener fails (for example EADDRINUSE on the port). */
  onListenError?: (error: NodeJS.ErrnoException) => void;
}

export interface SwarmServer {
  readonly port: number;
  /** Bound UDP discovery port, or 0 when discovery is disabled or failed to bind. */
  readonly discoveryPort: number;
  readonly state: RuntimeState;
  readonly engine: SwarmEngine;
  readonly httpServer: http.Server;
  emitDraft(draft: AgentEventDraft): AgentEvent;
  close(): Promise<void>;
}

const CORS = {
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type, accept",
  "access-control-max-age": "600",
};

const MAX_WAITLIST_BODY = 16_384;
const MAX_WS_PAYLOAD = 256 * 1024;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Browser origins allowed to call the API:
 *  - localhost / 127.0.0.1 / ::1 on any port;
 *  - this computer's LAN IPv4 addresses on any port (the UI opened from the LAN);
 *  - any origin listed in ALLOWED_ORIGINS.
 */
export function isOriginAllowed(
  origin: string | undefined,
  extra: string[] = [],
  lanAddresses: string[] = getLanAddresses(),
): boolean {
  if (!origin) return true;
  const candidate = normalizeOrigin(origin);
  if (!candidate) return false;
  if (extra.some((item) => normalizeOrigin(item) === candidate)) return true;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") return true;
    return lanAddresses.some((address) => address.toLowerCase() === host);
  } catch {
    return false;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...CORS,
  });
  res.end(JSON.stringify(body));
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Plain, human-readable health page (GET /status or GET /health with Accept: text/html). */
function sendHealthPage(res: http.ServerResponse, health: HealthResponse): void {
  const rows: Array<[string, string]> = [
    ["Server", `${health.service} v${health.version}`],
    ["Started", health.startedAt ? `${health.startedAt}${health.uptimeSec !== undefined ? ` (up ${health.uptimeSec}s)` : ""}${health.pid ? ` · PID ${health.pid}` : ""}` : "unknown (old server build)"],
    ["Device DRY_RUN", health.deviceDryRun === null || health.deviceDryRun === undefined ? "offline / unknown" : health.deviceDryRun ? "ON (phone blocks real taps)" : "OFF (phone armed)"],
    ["Address", health.port ? `${health.host ?? "?"}:${health.port}` : "—"],
    ["Engine", health.killSwitch ? "KILL SWITCH ENGAGED" : health.paused ? "PAUSED" : "RUNNING"],
    ["DRY_RUN", health.dryRun ? "ON (no real gestures)" : "OFF (live gestures allowed when armed)"],
    ["Scenario", health.scenario],
    ["Goal", health.goal || "—"],
    ["Goal done", health.goalDone ? "yes" : "no"],
    ["Lock holder", health.lockHolder ?? "free"],
    ["Phone bridge", health.androidBridgeConnected ? `CONNECTED${health.androidDevice ? ` · ${health.androidDevice.model} · Android ${health.androidDevice.androidVersion}` : ""}` : "NO PHONE"],
    ["Screen targets", `web ${health.targets.web} · android ${health.targets.android}`],
    ["LLM", `${health.llm.configured ? "configured" : "not configured"} · ${health.llm.driver}${health.llm.model ? ` · ${health.llm.model}` : ""}`],
    ["Market feed", `${health.feed.symbol}${health.feed.simulated ? " (simulated)" : ""}`],
    ["Clients", String(health.clients)],
    ["Run", health.runId],
  ];
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SwarmView status</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f4ef;color:#1c2430;margin:0;padding:32px}main{max-width:720px;margin:0 auto;background:#fff;border:1px solid #e6e1d8;border-radius:18px;padding:28px}h1{margin:0 0 6px;font-size:24px}p{margin:0 0 20px;color:#6f6a62}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #eee7db;vertical-align:top}th{width:170px;color:#6f6a62;font-weight:600}code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}a{color:#0b6bcb}</style>
</head><body><main><h1>SwarmView status</h1><p>Live health of this SwarmView server. JSON is at <a href="/health">/health</a>.</p><table>${rows
    .map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(value)}</td></tr>`)
    .join("")}</table></main></body></html>`;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...CORS,
  });
  res.end(html);
}

/** Applies CORS headers for an allowed origin; returns false when the origin is rejected. */
function applyCors(req: http.IncomingMessage, res: http.ServerResponse, extraOrigins: string[]): boolean {
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin, extraOrigins)) return false;
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  } else {
    res.setHeader("access-control-allow-origin", "*");
  }
  for (const [key, value] of Object.entries(CORS)) res.setHeader(key, value);
  return true;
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

/** Trade jobs don't need a typed name/goal: derive them from the symbol and app. */
function autoFillTradeJob(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const job = { ...(body as Record<string, unknown>) };
  if (job.jobType !== "trade") return job;
  const trade = job.trade && typeof job.trade === "object" && !Array.isArray(job.trade) ? (job.trade as Record<string, unknown>) : {};
  const symbol = typeof trade.symbol === "string" && trade.symbol.trim() ? trade.symbol.trim().toUpperCase() : "XAUUSD";
  const app = typeof trade.app === "string" && trade.app.trim() ? trade.app.trim() : "MetaTrader 5";
  if (typeof job.name !== "string" || !job.name.trim()) job.name = `MT5 ${symbol} Trade`;
  if (typeof job.goal !== "string" || !job.goal.trim()) job.goal = `Trade ${symbol} on ${app}`;
  return job;
}

function jobValidationError(issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }>): {
  ok: false;
  error: "invalid_job";
  message: string;
  fields: Array<{ field: string; message: string }>;
} {
  const fields = issues.map((issue) => ({
    field: issue.path.map(String).join(".") || "job",
    message: issue.message,
  }));
  return {
    ok: false,
    error: "invalid_job",
    message: fields.map((item) => `${item.field}: ${item.message}`).join("; ") || "Invalid job",
    fields,
  };
}

export function createSwarmServer(options: SwarmServerOptions = {}): SwarmServer {
  const requestedPort = options.port ?? Number(process.env.PORT ?? DEFAULT_SERVER_PORT);
  const host = options.host ?? process.env.HOST ?? "0.0.0.0";
  const allowDevEmit = options.allowDevEmit ?? (process.env.ALLOW_DEV_EMIT ?? "true").toLowerCase() !== "false";
  const dryRun = options.dryRun ?? (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
  const dataDir = options.dataDir ?? (process.env.DATA_DIR?.trim() || "data");
  const persist = options.persist ?? true;
  const routineTickMs = options.routineTickMs ?? 15_000;
  const allowedOrigins = options.allowedOrigins ?? (process.env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const runId = options.runId ?? `run-${Date.now()}`;
  const log = makeLogger("server", options.logSink);
  const envDiscoveryPort = Number(process.env.DISCOVERY_PORT ?? DISCOVERY_PORT);
  const discoveryPortOption =
    options.discoveryPort === undefined
      ? Number.isFinite(envDiscoveryPort) && envDiscoveryPort > 0
        ? Math.trunc(envDiscoveryPort)
        : DISCOVERY_PORT
      : options.discoveryPort;
  let actualPort = requestedPort;
  const networkInfo = (preferHost?: string): NetworkResponse =>
    buildNetworkInfo(
      actualPort,
      getLanAddresses(),
      discovery?.port || (discoveryPortOption && discoveryPortOption > 0 ? discoveryPortOption : DISCOVERY_PORT),
      preferHost,
    );
  const discovery: DiscoveryResponder | null =
    discoveryPortOption === null
      ? null
      : startDiscoveryResponder({
          discoveryPort: discoveryPortOption,
          getReply: (senderAddress): { port: number; wsUrls: string[] } => {
            // Put the address on the phone's own subnet first.
            const info: NetworkResponse = networkInfo(senderAddress);
            return { port: info.port, wsUrls: info.wsUrls };
          },
          onLog: (msg, fields) => log.info(msg, fields ?? {}),
        });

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
      ...(() => {
        const direct = input.blockedReason;
        const fromPayload =
          typeof input.payload?.blockedReason === "string"
            ? input.payload.blockedReason
            : typeof input.payload?.help === "string"
              ? input.payload.help
              : undefined;
        const reason = direct ?? (input.status === "blocked" ? fromPayload : undefined);
        return reason ? { blockedReason: reason.slice(0, 400) } : {};
      })(),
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
      blockedApps: current.settings.blockedApps,
      fastMode: current.settings.fastMode,
    });
  }

  const engine = new SwarmEngine({
    emit: emitInput,
    log: makeLogger("engine", options.logSink),
    bridge,
    dryRun,
    dataDir,
    paused: options.paused ?? false,
    scenario: options.scenario ?? "phone",
    ...(options.goal !== undefined ? { goal: options.goal } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
    market,
    ...(options.timings ? { timings: options.timings } : {}),
    onLockChange: () => pushBridgeState(),
    onStateChange: () => pushBridgeState(),
    onResetRun: () => {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      state.runId = `run-${stamp.slice(0, 8)}-${stamp.slice(9)}-${randomUUID().slice(0, 4)}`;
      state.seq = 0;
      const frame = JSON.stringify({ type: "RUN_RESET", runId: state.runId, seq: 0 });
      for (const [ws, info] of clients) {
        if (info.kind === "stream" && ws.readyState === WebSocket.OPEN) ws.send(frame);
      }
    },
  });
  engineRef.current = engine;

  let chatState: ChatState = persist ? loadChats(dataDir) : { sessions: [] };

  // Scheduled routines are checked on the server so they fire with no browser open.
  const routineTimer = setInterval(() => {
    try {
      engine.tickRoutines();
    } catch (error) {
      log.error("routine_tick_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }, routineTickMs);
  routineTimer.unref?.();

  const bridgeHeartbeatMs = Math.max(50, options.bridgeHeartbeatMs ?? 5_000);
  const bridgeStaleMs = Math.max(100, options.bridgeStaleMs ?? 15_000);
  const bridgeHeartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const ws of bridge.androidSockets()) {
      if (bridge.isStale(ws, bridgeStaleMs, now)) {
        log.warn("android_bridge_stale", { staleMs: bridgeStaleMs });
        ws.terminate();
        continue;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // The stale check above will drop a dead socket.
        }
        sendJsonTo(ws, { type: "BRIDGE_PING", ts: now });
      }
    }
  }, bridgeHeartbeatMs);
  bridgeHeartbeatTimer.unref?.();

  const routineViews = () => engine.routines.map((routine) => routineView(routine));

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
    if (!applyCors(req, res, allowedOrigins)) {
      log.warn("http_origin_rejected", { origin: req.headers.origin ?? null, path: url.pathname });
      sendJson(res, 403, { ok: false, error: "origin_not_allowed" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/status")) {
      const uptimeMs = Math.max(0, Date.now() - Date.parse(state.startedAt));
      const health: HealthResponse = {
        ok: true,
        service: "swarmview-server",
        version: SERVER_VERSION,
        startedAt: state.startedAt,
        uptimeMs,
        uptimeSec: Math.floor(uptimeMs / 1000),
        pid: process.pid,
        port: actualPort,
        host,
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
        deviceDryRun: bridge.isConnected() ? bridge.deviceDryRun() : null,
        androidDevice: engine.androidDevice ?? null,
        capabilities: {
          jobs: true,
          deviceDryRun: true,
          repeatGuard: true,
          launcherMapping: true,
        },
        steps: engine.stepProgress,
        targets: engine.targetCounts,
        llm: engine.analystHealth,
        feed: engine.feedHealth,
      };
      if (url.pathname === "/status" || (req.headers.accept ?? "").includes("text/html")) {
        sendHealthPage(res, health);
      } else {
        sendJson(res, 200, health);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/network") {
      sendJson(res, 200, networkInfo());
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

    if (req.method === "GET" && url.pathname === "/settings") {
      sendJson(res, 200, { ok: true, settings: redactSettings(engine.settings) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/routines") {
      sendJson(res, 200, { ok: true, routines: routineViews() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/routines") {
      void (async () => {
        const raw = await readBody(req, 65536);
        try {
          const parsed = SaveRoutineMessageSchema.safeParse({ type: "SAVE_ROUTINE", routine: JSON.parse(raw ?? "null") });
          if (!parsed.success) {
            const detail = parsed.error.issues[0];
            sendJson(res, 400, {
              ok: false,
              error: "invalid_routine",
              message: detail ? `${detail.path.join(".") || "routine"}: ${detail.message}` : "Invalid routine",
            });
            return;
          }
          const saved = engine.saveRoutine(parsed.data.routine);
          sendJson(res, 200, { ok: true, routine: routineView(saved), routines: routineViews() });
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
        }
      })();
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/routines/")) {
      const id = decodeURIComponent(url.pathname.slice("/routines/".length));
      engine.deleteRoutine(id);
      sendJson(res, 200, { ok: true, routines: routineViews() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/jobs") {
      sendJson(res, 200, { ok: true, jobs: engine.jobs });
      return;
    }

    if (req.method === "POST" && url.pathname === "/jobs") {
      void (async () => {
        const raw = await readBody(req, 65536);
        let body: unknown;
        try {
          body = JSON.parse(raw ?? "null");
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json", message: "Request body is not valid JSON." });
          return;
        }
        const parsed = JobSchema.safeParse(autoFillTradeJob(body));
        if (!parsed.success) {
          sendJson(res, 400, jobValidationError(parsed.error.issues));
          return;
        }
        const saved = engine.saveJob(parsed.data);
        // "Create & Run": a new job saved as running starts right away, even if the server booted paused.
        if (saved.status === "running") engine.startJob(saved.id);
        const current = engine.jobs.find((job) => job.id === saved.id) ?? saved;
        sendJson(res, 200, { ok: true, job: current, jobs: engine.jobs });
      })();
      return;
    }

    const jobEdit = /^\/jobs\/([^/]+)$/.exec(url.pathname);
    if ((req.method === "PUT" || req.method === "PATCH") && jobEdit) {
      const id = decodeURIComponent(jobEdit[1] ?? "").trim();
      const existing = engine.jobs.find((job) => job.id === id);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: "job_not_found", message: `Job "${id}" was not found.` });
        return;
      }
      void (async () => {
        const raw = await readBody(req, 65536);
        let body: unknown;
        try {
          body = JSON.parse(raw ?? "null");
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json", message: "Request body is not valid JSON." });
          return;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: "invalid_job", message: "Job body must be a JSON object.", fields: [{ field: "job", message: "Job body must be a JSON object." }] });
          return;
        }
        const patch = body as Record<string, unknown>;
        const merged = req.method === "PATCH"
          ? {
              ...existing,
              ...patch,
              id,
              ...(patch.trade && typeof patch.trade === "object" && !Array.isArray(patch.trade) && existing.trade
                ? { trade: { ...existing.trade, ...(patch.trade as Record<string, unknown>) } }
                : patch.jobType && patch.jobType !== "trade" && patch.trade === undefined
                  ? { trade: undefined }
                  : {}),
            }
          : { ...patch, id };
        const parsed = JobSchema.safeParse(merged);
        if (!parsed.success) {
          sendJson(res, 400, jobValidationError(parsed.error.issues));
          return;
        }
        const saved = engine.saveJob(parsed.data);
        sendJson(res, 200, { ok: true, job: saved, jobs: engine.jobs });
      })();
      return;
    }

    const jobMessage = /^\/jobs\/([^/]+)\/messages$/.exec(url.pathname);
    if (req.method === "POST" && jobMessage) {
      const id = decodeURIComponent(jobMessage[1] ?? "").trim();
      void (async () => {
        const raw = await readBody(req, 65536);
        let body: unknown;
        try {
          body = JSON.parse(raw ?? "null");
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json", message: "Request body is not valid JSON." });
          return;
        }
        const text = body && typeof body === "object" && !Array.isArray(body) ? (body as { text?: unknown }).text : undefined;
        if (typeof text !== "string" || text.trim().length === 0) {
          sendJson(res, 400, { ok: false, error: "invalid_message", message: "Message text is required." });
          return;
        }
        if (text.trim().length > 1000) {
          sendJson(res, 400, { ok: false, error: "invalid_message", message: "Message must be 1000 characters or fewer." });
          return;
        }
        const job = engine.postJobMessage(id, text);
        if (!job) {
          sendJson(res, 404, { ok: false, error: "job_not_found", message: `Job "${id}" was not found.` });
          return;
        }
        sendJson(res, 200, { ok: true, job, jobs: engine.jobs });
      })();
      return;
    }

    const jobAction = /^\/jobs\/([^/]+)\/(start|pause|stop)$/.exec(url.pathname);
    if (req.method === "POST" && jobAction) {
      const id = decodeURIComponent(jobAction[1] ?? "");
      const action = jobAction[2];
      if (action === "start" && engine.killSwitch) {
        sendJson(res, 409, {
          ok: false,
          error: "kill_switch",
          message: "Kill switch is engaged — reset the kill switch, then start the job.",
        });
        return;
      }
      const job = action === "start" ? engine.startJob(id) : action === "pause" ? engine.pauseJob(id) : engine.stopJob(id);
      if (!job) {
        sendJson(res, 404, { ok: false, error: "job_not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, job, jobs: engine.jobs });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/jobs/") && !url.pathname.slice("/jobs/".length).includes("/")) {
      const id = decodeURIComponent(url.pathname.slice("/jobs/".length)).trim();
      if (!id) {
        sendJson(res, 400, { ok: false, error: "invalid_job_id" });
        return;
      }
      engine.deleteJob(id);
      sendJson(res, 200, { ok: true, jobs: engine.jobs });
      return;
    }

    if (req.method === "GET" && url.pathname === "/chats") {
      sendJson(res, 200, { ok: true, sessions: chatState.sessions });
      return;
    }

    if (req.method === "POST" && url.pathname === "/chats") {
      void (async () => {
        const raw = await readBody(req, 262144);
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "invalid_body" });
          return;
        }
        try {
          const parsed = ChatSessionSchema.safeParse(JSON.parse(raw));
          if (!parsed.success) {
            const detail = parsed.error.issues[0];
            sendJson(res, 400, {
              ok: false,
              error: "invalid_chat_session",
              message: detail ? `${detail.path.join(".") || "session"}: ${detail.message}` : "Invalid chat session",
            });
            return;
          }
          chatState = upsertChatSession(chatState, parsed.data);
          if (persist) saveChats(dataDir, chatState);
          const stored = chatState.sessions.find((item) => item.id === parsed.data.id) ?? parsed.data;
          sendJson(res, 200, { ok: true, session: stored, sessions: chatState.sessions });
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
        }
      })();
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/chats/")) {
      const id = decodeURIComponent(url.pathname.slice("/chats/".length)).trim();
      if (!id) {
        sendJson(res, 400, { ok: false, error: "invalid_chat_id" });
        return;
      }
      chatState = deleteChatSession(chatState, id);
      if (persist) saveChats(dataDir, chatState);
      sendJson(res, 200, { ok: true, sessions: chatState.sessions });
      return;
    }

    if (req.method === "GET" && url.pathname === "/agents") {
      sendJson(res, 200, { ok: true, agents: engine.customAgents.map(redactAgent) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/agents") {
      void (async () => {
        const raw = await readBody(req, 65536);
        try {
          const parsed = CreateAgentMessageSchema.safeParse({ type: "CREATE_AGENT", agent: JSON.parse(raw ?? "null") });
          if (!parsed.success) {
            const detail = parsed.error.issues[0];
            sendJson(res, 400, {
              ok: false,
              error: "invalid_agent",
              message: detail ? `${detail.path.join(".") || "agent"}: ${detail.message}` : "Invalid agent",
            });
            return;
          }
          const saved = engine.saveAgent(parsed.data.agent);
          sendJson(res, 200, { ok: true, agent: redactAgent(saved), agents: engine.customAgents.map(redactAgent) });
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
        }
      })();
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/agents/")) {
      const id = decodeURIComponent(url.pathname.slice("/agents/".length));
      engine.deleteAgent(id);
      sendJson(res, 200, { ok: true, agents: engine.customAgents.map(redactAgent) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/settings") {
      void (async () => {
        const raw = await readBody(req, 65536);
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "invalid_body" });
          return;
        }
        try {
          const json = JSON.parse(raw);
          const parsed = AppSettingsSchema.partial().safeParse(json);
          if (!parsed.success) {
            const detail = parsed.error.issues[0];
            sendJson(res, 400, {
              ok: false,
              error: "invalid_settings",
              message: detail ? `${detail.path.join(".") || "settings"}: ${detail.message}` : "Invalid settings",
            });
            return;
          }
          const updated = engine.updateSettings(parsed.data);
          sendJson(res, 200, { ok: true, settings: redactSettings(updated) });
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
        }
      })();
      return;
    }

    if (req.method === "POST" && url.pathname === "/models/verify") {
      void (async () => {
        const raw = await readBody(req, 65536);
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "invalid_body" });
          return;
        }
        try {
          const { apiKey, baseUrl, model } = JSON.parse(raw) as { apiKey?: string; baseUrl?: string; model?: string };
          if (!model || !model.trim()) {
            sendJson(res, 200, { ok: false, error: "Enter or pick a model first." });
            return;
          }
          // A blank URL uses the saved endpoint; a blank key uses the saved key
          // when the URL matches that saved endpoint.
          const savedLlm = engine.settings.llm;
          const targetBase = (baseUrl ?? "").trim() || (savedLlm.baseUrl ?? "").trim() || "https://api.openai.com/v1";
          const key = (apiKey ?? "").trim() || (targetBase === (savedLlm.baseUrl ?? "").trim() ? (savedLlm.apiKey ?? "") : "");
          const targetUrl = `${targetBase.replace(/\/+$/, "")}/chat/completions`;
          const resp = await fetch(targetUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(key ? { authorization: `Bearer ${key}` } : {}),
            },
            body: JSON.stringify({
              model: model.trim(),
              max_tokens: 8,
              temperature: 0,
              messages: [{ role: "user", content: "Reply with the single word OK." }],
            }),
            signal: AbortSignal.timeout(12000),
          }).catch((err) => err);
          if (resp instanceof Response && resp.ok) {
            sendJson(res, 200, { ok: true, message: `Model "${model.trim()}" answered. Ready to use.` });
          } else if (resp instanceof Response) {
            const body = await resp.text().catch(() => "");
            const hint = resp.status === 404 ? "Model not found on this endpoint. Pick a model from the detected list." : `Endpoint returned status ${resp.status}.`;
            sendJson(res, 200, { ok: false, error: scrubSecrets(`${hint} ${body.slice(0, 120)}`.trim(), key) });
          } else {
            sendJson(res, 200, { ok: false, error: "Network error reaching the endpoint." });
          }
        } catch {
          sendJson(res, 200, { ok: false, error: "Invalid request body." });
        }
      })();
      return;
    }

    if (req.method === "POST" && url.pathname === "/models/test") {
      void (async () => {
        const raw = await readBody(req, 65536);
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "invalid_body" });
          return;
        }
        try {
          const { apiKey, baseUrl } = JSON.parse(raw) as { apiKey?: string; baseUrl?: string };
          const savedLlm = engine.settings.llm;
          const targetBase = (baseUrl ?? "").trim() || (savedLlm.baseUrl ?? "").trim() || "https://api.openai.com/v1";
          const key = (apiKey ?? "").trim() || (targetBase === (savedLlm.baseUrl ?? "").trim() ? (savedLlm.apiKey ?? "") : "");
          const targetUrl = `${targetBase.replace(/\/+$/, "")}/models`;
          const resp = await fetch(targetUrl, {
            headers: key ? { authorization: `Bearer ${key}` } : {},
            signal: AbortSignal.timeout(6000),
          }).catch((err) => err);

          if (resp instanceof Response && resp.ok) {
            const data = await resp.json().catch(() => null);
            const modelsList = Array.isArray(data?.data) ? data.data.map((m: { id?: string }) => m.id).filter(Boolean) : [];
            sendJson(res, 200, { ok: true, message: "Successfully connected to LLM endpoint!", models: modelsList.slice(0, 50) });
          } else {
            const status = resp instanceof Response ? resp.status : 0;
            sendJson(res, 200, { ok: false, error: `Connection failed with status ${status}. Verify API key and URL.` });
          }
        } catch {
          sendJson(res, 200, { ok: false, error: "Network error testing endpoint." });
        }
      })();
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  });

  /* ------------------------------ WebSocket ------------------------------- */

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });

  function sendJsonTo(ws: WebSocket, value: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }

  function broadcast(value: unknown): void {
    const raw = JSON.stringify(value);
    // STREAM events are chat typing deltas for the web UI; the Android overlay ignores them.
    const streamEvent = Boolean(value && typeof value === "object" && (value as { action?: unknown }).action === "STREAM");
    for (const [ws, info] of clients) {
      if (info.kind === "dev") continue;
      if (streamEvent && info.kind === "android") continue;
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
    if (source === "android") broadcastBridgeStatus();
  }

  function bridgeStatusFrame() {
    return {
      type: "BRIDGE_STATUS" as const,
      androidBridgeConnected: bridge.isConnected(),
      androidDevice: bridge.device(),
      deviceDryRun: bridge.deviceDryRun(),
      targets: engine.targetCounts,
    };
  }

  /** Pushes the live phone connection state to every web client. */
  function broadcastBridgeStatus(): void {
    const raw = JSON.stringify(bridgeStatusFrame());
    for (const [ws, info] of clients) {
      if (info.kind !== "stream") continue;
      if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    }
  }

  function handleStreamMessage(ws: WebSocket, raw: string, info: ClientInfo): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      log.error("invalid_json", {
        error: error instanceof Error ? error.message : String(error),
        preview: scrubSecrets(raw.slice(0, 160)),
      });
      sendJsonTo(ws, { type: "ERROR", error: "invalid_json" });
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      log.error("invalid_message", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        preview: scrubSecrets(raw.slice(0, 160)),
      });
      sendJsonTo(ws, { type: "ERROR", error: "invalid_message", issues: parsed.error.issues });
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case "START":
      case "PAUSE":
      case "STOP":
      case "STEP":
      case "KILL":
      case "RESET_KILL":
      case "RESET_RUN":
      case "SET_DRY_RUN":
      case "SET_GOAL":
      case "SET_SCENARIO":
        engine.handleCommand(message);
        break;
      case "UPDATE_SETTINGS":
        engine.updateSettings(message.settings);
        break;
      case "CREATE_AGENT":
        engine.saveAgent(message.agent);
        break;
      case "DELETE_AGENT":
        engine.deleteAgent(message.agentId);
        break;
      case "SAVE_ROUTINE":
        engine.saveRoutine(message.routine);
        break;
      case "DELETE_ROUTINE":
        engine.deleteRoutine(message.routineId);
        break;
      case "REGISTER_TARGETS":
        handleRegisterTargets(info, message);
        break;
      case "BRIDGE_HELLO": {
        bridge.handleHello(message.device);
        engine.handleBridgeHello(message.device);
        broadcastBridgeStatus();
        log.info("bridge_hello", { ...message.device });
        if (info.kind === "android") {
                bridge.sendTo(ws, {
          type: "BRIDGE_STATE",
          killSwitch: engine.killSwitch,
          dryRun: engine.dryRun,
          scenario: engine.scenario,
          goal: engine.goal,
          paused: engine.paused,
          blockedApps: engine.settings.blockedApps,
          fastMode: engine.settings.fastMode,
        });
        }
        break;
      }
      case "BRIDGE_PONG": {
        bridge.noteActivity(ws);
        break;
      }
      case "BRIDGE_ACK": {
        bridge.noteActivity(ws);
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
        version: SERVER_VERSION,
        startedAt: state.startedAt,
        pid: process.pid,
        serverTime: new Date().toISOString(),
        dryRun: engine.dryRun,
        killSwitch: engine.killSwitch,
        paused: engine.paused,
        scenario: engine.scenario,
        goal: engine.goal,
        goalDone: engine.goalDone,
        lockHolder: engine.lockHolder,
      });
      if (info.kind === "stream") sendJsonTo(ws, bridgeStatusFrame());
    }
    if (info.kind === "android") {
      bridge.attach(ws);
      broadcastBridgeStatus();
      bridge.sendTo(ws, {
        type: "BRIDGE_STATE",
        killSwitch: engine.killSwitch,
        dryRun: engine.dryRun,
        scenario: engine.scenario,
        goal: engine.goal,
        paused: engine.paused,
        blockedApps: engine.settings.blockedApps,
        fastMode: engine.settings.fastMode,
      });
    }

    ws.on("message", (data) => {
      if (info.kind === "android") bridge.noteActivity(ws);
      handleStreamMessage(ws, data.toString(), info);
    });
    ws.on("pong", () => {
      if (info.kind === "android") bridge.noteActivity(ws);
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
        broadcastBridgeStatus();
      }
    });
    ws.on("error", (error) => {
      log.error("ws_error", { kind: info.kind, error: error.message });
    });
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (!isOriginAllowed(request.headers.origin, allowedOrigins)) {
      log.warn("ws_origin_rejected", { origin: request.headers.origin ?? null, path: url.pathname });
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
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

  const server: SwarmServer = {
    get port() {
      return actualPort;
    },
    get discoveryPort() {
      return discovery?.port ?? 0;
    },
    state,
    engine,
    httpServer,
    emitDraft,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(routineTimer);
        clearInterval(bridgeHeartbeatTimer);
        engine.close();
        bridge.closeAll();
        for (const ws of clients.keys()) ws.terminate();
        clients.clear();
        let done = 0;
        const maybeResolve = () => {
          done += 1;
          if (done >= 3) resolve();
        };
        wss.close(() => maybeResolve());
        httpServer.close(() => maybeResolve());
        httpServer.closeAllConnections?.();
        if (discovery) void discovery.close().then(maybeResolve);
        else done += 1;
      }),
  };

  httpServer.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      log.error("listen_failed", { code: error.code, port: requestedPort, host, error: error.message });
      options.onListenError?.(error);
      return;
    }
    log.error("http_error", { error: error.message });
  });
  httpServer.listen({ port: requestedPort, host, exclusive: true }, () => {
    const address = httpServer.address();
    if (address && typeof address === "object") actualPort = address.port;
    const info = networkInfo();
    log.info("listening", {
      host,
      port: actualPort,
      ws: WS_PATH,
      lan: info.addresses,
      discoveryPort: discoveryPortOption,
      devEmit: allowDevEmit ? DEV_EMIT_PATH : null,
    });
  });

  return server;
}
