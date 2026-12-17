import type {
  AgentEvent,
  AgentEventInput,
  AgentRole,
  AndroidDevice,
  Box,
  BridgeAction,
  ControlCommand,
  DriverMode,
  ManualTradeMessage,
  RegisterTargetsMessage,
  Scenario,
  TargetBox,
  TargetSource,
} from "@swarmview/protocol";
import { Analyst, type AnalystMeta, type LlmConfig } from "./analyst";
import { NO_BRIDGE, Executor, TRADE_BOXES, sleepAbortable, type BridgeTransport, type EmitFn } from "./executor";
import { PaperLedger } from "./ledger";
import { SingleLock } from "./lock";
import type { ScopedLogger } from "./log";
import { MarketFeed, type MarketSignal, type Quote } from "./market";
import {
  INITIAL_PHONE_STATE,
  OPEN_APP_TARGET_ID,
  SYSTEM_BACK_TARGET_ID,
  SYSTEM_SCROLL_TARGET_ID,
  applyPhoneTarget,
  boxCenterOf,
  isPhoneScreen,
  planPhoneStep,
  syntheticPhoneBox,
  syncPhoneFromTargets,
  type PhoneState,
} from "./phone";
import { PHONE_RULES, TRADING_RULES, enabledRuleKinds, evaluateRisk, type RiskContext } from "./risk";

const DEFAULT_GOAL = "Open Settings and turn on Wi-Fi";
const BRIDGE_ACTIONS: readonly BridgeAction[] = ["TAP", "SCROLL", "TEXT_INPUT", "BACK", "OPEN_APP"];

function isBridgeAction(value: string): value is BridgeAction {
  return (BRIDGE_ACTIONS as readonly string[]).includes(value);
}

export interface EngineTimings {
  /** Pause between agent phases inside one goal cycle. */
  stepMs: number;
  /** Pause between completed cycles. */
  cycleGapMs: number;
  /** Scanner tick interval in the optional paper-trading scenario. */
  tickMs: number;
  /** How long a TAP proposal waits for the surface to register its target. */
  targetWaitMs: number;
  /** Poll interval while waiting for a target or fresh registration. */
  registerPollMs: number;
  /** How long to wait after an executed action for fresh targets to register. */
  refreshWaitMs: number;
  /** Executor delay between LOCK and dispatch (gives KILL/PAUSE a window to abort). */
  preDispatchMs: number;
  /** Executor delay between dispatch and UNLOCK. */
  postDispatchMs: number;
}

export const DEFAULT_TIMINGS: EngineTimings = {
  stepMs: 400,
  cycleGapMs: 700,
  tickMs: 1500,
  targetWaitMs: 2500,
  registerPollMs: 50,
  refreshWaitMs: 1800,
  preDispatchMs: 200,
  postDispatchMs: 140,
};

/** Fallback boxes for the trading workspace before it registers real targets. */
const TRADING_FALLBACK_BOXES: Record<string, Box> = {
  price_ticker: { x: 0.06, y: 0.09, w: 0.88, h: 0.13 },
  mini_chart: { x: 0.06, y: 0.25, w: 0.88, h: 0.26 },
  risk_badge: { x: 0.06, y: 0.65, w: 0.88, h: 0.085 },
  order_size_input: { x: 0.06, y: 0.55, w: 0.43, h: 0.08 },
  positions_panel: { x: 0.06, y: 0.86, w: 0.88, h: 0.1 },
};

function toBox(target: Pick<Box, "x" | "y" | "w" | "h">): Box {
  return { x: target.x, y: target.y, w: target.w, h: target.h };
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function fmtPrice(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface EngineOptions {
  emit: EmitFn;
  log: ScopedLogger;
  bridge?: BridgeTransport;
  now?: () => number;
  goal?: string;
  dryRun?: boolean;
  scenario?: Scenario;
  paused?: boolean;
  llm?: LlmConfig;
  market?: MarketFeed;
  timings?: Partial<EngineTimings>;
  onLockChange?: (holder: AgentRole | null) => void;
  onStateChange?: () => void;
}

interface ActivePhoneSource {
  source: TargetSource;
  targets: TargetBox[];
}

/**
 * The SwarmView orchestrator. General foreground phone control is the primary
 * workflow: Scanner reads the current screen nodes, Analyst proposes the next
 * UI action (TAP / SCROLL / TEXT_INPUT / BACK / OPEN_APP / DONE), Risk checks
 * it deterministically, and the Executor is the only worker allowed to hold
 * the single lock and dispatch. Paper trading is an optional side scenario.
 */
export class SwarmEngine {
  dryRun: boolean;
  killSwitch = false;
  paused: boolean;
  scenario: Scenario;
  goal: string;
  goalDone = false;
  readonly targets: Record<TargetSource, TargetBox[]> = { web: [], android: [] };
  androidDevice: AndroidDevice | null = null;

  private readonly log: ScopedLogger;
  private readonly timings: EngineTimings;
  private readonly now: () => number;
  private readonly bridge: BridgeTransport;
  private readonly analyst: Analyst;
  private readonly marketFeed: MarketFeed;
  private readonly ledger = new PaperLedger();
  private readonly lock = new SingleLock();
  private readonly executor: Executor;
  private readonly emitFn: EmitFn;
  private readonly onLockChange: ((holder: AgentRole | null) => void) | undefined;
  private readonly onStateChange: (() => void) | undefined;

  private phoneState: PhoneState = INITIAL_PHONE_STATE;
  private readonly screens: Record<TargetSource, string | null> = { web: null, android: null };
  private readonly vetoedTargets = new Set<string>();
  private phoneSteps = 0;
  private tradeSteps = 0;
  private signalCounter = 0;
  private targetsRevision = 0;
  private pendingRefresh: number | null = null;

  private generation = 0;
  private aborter = new AbortController();
  private closed = false;

  private readonly lastPositions = new Map<AgentRole, { x: number; y: number; box?: Box }>();

  private phoneTimer: NodeJS.Timeout | null = null;
  private phoneTimerDue = 0;
  private phoneBusy = false;
  private phoneSettled = false;

  private tradeTimer: NodeJS.Timeout | null = null;
  private tradeKick: NodeJS.Timeout | null = null;
  private tradeTickBusy = false;
  private tradeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: EngineOptions) {
    this.log = options.log;
    this.emitFn = options.emit;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.now = options.now ?? Date.now;
    this.bridge = options.bridge ?? NO_BRIDGE;
    this.dryRun = options.dryRun ?? true;
    this.paused = options.paused ?? false;
    this.scenario = options.scenario ?? "phone";
    this.goal = (options.goal ?? DEFAULT_GOAL).trim() || DEFAULT_GOAL;
    this.onLockChange = options.onLockChange;
    this.onStateChange = options.onStateChange;

    const llm: LlmConfig = options.llm ?? { baseUrl: null, apiKey: null, model: null, timeoutMs: 8000 };
    this.analyst = new Analyst(llm, this.log);

    if (options.market) {
      this.marketFeed = options.market;
    } else {
      const symbol = (process.env.SYMBOL ?? "BTCUSDT").toUpperCase();
      const forceSimulated = (process.env.SIMULATED_FEED ?? "").trim().toLowerCase() === "true";
      this.marketFeed = new MarketFeed({ symbol, forceSimulated });
    }

    this.executor = new Executor({
      lock: this.lock,
      ledger: this.ledger,
      emit: (input) => this.emit(input),
      log: this.log,
      bridge: this.bridge,
      now: this.now,
      preDispatchMs: this.timings.preDispatchMs,
      postDispatchMs: this.timings.postDispatchMs,
      cooldownMs: 1200,
      lockTtlMs: 6000,
      onLockChange: (holder) => {
        this.onLockChange?.((holder as AgentRole | null) ?? null);
        this.notifyState();
      },
    });

    if (this.scenario === "trading" && !this.paused && !this.killSwitch) {
      this.startTradeLoop();
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Public read-only views                                                    */
  /* ------------------------------------------------------------------------ */

  get lockHolder(): AgentRole | null {
    return this.lock.holder(this.now());
  }

  get androidConnected(): boolean {
    return this.bridge.isConnected();
  }

  get phone(): PhoneState {
    return this.phoneState;
  }

  get market(): MarketFeed {
    return this.marketFeed;
  }

  get targetCounts(): { web: number; android: number } {
    return { web: this.targets.web.length, android: this.targets.android.length };
  }

  get analystHealth(): { configured: boolean; driver: DriverMode; model: string | null } {
    return {
      configured: this.analyst.configured,
      driver: this.analyst.driver,
      model: this.analyst.model,
    };
  }

  get feedHealth(): { symbol: string; simulated: boolean } {
    const status = this.marketFeed.status();
    return { symbol: status.symbol, simulated: status.simulated };
  }

  /* ------------------------------------------------------------------------ */
  /* Event helpers                                                             */
  /* ------------------------------------------------------------------------ */

  private emit(input: AgentEventInput): AgentEvent {
    const event = this.emitFn(input);
    this.lastPositions.set(event.role, {
      x: event.x,
      y: event.y,
      ...(event.box ? { box: event.box } : {}),
    });
    return event;
  }

  private notifyState(): void {
    if (this.closed) return;
    this.onStateChange?.();
  }

  private emitControlEvent(
    control: "KILL" | "RESET_KILL" | "SET_DRY_RUN" | "SET_GOAL" | "SET_SCENARIO" | "START" | "PAUSE",
    extra: Record<string, unknown> = {},
  ): void {
    const pos = this.lastPositions.get("risk") ?? { x: 0.5, y: 0.5 };
    const isKill = control === "KILL";
    this.emit({
      role: "risk",
      status: isKill ? "blocked" : "idle",
      action: isKill ? "VETO" : "HOLD",
      x: pos.x,
      y: pos.y,
      ...(pos.box !== undefined && control !== "KILL" ? { box: pos.box } : {}),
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
                  ? `Goal set: ${String(extra.goal ?? this.goal)}`
                  : `Scenario set to ${this.scenario}`,
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Control commands                                                          */
  /* ------------------------------------------------------------------------ */

  handleCommand(command: ControlCommand): void {
    switch (command.type) {
      case "START": {
        if (this.killSwitch) {
          this.log.warn("command_rejected", { type: "START", reason: "kill_switch_engaged" });
          return;
        }
        this.paused = false;
        this.bumpGeneration();
        this.emitControlEvent("START");
        if (this.scenario === "trading") this.startTradeLoop();
        else this.schedulePhone(120);
        break;
      }
      case "PAUSE": {
        this.paused = true;
        this.bumpGeneration();
        this.stopTradeLoop();
        this.emitControlEvent("PAUSE");
        break;
      }
      case "KILL": {
        this.killSwitch = true;
        this.paused = true;
        this.bumpGeneration();
        this.stopTradeLoop();
        this.emitControlEvent("KILL", { killSwitch: true });
        break;
      }
      case "RESET_KILL": {
        this.killSwitch = false;
        this.emitControlEvent("RESET_KILL", { killSwitch: false });
        break;
      }
      case "SET_DRY_RUN": {
        this.dryRun = command.value;
        this.emitControlEvent("SET_DRY_RUN", { dryRun: command.value });
        break;
      }
      case "SET_GOAL": {
        this.goal = command.value;
        this.goalDone = false;
        this.phoneSettled = false;
        this.vetoedTargets.clear();
        this.phoneSteps = 0;
        this.pendingRefresh = null;
        this.phoneState = INITIAL_PHONE_STATE;
        if (this.scenario === "phone") {
          // The simulated phone just jumped back to the launcher: web targets
          // from the previous screen are stale. Wait for the workspace to
          // register fresh nodes instead of proposing against old targets.
          this.targets.web = [];
          this.screens.web = null;
          this.targetsRevision += 1;
        }
        this.bumpGeneration();
        this.emitControlEvent("SET_GOAL", { goal: command.value });
        if (this.scenario === "phone" && !this.paused && !this.killSwitch) this.schedulePhone(150);
        break;
      }
      case "SET_SCENARIO": {
        this.scenario = command.value;
        this.goalDone = false;
        this.phoneSettled = false;
        this.vetoedTargets.clear();
        this.phoneSteps = 0;
        this.tradeSteps = 0;
        this.pendingRefresh = null;
        this.phoneState = INITIAL_PHONE_STATE;
        if (command.value === "phone") {
          this.targets.web = [];
          this.screens.web = null;
          this.targetsRevision += 1;
        }
        this.bumpGeneration();
        this.stopTradeLoop();
        this.emitControlEvent("SET_SCENARIO", { scenario: command.value });
        if (command.value === "trading") {
          this.marketFeed.resetHistory();
          this.startTradeLoop();
        } else {
          this.schedulePhone(150);
        }
        break;
      }
    }
    this.log.info("command", {
      type: command.type,
      dryRun: this.dryRun,
      killSwitch: this.killSwitch,
      paused: this.paused,
      scenario: this.scenario,
    });
    this.notifyState();
  }

  /* ------------------------------------------------------------------------ */
  /* Target registration                                                       */
  /* ------------------------------------------------------------------------ */

  registerTargets(source: TargetSource, message: RegisterTargetsMessage): void {
    const targets = message.targets.map((target) => ({
      ...target,
      source,
      screen: target.screen ?? message.screen,
    }));
    this.targets[source] = targets;
    this.screens[source] = message.screen ?? null;
    this.targetsRevision += 1;

    if (
      source === "web" &&
      this.scenario === "phone" &&
      targets.length > 0 &&
      isPhoneScreen(message.screen) &&
      !this.phoneBusy
    ) {
      // Keep the server-side phone model honest after manual taps. Skipped
      // while a cycle is in flight: the EXECUTE event for the current action
      // is applied by phoneTick itself, and allowing both would double-toggle.
      this.phoneState = syncPhoneFromTargets(this.phoneState, targets, message.screen);
    }

    if (
      this.scenario === "phone" &&
      this.phoneCanRun() &&
      this.activePhoneSource() !== null &&
      !this.phoneTimer &&
      !this.phoneBusy
    ) {
      this.schedulePhone(60);
    }
  }

  handleBridgeHello(device: AndroidDevice): void {
    this.androidDevice = device;
  }

  handleBridgeDisconnected(): void {
    this.androidDevice = null;
    this.targets.android = [];
    this.screens.android = null;
    this.targetsRevision += 1;
    if (this.scenario === "phone") this.schedulePhone(60);
  }

  /* ------------------------------------------------------------------------ */
  /* Generation / cancellation                                                 */
  /* ------------------------------------------------------------------------ */

  private bumpGeneration(): void {
    this.generation += 1;
    this.aborter.abort();
    this.aborter = new AbortController();
    if (this.phoneTimer) {
      clearTimeout(this.phoneTimer);
      this.phoneTimer = null;
      this.phoneTimerDue = 0;
    }
  }

  private isCurrent(gen: number): boolean {
    return gen === this.generation && this.scenario === "phone" && !this.paused && !this.killSwitch;
  }

  private isTradeCurrent(gen: number, signal: AbortSignal, allowPaused: boolean): boolean {
    if (gen !== this.generation || signal.aborted || this.closed) return false;
    if (this.scenario !== "trading") return false;
    if (allowPaused) return true;
    return !this.paused && !this.killSwitch;
  }

  private async pacePhone(gen: number, signal: AbortSignal): Promise<boolean> {
    const ok = await sleepAbortable(this.timings.stepMs, signal);
    return ok && this.isCurrent(gen);
  }

  private async paceTrade(gen: number, signal: AbortSignal, allowPaused: boolean): Promise<boolean> {
    const ok = await sleepAbortable(this.timings.stepMs, signal);
    return ok && this.isTradeCurrent(gen, signal, allowPaused);
  }

  /* ------------------------------------------------------------------------ */
  /* Phone goal loop (primary workflow)                                        */
  /* ------------------------------------------------------------------------ */

  private phoneCanRun(): boolean {
    return this.scenario === "phone" && !this.paused && !this.killSwitch && !this.goalDone && !this.phoneSettled;
  }

  private activePhoneSource(): ActivePhoneSource | null {
    if (this.bridge.isConnected() && this.targets.android.length > 0) {
      return { source: "android", targets: this.targets.android };
    }
    if (this.targets.web.length > 0) {
      return { source: "web", targets: this.targets.web };
    }
    return null;
  }

  private schedulePhone(delay: number): void {
    if (this.closed || !this.phoneCanRun()) return;
    const due = Date.now() + Math.max(0, delay);
    if (this.phoneTimer && this.phoneTimerDue <= due) return;
    if (this.phoneTimer) clearTimeout(this.phoneTimer);
    this.phoneTimerDue = due;
    this.phoneTimer = setTimeout(
      () => {
        this.phoneTimer = null;
        this.phoneTimerDue = 0;
        void this.phoneTick();
      },
      Math.max(0, delay),
    );
  }

  private pickScannerTarget(active: ActivePhoneSource): TargetBox | null {
    if (active.source === "web") {
      const plan = planPhoneStep({ goal: this.goal, state: this.phoneState, vetoedTargets: this.vetoedTargets });
      if (plan.kind === "propose") {
        const target = active.targets.find((candidate) => candidate.targetId === plan.targetId);
        if (target) return target;
      }
    }
    return active.targets[0] ?? null;
  }

  private syntheticBoxFor(targetId: string, action: BridgeAction): Box {
    const direct = syntheticPhoneBox(targetId);
    if (direct) return direct;
    if (action === "BACK") return syntheticPhoneBox(SYSTEM_BACK_TARGET_ID) ?? { x: 0.4, y: 0.94, w: 0.2, h: 0.05 };
    if (action === "SCROLL") return syntheticPhoneBox(SYSTEM_SCROLL_TARGET_ID) ?? { x: 0.2, y: 0.3, w: 0.6, h: 0.4 };
    return syntheticPhoneBox(OPEN_APP_TARGET_ID) ?? { x: 0.44, y: 0.46, w: 0.12, h: 0.07 };
  }

  private async waitForTarget(
    source: TargetSource,
    targetId: string,
    action: BridgeAction,
    gen: number,
    signal: AbortSignal,
  ): Promise<TargetBox | null> {
    const find = (): TargetBox | undefined => this.targets[source].find((target) => target.targetId === targetId);
    const immediate = find();
    if (immediate) return immediate;
    // Viewport-level actions do not depend on a registered node.
    if (action === "BACK" || action === "SCROLL" || action === "OPEN_APP") return null;
    const deadline = Date.now() + this.timings.targetWaitMs;
    while (Date.now() < deadline) {
      if (!this.isCurrent(gen)) return null;
      const ok = await sleepAbortable(this.timings.registerPollMs, signal);
      if (!ok) return null;
      const found = find();
      if (found) return found;
    }
    return null;
  }

  private async phoneTick(): Promise<void> {
    if (this.phoneBusy || !this.phoneCanRun() || this.closed) return;
    const initial = this.activePhoneSource();
    if (!initial) return;
    const gen = this.generation;
    const signal = this.aborter.signal;
    this.phoneBusy = true;

    try {
      // After an executed action the screen changed: wait for the surface
      // (web workspace or Android bridge) to register the new node set.
      if (this.pendingRefresh !== null) {
        const baseline = this.pendingRefresh;
        const deadline = Date.now() + this.timings.refreshWaitMs;
        while (this.targetsRevision === baseline && this.isCurrent(gen) && Date.now() < deadline) {
          const ok = await sleepAbortable(this.timings.registerPollMs, signal);
          if (!ok) break;
        }
        this.pendingRefresh = null;
        if (!this.isCurrent(gen)) return;
      }

      const active = this.activePhoneSource();
      if (!active) return;
      const source = active.source;
      const targets = active.targets;

      /* 1 — Scanner: read the current app screen + interactive nodes. */
      const scanTarget = this.pickScannerTarget(active);
      if (!scanTarget) return;
      const scanBox = toBox(scanTarget);
      const scanCenter = boxCenterOf(scanBox);
      const screenLabel = source === "web" ? this.phoneState.screen : (this.screens.android ?? this.androidDevice?.packageName ?? "android");
      this.emit({
        role: "scanner",
        status: "reading",
        action: "READ",
        targetId: scanTarget.targetId,
        x: scanCenter.x,
        y: scanCenter.y,
        box: scanBox,
        payload: {
          scenario: "phone",
          source,
          screen: screenLabel,
          targetCount: targets.length,
          targetIds: targets.map((target) => target.targetId).slice(0, 16),
          ...(source === "android" && this.androidDevice?.packageName ? { packageName: this.androidDevice.packageName } : {}),
        },
        reasoning: `Reading ${scanTarget.label ?? scanTarget.targetId} · ${targets.length} screen nodes`,
      });
      if (!(await this.pacePhone(gen, signal))) return;

      /* 2 — Analyst: propose the next UI action (LLM or deterministic fallback). */
      const outcome = await this.analyst.decidePhone(
        {
          goal: this.goal,
          state: this.phoneState,
          targets,
          vetoedTargets: this.vetoedTargets,
          source,
          ...(source === "android" && this.androidDevice?.packageName
            ? { packageName: this.androidDevice.packageName }
            : {}),
        },
        signal,
      );
      if (!this.isCurrent(gen)) return;

      if (outcome.type === "done") {
        this.emitGoalDone(outcome.reason, outcome.provider, outcome.model);
        return;
      }
      if (outcome.type === "hold") {
        this.emitPhoneHold(outcome.reason, outcome.blocked, outcome.provider, outcome.model, outcome.fallbackReason);
        this.phoneSettled = true;
        return;
      }

      const decision = outcome.decision;
      if (!isBridgeAction(decision.action)) {
        this.log.error("analyst_phone_invalid_action", { action: decision.action });
        this.emitPhoneHold("Analyst proposed an action that is not valid for phone control", true, outcome.provider, outcome.model, "invalid_action");
        this.phoneSettled = true;
        return;
      }
      const action: BridgeAction = decision.action;
      const target = await this.waitForTarget(source, decision.targetId, action, gen, signal);
      if (!this.isCurrent(gen)) return;
      if (!target && (action === "TAP" || action === "TEXT_INPUT")) {
        this.emitPhoneHold(
          `Target "${decision.targetId}" is not on the current screen`,
          true,
          outcome.provider,
          outcome.model,
          "target_missing",
        );
        this.phoneSettled = true;
        return;
      }
      const box = target ? toBox(target) : this.syntheticBoxFor(decision.targetId, action);
      const center = boxCenterOf(box);
      const signalId = `phone-${++this.signalCounter}`;
      const label = target?.label ?? decision.targetId;
      const llmMeta: AnalystMeta = {
        provider: outcome.provider,
        model: outcome.model,
        ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
      };

      /* 3 — Analyst PROPOSE. */
      this.emit({
        role: "analyst",
        status: "thinking",
        action: "PROPOSE",
        targetId: decision.targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          sizeUsd: 0,
          confidence: decision.confidence,
          targetId: decision.targetId,
          provider: llmMeta.provider,
          ...(llmMeta.model ? { model: llmMeta.model } : {}),
          ...(llmMeta.fallbackReason ? { fallbackReason: llmMeta.fallbackReason } : {}),
          ...(decision.text !== undefined ? { text: decision.text } : {}),
          source,
          dryRun: this.dryRun,
        },
        reasoning: decision.reason,
      });
      if (!(await this.pacePhone(gen, signal))) return;

      /* 4 — Risk CHECK (deterministic, no LLM). */
      const rules = PHONE_RULES;
      const checks = enabledRuleKinds(rules);
      this.emit({
        role: "risk",
        status: "checking",
        action: "CHECK",
        targetId: decision.targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          targetId: decision.targetId,
          checks,
          source,
          dryRun: this.dryRun,
        },
        reasoning: `Checking ${checks.length} rules · ${action} ${decision.targetId}`,
      });
      if (!(await this.pacePhone(gen, signal))) return;

      /* 5 — Risk APPROVE / VETO. */
      this.phoneSteps += 1;
      const evaluation = evaluateRisk(
        {
          signalId,
          scenario: "phone",
          action,
          targetId: decision.targetId,
          source: "analyst",
          ...(decision.text !== undefined ? { text: decision.text } : {}),
        },
        this.riskContext("phone", targets),
        rules,
      );
      const approved = evaluation.decision.approved;
      this.emit({
        role: "risk",
        status: approved ? "success" : "blocked",
        action: approved ? "APPROVE" : "VETO",
        targetId: decision.targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          targetId: decision.targetId,
          approved,
          reasons: evaluation.decision.reasons,
          ruleKinds: evaluation.decision.ruleKinds,
          checked: evaluation.checked,
          source,
          dryRun: this.dryRun,
        },
        reasoning: approved ? `Approved · ${action} ${decision.targetId} within policy` : evaluation.decision.reasons.join(" · "),
      });
      if (!approved) {
        this.vetoedTargets.add(decision.targetId);
        this.log.warn("risk_veto", {
          scenario: "phone",
          action,
          targetId: decision.targetId,
          reasons: evaluation.decision.reasons,
        });
        if (!(await this.pacePhone(gen, signal))) return;
        return;
      }
      if (!(await this.pacePhone(gen, signal))) return;

      /* 6 — Executor: LOCK → dispatch → UNLOCK (or aborted). */
      const baseline = this.targetsRevision;
      const result = await this.executor.executePhone({
        signalId,
        action,
        targetId: decision.targetId,
        box,
        label,
        ...(decision.text !== undefined ? { text: decision.text } : {}),
        dryRun: this.dryRun,
        provider: llmMeta.provider,
        signal,
        isKilled: () => this.killSwitch,
      });
      if (gen !== this.generation) return;
      if (result === "executed") {
        if (source === "web" && this.dryRun) {
          this.phoneState = applyPhoneTarget(this.phoneState, decision.targetId);
        }
        this.pendingRefresh = baseline;
      }
    } catch (error) {
      this.log.error("phone_cycle_error", { error: errText(error) });
    } finally {
      this.phoneBusy = false;
      if (gen === this.generation && this.phoneCanRun() && this.activePhoneSource() !== null) {
        this.schedulePhone(this.timings.cycleGapMs);
      }
    }
  }

  private emitGoalDone(reason: string, provider?: string, model?: string | null): void {
    this.goalDone = true;
    const pos = this.lastPositions.get("analyst") ?? this.lastPositions.get("scanner") ?? { x: 0.5, y: 0.5 };
    this.emit({
      role: "analyst",
      status: "success",
      action: "GOAL_DONE",
      x: pos.x,
      y: pos.y,
      ...(pos.box ? { box: pos.box } : {}),
      payload: {
        scenario: "phone",
        goal: this.goal,
        summary: reason,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      },
      reasoning: reason,
    });
  }

  private emitPhoneHold(
    reason: string,
    blocked: boolean,
    provider?: string,
    model?: string | null,
    fallbackReason?: string,
  ): void {
    const pos = this.lastPositions.get("analyst") ?? this.lastPositions.get("scanner") ?? { x: 0.5, y: 0.5 };
    this.emit({
      role: "analyst",
      status: blocked ? "blocked" : "idle",
      action: "HOLD",
      x: pos.x,
      y: pos.y,
      ...(pos.box ? { box: pos.box } : {}),
      payload: {
        scenario: "phone",
        blocked,
        reason,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
      },
      reasoning: reason,
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Risk context                                                              */
  /* ------------------------------------------------------------------------ */

  private riskContext(scenario: Scenario, targets: TargetBox[]): RiskContext {
    const now = this.now();
    return {
      now,
      killSwitch: this.killSwitch,
      dryRun: this.dryRun,
      scenario,
      targets,
      androidBridgeConnected: this.bridge.isConnected(),
      androidDeviceDryRun: this.bridge.deviceDryRun(),
      stepCount: scenario === "phone" ? this.phoneSteps : this.tradeSteps,
      openPositions: this.ledger.openPositions(),
      realizedDailyLossUsd: this.ledger.realizedDailyLossUsd(now),
      lastTradeAt: this.executor.lastFillTime,
      marketPrice: this.marketFeed.currentPrice(),
    };
  }

  /* ------------------------------------------------------------------------ */
  /* Optional paper-trading scenario                                           */
  /* ------------------------------------------------------------------------ */

  private tradingCanRun(): boolean {
    return this.scenario === "trading" && !this.paused && !this.killSwitch && !this.closed;
  }

  private startTradeLoop(): void {
    if (this.tradeTimer) return;
    if (!this.tradingCanRun()) return;
    this.tradeTimer = setInterval(() => {
      void this.tradeTick();
    }, this.timings.tickMs);
    this.tradeKick = setTimeout(() => {
      this.tradeKick = null;
      void this.tradeTick();
    }, Math.min(250, this.timings.tickMs));
  }

  private stopTradeLoop(): void {
    if (this.tradeTimer) {
      clearInterval(this.tradeTimer);
      this.tradeTimer = null;
    }
    if (this.tradeKick) {
      clearTimeout(this.tradeKick);
      this.tradeKick = null;
    }
  }

  private tradingBox(targetId: string): Box {
    const registered = this.targets.web.find((target) => target.targetId === targetId);
    if (registered) return toBox(registered);
    if (targetId === "btn_buy" || targetId === "btn_sell") return TRADE_BOXES[targetId];
    return TRADING_FALLBACK_BOXES[targetId] ?? { x: 0.5, y: 0.5, w: 0.1, h: 0.05 };
  }

  private async tradeTick(): Promise<void> {
    if (this.tradeTickBusy || !this.tradingCanRun()) return;
    this.tradeTickBusy = true;
    const gen = this.generation;
    try {
      const quote = await this.marketFeed.nextQuote();
      if (gen !== this.generation || !this.tradingCanRun()) return;
      this.emitScannerTick(quote);
      if (quote.signal) {
        const marketSignal = quote.signal;
        const sig = this.aborter.signal;
        this.enqueueTrade(gen, () => this.runAnalystTrade(quote, marketSignal, gen, sig));
      }
    } catch (error) {
      this.log.error("trade_tick_error", { error: errText(error) });
    } finally {
      this.tradeTickBusy = false;
    }
  }

  private emitScannerTick(quote: Quote): void {
    const targetId = quote.tick % 2 === 1 ? "price_ticker" : "mini_chart";
    const box = this.tradingBox(targetId);
    const center = boxCenterOf(box);
    const sign = quote.deltaPct >= 0 ? "+" : "";
    this.emit({
      role: "scanner",
      status: "reading",
      action: "READ",
      targetId,
      x: center.x,
      y: center.y,
      box,
      payload: {
        scenario: "trading",
        symbol: quote.symbol,
        price: quote.price,
        deltaPct: quote.deltaPct,
        history: quote.history,
        feed: quote.feed,
        simulated: quote.simulated,
        tick: quote.tick,
        signal: quote.signal ? { direction: quote.signal.direction, deltaPct: round3(quote.signal.deltaPct) } : null,
      },
      reasoning: `Reading ${quote.symbol} · $${fmtPrice(quote.price)} · ${sign}${quote.deltaPct.toFixed(3)}%`,
    });
  }

  private enqueueTrade(gen: number, task: () => Promise<void>): void {
    this.tradeQueue = this.tradeQueue.then(async () => {
      if (this.closed) return;
      try {
        await task();
      } catch (error) {
        this.log.error("trade_task_error", { gen, error: errText(error) });
      }
    });
  }

  private async runAnalystTrade(quote: Quote, signal: MarketSignal, gen: number, sig: AbortSignal): Promise<void> {
    if (!this.isTradeCurrent(gen, sig, false)) return;
    const side = signal.direction;
    const targetId: "btn_buy" | "btn_sell" = side === "BUY" ? "btn_buy" : "btn_sell";
    const box = this.tradingBox(targetId);
    const center = boxCenterOf(box);
    const maxOrderUsd = TRADING_RULES.find((rule) => rule.kind === "MAX_ORDER_USD")?.value ?? 100;
    const maxOpenPositions = TRADING_RULES.find((rule) => rule.kind === "MAX_OPEN_POSITIONS")?.value ?? 3;

    const outcome = await this.analyst.decideTrading(
      {
        goal: this.goal,
        quote,
        signal,
        openPositions: this.ledger.openPositions(),
        stepCount: this.tradeSteps,
        maxOrderUsd,
        maxOpenPositions,
      },
      sig,
    );
    if (!this.isTradeCurrent(gen, sig, false)) return;

    if (outcome.type === "hold") {
      const holdBox = this.tradingBox("price_ticker");
      const holdCenter = boxCenterOf(holdBox);
      this.emit({
        role: "analyst",
        status: "idle",
        action: "HOLD",
        targetId: "price_ticker",
        x: holdCenter.x,
        y: holdCenter.y,
        box: holdBox,
        payload: {
          scenario: "trading",
          action: "HOLD",
          reason: outcome.reason,
          provider: outcome.provider,
          ...(outcome.model ? { model: outcome.model } : {}),
          ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
          symbol: quote.symbol,
          price: quote.price,
          tick: quote.tick,
        },
        reasoning: outcome.reason,
      });
      return;
    }

    const decision = outcome.decision;
    if (decision.action !== "BUY" && decision.action !== "SELL") return;
    const signalId = `trade-${++this.signalCounter}`;
    this.emit({
      role: "analyst",
      status: "thinking",
      action: "PROPOSE",
      targetId,
      x: center.x,
      y: center.y,
      box,
      payload: {
        scenario: "trading",
        signalId,
        action: decision.action,
        side: decision.action,
        sizeUsd: decision.sizeUsd,
        confidence: decision.confidence,
        targetId,
        provider: outcome.provider,
        ...(outcome.model ? { model: outcome.model } : {}),
        ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
        price: quote.price,
        symbol: quote.symbol,
        feed: quote.feed,
        simulated: quote.simulated,
        source: "analyst",
      },
      reasoning: decision.reason,
    });
    if (!(await this.paceTrade(gen, sig, false))) return;

    await this.runTradeRiskAndExecute({
      gen,
      sig,
      signalId,
      side: decision.action,
      sizeUsd: decision.sizeUsd,
      targetId,
      price: quote.price,
      source: "analyst",
      quote,
      allowPaused: false,
    });
  }

  private async runTradeRiskAndExecute(args: {
    gen: number;
    sig: AbortSignal;
    signalId: string;
    side: "BUY" | "SELL";
    sizeUsd: number;
    targetId: "btn_buy" | "btn_sell";
    price: number;
    source: "analyst" | "human";
    origin?: string;
    quote?: Quote;
    allowPaused: boolean;
  }): Promise<void> {
    const { gen, sig, signalId, side, sizeUsd, targetId, price, source, allowPaused } = args;
    if (!this.isTradeCurrent(gen, sig, allowPaused)) return;

    const actionBox = this.tradingBox(targetId);
    const actionCenter = boxCenterOf(actionBox);
    const riskBox = this.tradingBox("risk_badge");
    const riskCenter = boxCenterOf(riskBox);
    const rules = TRADING_RULES;
    const checks = enabledRuleKinds(rules);

    this.emit({
      role: "risk",
      status: "checking",
      action: "CHECK",
      targetId: "risk_badge",
      x: riskCenter.x,
      y: riskCenter.y,
      box: riskBox,
      payload: {
        scenario: "trading",
        signalId,
        checks,
        side,
        sizeUsd,
        price,
        source,
        targetId,
        ...(args.origin ? { origin: args.origin } : {}),
      },
      reasoning: `Checking ${checks.length} rules · ${side} $${sizeUsd.toFixed(2)}`,
    });
    if (!(await this.paceTrade(gen, sig, allowPaused))) return;

    this.tradeSteps += 1;
    const evaluation = evaluateRisk(
      {
        signalId,
        scenario: "trading",
        action: side,
        targetId,
        sizeUsd,
        ...(price > 0 ? { price } : {}),
        source,
      },
      this.riskContext("trading", this.targets.web),
      rules,
    );
    const approved = evaluation.decision.approved;
    this.emit({
      role: "risk",
      status: approved ? "success" : "blocked",
      action: approved ? "APPROVE" : "VETO",
      targetId,
      x: actionCenter.x,
      y: actionCenter.y,
      box: actionBox,
      payload: {
        scenario: "trading",
        signalId,
        targetId,
        approved,
        reasons: evaluation.decision.reasons,
        ruleKinds: evaluation.decision.ruleKinds,
        checked: evaluation.checked,
        side,
        sizeUsd,
        price,
        source,
        ...(args.origin ? { origin: args.origin } : {}),
      },
      reasoning: approved
        ? `Approved · ${side} $${sizeUsd.toFixed(2)} within limits`
        : evaluation.decision.reasons.join(" · "),
    });
    if (!approved) {
      this.log.warn("risk_veto", {
        scenario: "trading",
        source,
        side,
        sizeUsd,
        reasons: evaluation.decision.reasons,
      });
      return;
    }
    if (!(await this.paceTrade(gen, sig, allowPaused))) return;

    const fillPrice = this.marketFeed.currentPrice() ?? price;
    const currentQuote = args.quote ?? this.marketFeed.currentQuote() ?? undefined;
    await this.executor.executeTrade({
      signalId,
      side,
      price: fillPrice,
      sizeUsd,
      source,
      ...(args.origin ? { origin: args.origin } : {}),
      dryRun: this.dryRun,
      box: actionBox,
      ...(currentQuote ? { feed: currentQuote.feed, simulated: currentQuote.simulated } : {}),
      signal: sig,
      isKilled: () => this.killSwitch,
    });
  }

  /** Human BUY/SELL click from the paper terminal. Always passes the risk gate. */
  handleManualTrade(message: ManualTradeMessage): void {
    if (this.scenario !== "trading") {
      this.log.warn("manual_trade_rejected", { reason: "not_trading_scenario" });
      return;
    }
    const gen = this.generation;
    const sig = this.aborter.signal;
    const side = message.side;
    const targetId: "btn_buy" | "btn_sell" = side === "BUY" ? "btn_buy" : "btn_sell";
    const signalId = `manual-${++this.signalCounter}`;
    const quote = this.marketFeed.currentQuote();
    const price = this.marketFeed.currentPrice() ?? 0;
    this.enqueueTrade(gen, () =>
      this.runTradeRiskAndExecute({
        gen,
        sig,
        signalId,
        side,
        sizeUsd: message.sizeUsd,
        targetId,
        price,
        source: "human",
        origin: "manual",
        ...(quote ? { quote } : {}),
        allowPaused: true,
      }),
    );
  }

  /* ------------------------------------------------------------------------ */
  /* Lifecycle                                                                 */
  /* ------------------------------------------------------------------------ */

  close(): void {
    this.closed = true;
    this.bumpGeneration();
    this.stopTradeLoop();
  }
}
