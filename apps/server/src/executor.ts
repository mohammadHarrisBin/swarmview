import type {
  AgentEvent,
  AgentEventInput,
  Box,
  BridgeAckMessage,
  BridgeAction,
  BridgeExecuteMessage,
  Scenario,
} from "@swarmview/protocol";
import type { ScopedLogger } from "./log";
import type { PaperLedger } from "./ledger";
import type { SingleLock } from "./lock";
import { boxCenterOf } from "./phone";

export type EmitFn = (input: AgentEventInput) => AgentEvent;

export type ExecutionResult = "executed" | "failed" | "aborted";

export interface BridgeTransport {
  isConnected(): boolean;
  /** True when the connected device has its local dry-run switch on. */
  deviceDryRun(): boolean;
  sendExecute(message: BridgeExecuteMessage): boolean;
  /** Resolves with the device ACK, or null on timeout/abort. */
  waitForAck(signalId: string, signal: AbortSignal, timeoutMs: number): Promise<BridgeAckMessage | null>;
}

export const NO_BRIDGE: BridgeTransport = {
  isConnected: () => false,
  deviceDryRun: () => false,
  sendExecute: () => false,
  waitForAck: async () => null,
};

export interface ExecutorDeps {
  lock: SingleLock;
  ledger: PaperLedger;
  emit: EmitFn;
  log: ScopedLogger;
  bridge: BridgeTransport;
  onLockChange?: (holder: string | null) => void;
  now?: () => number;
  /** Short pause between LOCK and dispatch: gives KILL/PAUSE a real window to abort in-flight work. */
  preDispatchMs?: number;
  postDispatchMs?: number;
  ackTimeoutMs?: number;
  cooldownMs?: number;
  lockTtlMs?: number;
}

export interface PhoneExecutionRequest {
  signalId: string;
  action: BridgeAction;
  targetId: string;
  box: Box;
  label?: string;
  /** Text payload for TEXT_INPUT actions. */
  text?: string;
  /** Swipe direction for SCROLL actions (default up). */
  direction?: "up" | "down" | "left" | "right";
  dryRun: boolean;
  provider?: string;
  signal: AbortSignal;
  isKilled: () => boolean;
}

function actionVerb(action: BridgeAction): string {
  switch (action) {
    case "TAP":
      return "tap";
    case "SCROLL":
      return "scroll";
    case "TEXT_INPUT":
      return "text input";
    case "BACK":
      return "back";
    case "OPEN_APP":
      return "open app";
  }
}

export interface TradeExecutionRequest {
  signalId: string;
  side: "BUY" | "SELL";
  price: number;
  sizeUsd: number;
  source: "analyst" | "human";
  origin?: string;
  dryRun: boolean;
  feed?: string;
  simulated?: boolean;
  /** Registered target box for the buy/sell button; falls back to the layout default. */
  box?: Box;
  signal: AbortSignal;
  isKilled: () => boolean;
}

/** Resolves true when the full delay elapsed, false when aborted early. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export const TRADE_BOXES: Record<"btn_buy" | "btn_sell", Box> = {
  btn_buy: { x: 0.06, y: 0.79, w: 0.43, h: 0.075 },
  btn_sell: { x: 0.51, y: 0.79, w: 0.43, h: 0.075 },
};

/**
 * The only worker allowed to hold the single action/tap lock. Every execution
 * follows the same protocol: LOCK → (pre-dispatch abort window) → EXECUTE →
 * UNLOCK. A duplicate signalId, a missing lock, or a kill/abort before dispatch
 * means nothing is executed.
 */
export class Executor {
  private readonly seenSignals = new Set<string>();
  private activeExecutions = 0;
  private lastFillAt: number | null = null;
  private readonly now: () => number;
  private readonly preDispatchMs: number;
  private readonly ackTimeoutMs: number;
  private readonly cooldownMs: number;
  private readonly lockTtlMs: number;
  private readonly postDispatchMs: number;

  constructor(private readonly deps: ExecutorDeps) {
    this.now = deps.now ?? Date.now;
    this.preDispatchMs = deps.preDispatchMs ?? 200;
    this.ackTimeoutMs = deps.ackTimeoutMs ?? 3000;
    this.cooldownMs = deps.cooldownMs ?? 1200;
    this.lockTtlMs = deps.lockTtlMs ?? 6000;
    this.postDispatchMs = deps.postDispatchMs ?? 140;
  }

  get lastFillTime(): number | null {
    return this.lastFillAt;
  }

  hasProcessed(signalId: string): boolean {
    return this.seenSignals.has(signalId);
  }

  /**
   * Clears a stuck executor lock when no execution is in flight (for example
   * after an aborted run or a crashed await). Never touches a live execution.
   */
  releaseStaleLockIfIdle(): boolean {
    if (this.activeExecutions > 0) return false;
    const now = this.now();
    if (!this.deps.lock.isHeldBy("executor", now)) return false;
    const released = this.deps.lock.release("executor", undefined, now);
    if (released) {
      this.deps.onLockChange?.(this.deps.lock.holder(now));
      this.deps.log.warn("executor_stale_lock_released", {});
    }
    return released;
  }

  private emitBase(
    req: { signalId: string; targetId: string; box: Box },
    fields: Omit<AgentEventInput, "role" | "x" | "y" | "box" | "targetId" | "payload"> & { payload: Record<string, unknown> },
  ): AgentEvent {
    const center = boxCenterOf(req.box);
    return this.deps.emit({
      role: "executor",
      x: center.x,
      y: center.y,
      box: req.box,
      targetId: req.targetId,
      ...fields,
      payload: { signalId: req.signalId, ...fields.payload },
    });
  }

  private acquireAndLock(
    scenario: Scenario,
    req: { signalId: string; targetId: string; box: Box },
    dryRun: boolean,
    extraPayload: Record<string, unknown>,
    modeLabel?: string,
  ): { ok: true; token: number } | { ok: false } {
    if (this.seenSignals.has(req.signalId)) {
      this.emitBase(req, {
        status: "error",
        action: "FAIL",
        payload: { scenario, reason: "duplicate_signal" },
        reasoning: "Duplicate signal blocked — this signalId was already handled",
      });
      this.deps.log.warn("executor_duplicate_signal", { signalId: req.signalId });
      return { ok: false };
    }
    this.seenSignals.add(req.signalId);

    const acquired = this.deps.lock.acquire("executor", {
      signalId: req.signalId,
      ttlMs: this.lockTtlMs,
      now: this.now(),
    });
    if (!acquired.ok || acquired.token === undefined) {
      const holder = this.deps.lock.holder(this.now());
      this.emitBase(req, {
        status: "error",
        action: "FAIL",
        payload: { scenario, reason: acquired.reason ?? "lock_unavailable", holder },
        reasoning: "Lock unavailable — nothing was dispatched",
      });
      this.deps.log.error("executor_lock_unavailable", { signalId: req.signalId, reason: acquired.reason ?? "unknown" });
      return { ok: false };
    }
    this.deps.onLockChange?.("executor");
    this.emitBase(req, {
      status: "acting",
      action: "LOCK",
      payload: { scenario, lock: "acquired", dryRun, ...extraPayload },
      reasoning: `Lock acquired · ${modeLabel ?? (dryRun ? "DRY_RUN" : "LIVE")}`,
    });
    return { ok: true, token: acquired.token };
  }

  private releaseLock(
    token: number,
    req: { signalId: string; targetId: string; box: Box },
    payload: Record<string, unknown>,
    reasoning: string,
  ): void {
    this.deps.lock.release("executor", token, this.now());
    this.deps.onLockChange?.(this.deps.lock.holder(this.now()));
    this.emitBase(req, {
      status: "idle",
      action: "UNLOCK",
      payload: { lock: "released", ...payload },
      reasoning,
    });
  }

  async executePhone(req: PhoneExecutionRequest): Promise<ExecutionResult> {
    const scenario: Scenario = "phone";
    this.activeExecutions += 1;
    const locked = this.acquireAndLock(
      scenario,
      req,
      req.dryRun,
      { targetId: req.targetId, ...(req.label ? { label: req.label } : {}), ...(req.provider ? { provider: req.provider } : {}) },
    );
    if (!locked.ok) {
      this.activeExecutions -= 1;
      return "failed";
    }
    const token = locked.token;

    try {
      const slept = await sleepAbortable(this.preDispatchMs, req.signal);
      if (!slept || req.signal.aborted || req.isKilled()) {
        this.releaseLock(token, req, { scenario, aborted: true, reason: req.isKilled() ? "kill_switch" : "aborted" }, "Aborted before dispatch — lock released");
        return "aborted";
      }

      if (req.dryRun) {
        this.emitBase(req, {
          status: "success",
          action: "EXECUTE",
          payload: {
            scenario,
            action: req.action,
            dryRun: true,
            simulated: true,
            targetId: req.targetId,
            ...(req.text !== undefined ? { text: req.text } : {}),
            ...(req.direction !== undefined ? { direction: req.direction } : {}),
            ...(req.label ? { label: req.label } : {}),
            ...(req.provider ? { provider: req.provider } : {}),
          },
          reasoning: `Simulated ${actionVerb(req.action)} · ${req.label ?? req.targetId} · DRY_RUN`,
        });
        await sleepAbortable(this.postDispatchMs, req.signal);
        this.releaseLock(token, req, { scenario, dryRun: true }, "Lock released");
        return "executed";
      }

      // Live gestures: only with a connected, armed bridge. Re-checked here,
      // after the risk gate, right before anything leaves the server.
      if (!this.deps.bridge.isConnected() || this.deps.bridge.deviceDryRun()) {
        this.emitBase(req, {
          status: "blocked",
          action: "FAIL",
          payload: { scenario, dryRun: false, reason: this.deps.bridge.isConnected() ? "device_dry_run" : "bridge_disconnected" },
          reasoning: "No armed Android bridge — tap not dispatched",
        });
        this.releaseLock(token, req, { scenario, dryRun: false }, "Lock released");
        return "failed";
      }

      const executeEvent = this.emitBase(req, {
        status: "acting",
        action: "EXECUTE",
        payload: {
          scenario,
          action: req.action,
          dryRun: false,
          bridge: true,
          awaitingAck: true,
          targetId: req.targetId,
          ...(req.text !== undefined ? { text: req.text } : {}),
          ...(req.direction !== undefined ? { direction: req.direction } : {}),
          ...(req.label ? { label: req.label } : {}),
          ...(req.provider ? { provider: req.provider } : {}),
        },
        reasoning: `Dispatching ${actionVerb(req.action)} · ${req.label ?? req.targetId} · LIVE`,
      });
      const center = boxCenterOf(req.box);
      const sent = this.deps.bridge.sendExecute({
        type: "BRIDGE_EXECUTE",
        signalId: req.signalId,
        eventId: executeEvent.id,
        seq: executeEvent.seq,
        role: "executor",
        action: req.action,
        targetId: req.targetId,
        x: center.x,
        y: center.y,
        ...(req.text !== undefined ? { text: req.text } : {}),
        ...(req.direction !== undefined ? { direction: req.direction } : {}),
        dryRun: false,
        killSwitch: false,
      });
      if (!sent) {
        this.emitBase(req, {
          status: "error",
          action: "FAIL",
          payload: { scenario, dryRun: false, reason: "bridge_send_failed" },
          reasoning: "Bridge socket closed before send",
        });
        this.releaseLock(token, req, { scenario, dryRun: false }, "Lock released");
        return "failed";
      }

      const ack = await this.deps.bridge.waitForAck(req.signalId, req.signal, this.ackTimeoutMs);
      if (req.signal.aborted || req.isKilled()) {
        this.releaseLock(
          token,
          req,
          { scenario, dryRun: false, aborted: true, dispatched: true, reason: req.isKilled() ? "kill_switch" : "aborted" },
          "Aborted while awaiting device — lock released",
        );
        return "aborted";
      }
      if (!ack) {
        const disconnected = !this.deps.bridge.isConnected();
        this.emitBase(req, {
          status: "error",
          action: "FAIL",
          payload: { scenario, dryRun: false, reason: disconnected ? "bridge_disconnected" : "ack_timeout" },
          reasoning: disconnected
            ? "Android bridge disconnected before the device acknowledged — lock released"
            : "Device did not acknowledge the tap in time — lock released",
        });
        this.releaseLock(token, req, { scenario, dryRun: false }, "Lock released");
        return "failed";
      }
      if (ack.status === "OK") {
        this.emitBase(req, {
          status: "success",
          action: "ACK",
          payload: { scenario, dryRun: false, reason: ack.reason ?? null },
          reasoning: "Device acknowledged the tap",
        });
        this.releaseLock(token, req, { scenario, dryRun: false }, "Lock released");
        return "executed";
      }
      this.emitBase(req, {
        status: "error",
        action: "FAIL",
        payload: { scenario, dryRun: false, reason: ack.reason ?? "device_rejected" },
        reasoning: `Device rejected tap: ${ack.reason ?? "unknown"}`,
      });
      this.releaseLock(token, req, { scenario, dryRun: false }, "Lock released");
      return "failed";
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      // Safety net: never leave the lock dangling if something threw.
      if (this.deps.lock.isHeldBy("executor", this.now())) {
        this.deps.lock.release("executor", token, this.now());
        this.deps.onLockChange?.(this.deps.lock.holder(this.now()));
        this.deps.log.warn("executor_lock_force_released", { signalId: req.signalId });
      }
    }
  }

  async executeTrade(req: TradeExecutionRequest): Promise<ExecutionResult> {
    const scenario: Scenario = "trading";
    const targetId = req.side === "BUY" ? "btn_buy" : "btn_sell";
    const box = req.box ?? TRADE_BOXES[targetId];
    const key = { signalId: req.signalId, targetId, box };
    this.activeExecutions += 1;
    const locked = this.acquireAndLock(scenario, key, req.dryRun, { side: req.side, source: req.source }, "PAPER");
    if (!locked.ok) {
      this.activeExecutions -= 1;
      return "failed";
    }
    const token = locked.token;

    try {
      const slept = await sleepAbortable(this.preDispatchMs, req.signal);
      if (!slept || req.signal.aborted || req.isKilled()) {
        this.releaseLock(token, key, { scenario, aborted: true, reason: req.isKilled() ? "kill_switch" : "aborted" }, "Aborted before dispatch — lock released");
        return "aborted";
      }
      if (!(req.price > 0) || !(req.sizeUsd > 0)) {
        this.emitBase(key, {
          status: "blocked",
          action: "FAIL",
          payload: { scenario, reason: "invalid_order" },
          reasoning: "Invalid paper order — nothing filled",
        });
        this.releaseLock(token, key, { scenario }, "Lock released");
        return "failed";
      }
      const now = this.now();
      if (this.lastFillAt !== null && now - this.lastFillAt < this.cooldownMs) {
        this.emitBase(key, {
          status: "blocked",
          action: "FAIL",
          payload: { scenario, reason: "cooldown" },
          reasoning: "Cooldown active — paper order rejected at dispatch",
        });
        this.releaseLock(token, key, { scenario }, "Lock released");
        return "failed";
      }

      const ts = new Date(now).toISOString();
      const applied = this.deps.ledger.applyFill({ side: req.side, price: req.price, sizeUsd: req.sizeUsd, ts, now });
      this.lastFillAt = now;

      const event = this.emitBase(key, {
        status: "success",
        action: "EXECUTE",
        payload: {
          scenario,
          side: req.side,
          price: req.price,
          sizeUsd: req.sizeUsd,
          source: req.source,
          ...(req.origin ? { origin: req.origin } : {}),
          paper: true,
          live: false,
          dryRun: req.dryRun,
          ...(req.feed ? { feed: req.feed } : {}),
          ...(req.simulated !== undefined ? { simulated: req.simulated } : {}),
          pnlRealized: round2(applied.realizedPnl),
          opened: applied.opened,
        },
        reasoning: `Paper ${req.side} $${req.sizeUsd.toFixed(2)} @ $${req.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
      });
      this.deps.ledger.recordFill({
        id: `fill-${event.id.slice(0, 8)}`,
        runId: event.runId,
        signalId: req.signalId,
        eventId: event.id,
        seq: event.seq,
        ts: event.ts,
        side: req.side,
        price: req.price,
        sizeUsd: req.sizeUsd,
        source: req.source,
      });
      await sleepAbortable(this.postDispatchMs, req.signal);
      this.releaseLock(token, key, { scenario, dryRun: req.dryRun }, "Lock released");
      return "executed";
    } finally {
      this.activeExecutions = Math.max(0, this.activeExecutions - 1);
      if (this.deps.lock.isHeldBy("executor", this.now())) {
        this.deps.lock.release("executor", token, this.now());
        this.deps.onLockChange?.(this.deps.lock.holder(this.now()));
        this.deps.log.warn("executor_lock_force_released", { signalId: req.signalId });
      }
    }
  }
}
