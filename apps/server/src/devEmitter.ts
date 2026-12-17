/**
 * Deterministic dev emitter.
 *
 * Connects to the server's dev-emit socket and sends one valid AgentEvent draft
 * every 600 ms. The server validates each draft, assigns seq/ts/id/color and
 * broadcasts the complete AgentEvent to every /stream client.
 *
 * Usage: pnpm --filter server dev:emit
 * Env:   SERVER_URL (default http://localhost:8787) or DEV_EMIT_URL
 */
import WebSocket from "ws";
import { AgentEventDraftSchema, type AgentEventDraft } from "@swarmview/protocol";

const INTERVAL_MS = 600;
const base = (process.env.SERVER_URL ?? "http://localhost:8787").replace(/\/$/, "");
const wsUrl =
  process.env.DEV_EMIT_URL ??
  `${base.replace(/^http/, "ws")}/dev-emit${process.env.ALLOW_DEV_EMIT_TOKEN ? `?token=${encodeURIComponent(process.env.ALLOW_DEV_EMIT_TOKEN)}` : ""}`;

const BOXES = {
  priceTicker: { x: 0.06, y: 0.09, w: 0.88, h: 0.13 },
  miniChart: { x: 0.06, y: 0.25, w: 0.88, h: 0.26 },
  buy: { x: 0.06, y: 0.79, w: 0.43, h: 0.075 },
  sell: { x: 0.51, y: 0.79, w: 0.43, h: 0.075 },
  riskBadge: { x: 0.06, y: 0.65, w: 0.88, h: 0.085 },
} as const;

function center(box: { x: number; y: number; w: number; h: number }) {
  return { x: Number((box.x + box.w / 2).toFixed(4)), y: Number((box.y + box.h / 2).toFixed(4)) };
}

function assertDraft(draft: AgentEventDraft): AgentEventDraft {
  return AgentEventDraftSchema.parse(draft);
}

let step = 0;

function nextDraft(): AgentEventDraft {
  const cycle = Math.floor(step / 6);
  const phase = step % 6;
  const side = cycle % 2 === 0 ? "BUY" : "SELL";
  const actionBox = side === "BUY" ? BOXES.buy : BOXES.sell;
  const actionCenter = center(actionBox);
  const target = side === "BUY" ? "btn_buy" : "btn_sell";
  const scanBox = cycle % 4 < 2 ? BOXES.priceTicker : BOXES.miniChart;
  const scanTarget = cycle % 4 < 2 ? "price_ticker" : "mini_chart";
  const riskBox = BOXES.riskBadge;
  const riskCenter = center(riskBox);
  step += 1;

  switch (phase) {
    case 0:
      return assertDraft({
        role: "scanner",
        status: "reading",
        action: "READ",
        targetId: scanTarget,
        x: center(scanBox).x,
        y: center(scanBox).y,
        box: scanBox,
        payload: { symbol: "BTCUSDT", price: 96420.5 + cycle * 12.25, deltaPct: 0.11, note: "dev emitter" },
        reasoning: `Reading ${scanTarget === "price_ticker" ? "price ticker" : "mini chart"}`,
      });
    case 1:
      return assertDraft({
        role: "analyst",
        status: "thinking",
        action: "PROPOSE",
        targetId: target,
        x: actionCenter.x,
        y: actionCenter.y,
        box: actionBox,
        payload: { signalId: `dev-sig-${cycle + 1}`, action: side, sizeUsd: 25, confidence: 0.82 },
        reasoning: `${side} 25 USD · early momentum`,
      });
    case 2:
      return assertDraft({
        role: "risk",
        status: "checking",
        action: "CHECK",
        targetId: "risk_badge",
        x: riskCenter.x,
        y: riskCenter.y,
        box: riskBox,
        payload: { signalId: `dev-sig-${cycle + 1}`, checks: ["MAX_ORDER_USD", "MIN_COOLDOWN_MS", "KILL_SWITCH"] },
        reasoning: "Checking caps, cooldown and kill switch",
      });
    case 3:
      return assertDraft({
        role: "risk",
        status: "success",
        action: "APPROVE",
        targetId: "risk_badge",
        x: riskCenter.x,
        y: riskCenter.y,
        box: riskBox,
        payload: { signalId: `dev-sig-${cycle + 1}`, approved: true, reasons: [] },
        reasoning: "Approved · within all risk caps",
      });
    case 4:
      return assertDraft({
        role: "executor",
        status: "acting",
        action: "LOCK",
        targetId: target,
        x: actionCenter.x,
        y: actionCenter.y,
        box: actionBox,
        payload: { signalId: `dev-sig-${cycle + 1}`, lock: "acquired", dryRun: true },
        reasoning: "Lock acquired · DRY_RUN",
      });
    default:
      return assertDraft({
        role: "executor",
        status: "success",
        action: "EXECUTE",
        targetId: target,
        x: actionCenter.x,
        y: actionCenter.y,
        box: actionBox,
        payload: { signalId: `dev-sig-${cycle + 1}`, action: side, dryRun: true, paper: true, price: 96420.5 + cycle * 12.25 },
        reasoning: `Paper ${side} filled · dev emitter`,
      });
  }
}

let ws: WebSocket | null = null;
let timer: NodeJS.Timeout | null = null;
let shuttingDown = false;

function schedule(): void {
  if (shuttingDown) return;
  timer = setTimeout(() => {
    if (ws?.readyState === WebSocket.OPEN) {
      const draft = nextDraft();
      ws.send(JSON.stringify({ type: "DEV_EMIT", event: draft }));
      console.log(JSON.stringify({ dir: "out", step, role: draft.role, action: draft.action, targetId: draft.targetId ?? null, x: draft.x, y: draft.y }));
    }
    schedule();
  }, INTERVAL_MS);
}

function connect(): void {
  if (shuttingDown) return;
  console.log(JSON.stringify({ component: "devEmitter", msg: "connecting", url: wsUrl, intervalMs: INTERVAL_MS }));
  ws = new WebSocket(wsUrl);

  ws.on("open", () => {
    console.log(JSON.stringify({ component: "devEmitter", msg: "connected" }));
    if (!timer) schedule();
  });

  ws.on("message", (data) => {
    const text = data.toString();
    console.log(JSON.stringify({ dir: "in", raw: text.slice(0, 500) }));
  });

  ws.on("close", (code) => {
    console.warn(JSON.stringify({ component: "devEmitter", level: "warn", msg: "socket_closed", code, reconnectInMs: 1000 }));
    ws = null;
    if (!shuttingDown) setTimeout(connect, 1000);
  });

  ws.on("error", (error) => {
    console.error(JSON.stringify({ component: "devEmitter", level: "error", msg: "socket_error", error: error.message }));
  });
}

function shutdown(): void {
  shuttingDown = true;
  if (timer) clearTimeout(timer);
  ws?.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
connect();
