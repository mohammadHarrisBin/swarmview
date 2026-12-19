import type {
  AgentEvent,
  AgentEventInput,
  AgentRole,
  AndroidDevice,
  AppSettings,
  Box,
  BridgeAction,
  ControlCommand,
  CustomAgent,
  DriverMode,
  Job,
  JobMessage,
  ManualTradeMessage,
  RegisterTargetsMessage,
  Routine,
  Scenario,
  TargetBox,
  TargetSource,
  TradeJournalEntry,
} from "@swarmview/protocol";
import { AGENT_ROLES, JobSchema, plainBlockExplanation } from "@swarmview/protocol";
import { Analyst, extractStreamingReason, llmFallbackMessage, type AnalystMeta, type JobPromptContext, type LlmConfig, type PhoneAnalystOutcome } from "./analyst";
import { localDay, parseTradeMessage, planTradeStep, readLiveQuote, screenSummary, newTradeRunState, type TradeAfter, type TradeRunState } from "./tradeJob";
import { analyzeMarket } from "./marketAnalysis";
import { isMaskedSecret } from "./redact";
import { computeNextRunAt, loadAutomation, saveAutomation } from "./automation";
import { dedupeApps, loadSettings, saveSettings, loadLlmConfig } from "./config";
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
  appAliasesForGoal,
  boxCenterOf,
  extractAppNameFromGoal,
  goalKeywords,
  isInsideAppPackage,
  isPhoneScreen,
  planPhoneStep,
  resetPhoneForGoal,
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

/** Deterministic signature of visible targets + screen/package so duplicate scans do not reset repeat detection. */
function screenFingerprint(targets: TargetBox[], screenKey?: string | null): string {
  const parts = targets
    .map((t) => `${t.targetId}|${(t.label ?? "").trim().toLowerCase()}|${(t.text ?? "").trim().toLowerCase()}|${Math.round(t.x * 20)},${Math.round(t.y * 20)}`)
    .sort();
  return `${(screenKey ?? "").trim().toLowerCase()}::${parts.join(";")}`;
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
  dataDir?: string;
  /** How often the persistent-job scheduler runs (ms). 0 disables the timer (tests). */
  jobTickMs?: number;
  onLockChange?: (holder: AgentRole | null) => void;
  onStateChange?: () => void;
  onResetRun?: () => void;
  marketAnalyzer?: typeof analyzeMarket;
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

  settings: AppSettings;
  routines: Routine[] = [];
  customAgents: CustomAgent[] = [];
  jobs: Job[] = [];

  private readonly log: ScopedLogger;
  private readonly timings: EngineTimings;
  private readonly now: () => number;
  private readonly bridge: BridgeTransport;
  private analyst: Analyst;
  private lastFallbackNotice: string | null = null;
  private skippedRoutines = new Set<string>();
  private baseLlm: LlmConfig;
  private readonly explicitLlm?: LlmConfig;
  private readonly marketFeed: MarketFeed;
  private readonly ledger = new PaperLedger();
  private readonly lock = new SingleLock();
  private readonly executor: Executor;
  private readonly emitFn: EmitFn;
  private readonly onLockChange: ((holder: AgentRole | null) => void) | undefined;
  private readonly onStateChange: (() => void) | undefined;
  private readonly onResetRun: (() => void) | undefined;
  private readonly marketAnalyzer: typeof analyzeMarket | undefined;
  private mt5PriceHistory = new Map<string, number[]>();

  private phoneState: PhoneState = INITIAL_PHONE_STATE;
  private readonly screens: Record<TargetSource, string | null> = { web: null, android: null };
  private readonly vetoedTargets = new Set<string>();
  private phoneSteps = 0;
  private tradeSteps = 0;
  private signalCounter = 0;
  private targetsRevision = 0;
  /** Repeat detector: per-screen action counts so A->B->A->B ping-pong is caught immediately. */
  private repeatFingerprint: string | null = null;
  private goalExplicitlySet = false;
  private screenActionCounts = new Map<string, number>();
  private unchangedScreenSteps = 0;
  private recentStepWindow: string[] = [];
  private repeatFallbackUsed = false;
  private pendingRefresh: number | null = null;
  /** Action that produced pendingRefresh, so Android TEXT_INPUT can wait for the settled post-keyboard snapshot. */
  private pendingRefreshAction: string | null = null;
  /** After SET_GOAL the web phone resets to the launcher; ignore in-flight stale registrations until then. */
  private webResetPending = false;

  private generation = 0;
  private aborter = new AbortController();
  private closed = false;

  private readonly lastPositions = new Map<AgentRole, { x: number; y: number; box?: Box }>();

  private phoneTimer: NodeJS.Timeout | null = null;
  private phoneTimerDue = 0;
  private phoneBusy = false;
  private phoneSettled = false;
  /** True while a single STEP cycle is running from a paused state. */
  private stepping = false;

  private tradeTimer: NodeJS.Timeout | null = null;
  private tradeKick: NodeJS.Timeout | null = null;
  private tradeTickBusy = false;
  private tradeQueue: Promise<void> = Promise.resolve();

  private jobTimer: NodeJS.Timeout | null = null;
  /** Id of the job whose goal is running in the phone loop right now. */
  private activeJob: string | null = null;
  /** Snapshot of the active job when its run started (edits apply on the next run). */
  private activeJobSnapshot: Job | null = null;
  /** In-flight Trade-job plan state for the current run. */
  private tradeRun: TradeRunState | null = null;
  private tradePendingAfter: { targetId: string; action: string; after?: TradeAfter } | null = null;
  private messageCounter = 0;

  constructor(private readonly options: EngineOptions) {
    this.log = options.log;
    this.emitFn = options.emit;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.now = options.now ?? Date.now;
    this.bridge = options.bridge ?? NO_BRIDGE;
    this.dryRun = options.dryRun ?? true;
    this.paused = options.paused ?? false;
    this.scenario = options.scenario ?? "phone";
    this.goalExplicitlySet = Boolean(options.goal && options.goal.trim().length > 0);
    this.goal = (options.goal ?? DEFAULT_GOAL).trim() || DEFAULT_GOAL;
    this.onLockChange = options.onLockChange;
    this.onStateChange = options.onStateChange;
    this.onResetRun = options.onResetRun;
    this.marketAnalyzer = options.marketAnalyzer;

    const dataDir = options.dataDir ?? "data";
    this.settings = loadSettings(dataDir);
    const automation = loadAutomation(dataDir);
    this.routines = automation.routines;
    this.customAgents = automation.customAgents;
    this.jobs = automation.jobs ?? [];
    this.explicitLlm = options.llm;
    this.baseLlm = options.llm ?? loadLlmConfig(process.env, this.settings);
    this.analyst = new Analyst(this.llmForRole("analyst", this.baseLlm), this.log);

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

    const jobTickMs = options.jobTickMs ?? 250;
    if (jobTickMs > 0) {
      this.jobTimer = setInterval(() => {
        try {
          this.tickJobs();
        } catch (error) {
          this.log.error("job_tick_failed", { error: errText(error) });
        }
      }, jobTickMs);
      this.jobTimer.unref?.();
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Public read-only views                                                    */
  /* ------------------------------------------------------------------------ */

  get lockHolder(): AgentRole | null {
    return this.lock.holder(this.now());
  }

  get stepProgress(): { current: number; budget: number } {
    const budget = this.settings.stepBudget ?? 24;
    const current = this.scenario === "phone" ? this.phoneSteps : this.tradeSteps;
    return { current, budget };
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
    control: "KILL" | "RESET_KILL" | "RESET_RUN" | "SET_DRY_RUN" | "SET_GOAL" | "SET_SCENARIO" | "START" | "PAUSE" | "STOP" | "STEP",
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
              : control === "STOP"
                ? "Automation stopped"
                : control === "STEP"
                  ? "Single step — one cycle"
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

  /** Fresh step budget, veto list, repeat detector and stale-lock cleanup for a new run. */
  private resetRunBudget(): void {
    this.phoneSteps = 0;
    this.tradeSteps = 0;
    this.vetoedTargets.clear();
    this.phoneSettled = false;
    this.repeatFingerprint = null;
    this.screenActionCounts.clear();
    this.unchangedScreenSteps = 0;
    this.recentStepWindow = [];
    this.repeatFallbackUsed = false;
    this.executor.releaseStaleLockIfIdle();
  }

  /**
   * Strict alternate target lookup: ONLY returns a clickable container overlapping/above
   * the stuck node, or another clickable control whose visible label/text genuinely matches
   * the SAME intended target/app — NEVER an unrelated button on screen.
   */
  private findAlternateTarget(
    targets: TargetBox[],
    excludeId: string,
    intendedAction: BridgeAction,
    intendedLabel: string,
  ): TargetBox | null {
    const excluded = targets.find((t) => t.targetId === excludeId) ?? null;
    const exCenter = excluded ? boxCenterOf(excluded) : null;
    const labelNorm = intendedLabel.trim().toLowerCase();
    const aliases = intendedAction === "OPEN_APP" ? appAliasesForGoal(intendedLabel || this.goal) : [];
    const scored = targets
      .filter((target) => target.targetId !== excludeId && target.clickable !== false && !this.vetoedTargets.has(target.targetId))
      .map((target) => {
        const visibleText = `${target.label ?? ""} ${target.text ?? ""}`.trim().toLowerCase();
        let score = 0;
        if (intendedAction === "OPEN_APP") {
          if (visibleText && aliases.some((a) => visibleText === a || visibleText.includes(a))) score += 5;
          else if (visibleText && labelNorm.length >= 2 && (visibleText === labelNorm || visibleText.includes(labelNorm))) score += 4;
        } else {
          if (excluded && exCenter) {
            const overlaps =
              target.x <= exCenter.x &&
              target.x + target.w >= exCenter.x &&
              target.y <= exCenter.y &&
              target.y + target.h >= exCenter.y;
            const tc = boxCenterOf(target);
            const dx = Math.abs(tc.x - exCenter.x);
            const dy = exCenter.y - tc.y;
            const iconAboveLabel = dx < 0.08 && dy > -0.02 && dy < 0.14;
            if (overlaps) score += 5;
            else if (iconAboveLabel) score += 4;
          }
          if (visibleText && labelNorm.length >= 3 && !/^n_\d+_/i.test(labelNorm) && visibleText === labelNorm) {
            score += 3;
          }
        }
        return { target, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    return scored[0]?.target ?? null;
  }

  handleCommand(command: ControlCommand): void {
    switch (command.type) {
      case "START": {
        if (this.killSwitch) {
          this.log.warn("command_rejected", { type: "START", reason: "kill_switch_engaged" });
          return;
        }
        this.paused = false;
        this.resetRunBudget();
        // Routines marked "on_start" run instead of the default goal when the
        // operator has not set a custom goal yet.
        if (this.scenario === "phone" && this.goal === DEFAULT_GOAL && !this.goalDone) {
          const routine = this.routines.find((item) => item.trigger === "on_start");
          if (routine) {
            this.goal = routine.goal;
            this.log.info("routine_triggered", { trigger: "on_start", id: routine.id, goal: routine.goal });
            this.notifyState();
          }
        }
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
      case "STOP": {
        this.paused = true;
        this.bumpGeneration();
        this.stopTradeLoop();
        this.stopRunningJobs("Stopped by user");
        this.emitControlEvent("STOP");
        break;
      }
      case "STEP": {
        if (this.killSwitch) {
          this.log.warn("command_rejected", { type: "STEP", reason: "kill_switch_engaged" });
          return;
        }
        if (this.scenario !== "phone") {
          this.log.warn("command_rejected", { type: "STEP", reason: "not_phone_scenario" });
          return;
        }
        // Step pauses the loop and runs exactly one Scanner → Analyst → Risk →
        // Executor cycle through the normal pipeline, then stops again.
        this.paused = true;
        this.stopTradeLoop();
        this.bumpGeneration();
        this.stepping = true;
        this.emitControlEvent("STEP");
        this.schedulePhone(25);
        break;
      }
      case "KILL": {
        this.killSwitch = true;
        this.paused = true;
        this.bumpGeneration();
        this.stopTradeLoop();
        this.stopJobsForKill();
        this.emitControlEvent("KILL", { killSwitch: true });
        break;
      }
      case "RESET_KILL": {
        this.killSwitch = false;
        this.emitControlEvent("RESET_KILL", { killSwitch: false });
        break;
      }
      case "RESET_RUN": {
        this.paused = true;
        this.goal = "";
        this.goalExplicitlySet = false;
        this.goalDone = false;
        this.tradeRun = null;
        this.tradePendingAfter = null;
        this.pendingRefresh = null;
        this.stopTradeLoop();
        this.stopRunningJobs("Run reset to 0");
        this.resetRunBudget();
        this.phoneState = resetPhoneForGoal(this.phoneState);
        this.bumpGeneration();
        this.onResetRun?.();
        this.emitControlEvent("RESET_RUN", { reset: true });
        this.notifyState();
        break;
      }
      case "SET_DRY_RUN": {
        this.dryRun = command.value;
        this.emitControlEvent("SET_DRY_RUN", { dryRun: command.value });
        break;
      }
      case "SET_GOAL": {
        this.goal = command.value;
        this.goalExplicitlySet = command.value.trim().length > 0;
        this.goalDone = false;
        this.resetRunBudget();
        this.pendingRefresh = null;
        this.phoneState = resetPhoneForGoal(this.phoneState);
        if (this.scenario === "phone") {
          // The simulated phone just jumped back to the launcher: web targets
          // from the previous screen are stale. Wait for the workspace to
          // register fresh nodes instead of proposing against old targets.
          this.targets.web = [];
          this.screens.web = null;
          this.targetsRevision += 1;
          this.webResetPending = true;
        }
        this.bumpGeneration();
        this.emitControlEvent("SET_GOAL", { goal: command.value });
        if (this.scenario === "phone" && !this.paused && !this.killSwitch) this.schedulePhone(150);
        break;
      }
      case "SET_SCENARIO": {
        this.scenario = command.value;
        this.goalDone = false;
        this.resetRunBudget();
        this.pendingRefresh = null;
        this.phoneState = resetPhoneForGoal(this.phoneState);
        if (command.value === "phone") {
          this.targets.web = [];
          this.screens.web = null;
          this.targetsRevision += 1;
          this.webResetPending = true;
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

  /** Per-role model/endpoint override on top of the default LLM config. */
  private llmForRole(role: string, base: LlmConfig): LlmConfig {
    // Custom agents assigned to this role can bring their own model/endpoint.
    const custom = this.customAgents.find((agent) => agent.role === role && (agent.model || agent.baseUrl || agent.apiKey));
    const withCustom: LlmConfig = custom
      ? {
          ...base,
          model: custom.model ?? base.model,
          baseUrl: custom.baseUrl ?? base.baseUrl,
          apiKey: custom.apiKey ?? base.apiKey,
        }
      : base;
    const override = this.settings.llm.roleModels?.[role];
    if (!override) return withCustom;
    return {
      ...withCustom,
      apiKey: override.apiKey ?? withCustom.apiKey,
      baseUrl: override.baseUrl ?? withCustom.baseUrl,
      model: override.model ?? withCustom.model,
    };
  }

  updateSettings(newSettings: Partial<AppSettings>): AppSettings {
    const dataDir = this.options.dataDir ?? "data";
    const cleanText = (value: string | null | undefined): string | null | undefined => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      const trimmed = value.trim();
      return trimmed === "" ? null : trimmed;
    };
    const incomingLlm: Partial<AppSettings["llm"]> = newSettings.llm ?? {};
    // A masked placeholder sent back by the browser means "keep the saved key".
    const resolveKey = (incoming: string | null | undefined, existing: string | null | undefined): string | null | undefined => {
      if (incoming === undefined) return undefined;
      if (isMaskedSecret(incoming)) return existing ?? null;
      return cleanText(incoming) ?? null;
    };
    const cleanRoleModels: Record<string, { apiKey?: string | null; baseUrl?: string | null; model?: string | null }> = {};
    for (const [role, cfg] of Object.entries(incomingLlm.roleModels ?? {})) {
      const existingKey = this.settings.llm.roleModels?.[role]?.apiKey;
      cleanRoleModels[role] = {
        ...(cfg.apiKey !== undefined ? { apiKey: resolveKey(cfg.apiKey, existingKey) ?? null } : {}),
        ...(cfg.baseUrl !== undefined ? { baseUrl: cleanText(cfg.baseUrl) ?? null } : {}),
        ...(cfg.model !== undefined ? { model: cleanText(cfg.model) ?? null } : {}),
      };
    }
    const cleanBlocked = newSettings.blockedApps
      ? dedupeApps(newSettings.blockedApps)
      : this.settings.blockedApps;
    this.settings = {
      ...this.settings,
      ...newSettings,
      llm: {
        ...this.settings.llm,
        ...incomingLlm,
        ...(incomingLlm.apiKey !== undefined ? { apiKey: resolveKey(incomingLlm.apiKey, this.settings.llm.apiKey) ?? null } : {}),
        ...(incomingLlm.baseUrl !== undefined ? { baseUrl: cleanText(incomingLlm.baseUrl) ?? null } : {}),
        ...(incomingLlm.model !== undefined ? { model: cleanText(incomingLlm.model) ?? null } : {}),
        roleModels: {
          ...(this.settings.llm.roleModels ?? {}),
          ...cleanRoleModels,
        },
      },
      blockedApps: cleanBlocked,
      fastMode: newSettings.fastMode ?? this.settings.fastMode,
    };
    saveSettings(dataDir, this.settings);
    this.baseLlm = this.explicitLlm ?? loadLlmConfig(process.env, this.settings);
    this.analyst = new Analyst(this.llmForRole("analyst", this.baseLlm), this.log);
    this.log.info("settings_updated", {
      provider: this.settings.llm.provider,
      hasApiKey: Boolean(this.settings.llm.apiKey),
      model: this.settings.llm.model,
      blockedAppsCount: this.settings.blockedApps.length,
    });
    this.notifyState();
    return this.settings;
  }

  private persistAutomation(): void {
    saveAutomation(this.options.dataDir ?? "data", {
      routines: this.routines,
      customAgents: this.customAgents,
      ...(this.jobs.length > 0 ? { jobs: this.jobs } : {}),
    });
  }

  saveRoutine(routine: Routine): Routine {
    const id = routine.id.trim() || `rt-${Date.now()}`;
    const existing = this.routines.find((item) => item.id === id);
    // Editing a routine keeps its schedule history unless the caller sets lastRunAt.
    const lastRunAt = routine.lastRunAt ?? existing?.lastRunAt;
    const next: Routine = { ...routine, id, ...(lastRunAt !== undefined ? { lastRunAt } : {}) };
    this.routines = [next, ...this.routines.filter((item) => item.id !== id)];
    this.persistAutomation();
    this.log.info("routine_saved", { id, name: next.name });
    this.notifyState();
    return next;
  }

  deleteRoutine(routineId: string): void {
    this.routines = this.routines.filter((item) => item.id !== routineId);
    this.skippedRoutines.delete(routineId);
    this.persistAutomation();
    this.log.info("routine_deleted", { id: routineId });
    this.notifyState();
  }

  saveAgent(agent: CustomAgent): CustomAgent {
    const id = agent.id.trim() || `agent-${Date.now()}`;
    const existing = this.customAgents.find((item) => item.id === id);
    const apiKey = isMaskedSecret(agent.apiKey) ? (existing?.apiKey ?? null) : agent.apiKey;
    const { hasApiKey: _ignored, ...rest } = agent;
    const next: CustomAgent = { ...rest, id, ...(apiKey !== undefined ? { apiKey } : {}) };
    this.customAgents = [next, ...this.customAgents.filter((item) => item.id !== id)];
    this.persistAutomation();
    this.log.info("agent_saved", { id, name: next.name, role: next.role });
    this.analyst = new Analyst(this.llmForRole("analyst", this.baseLlm), this.log);
    this.notifyState();
    return next;
  }

  deleteAgent(agentId: string): void {
    this.customAgents = this.customAgents.filter((item) => item.id !== agentId);
    // Routines and jobs that pointed at this agent fall back to the default analyst.
    this.routines = this.routines.map((routine) => {
      if (routine.agentId !== agentId) return routine;
      const { agentId: _removed, ...rest } = routine;
      return rest;
    });
    this.jobs = this.jobs.map((job) => {
      if (job.agentId !== agentId) return job;
      const { agentId: _removed, ...rest } = job;
      return rest;
    });
    this.persistAutomation();
    this.log.info("agent_deleted", { id: agentId });
    this.analyst = new Analyst(this.llmForRole("analyst", this.baseLlm), this.log);
    this.notifyState();
  }

  /* ------------------------------------------------------------------------ */
  /* Persistent Jobs: loop a goal until a stop condition ends it               */
  /* ------------------------------------------------------------------------ */

  /**
   * Creates or updates a job; new jobs start running right away. Editing an
   * existing job keeps its run state (status, runs, results, thread, schedule).
   * Changes apply on the next run; an active run keeps its starting snapshot.
   */
  saveJob(input: Job): Job {
    const parsed = JobSchema.parse(input);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = this.jobs.find((job) => job.id === parsed.id);
    const status = existing ? (existing.status ?? parsed.status ?? "running") : (parsed.status ?? "running");
    const fresh = !existing;
    let endsAt: string | undefined;
    if (parsed.stopType === "duration") {
      if (status === "running") {
        const changed =
          !existing ||
          existing.stopType !== "duration" ||
          existing.durationSeconds !== parsed.durationSeconds ||
          !existing.endsAt;
        endsAt = changed ? new Date(nowMs + (parsed.durationSeconds ?? 60) * 1000).toISOString() : existing.endsAt;
      } else {
        endsAt = parsed.endsAt ?? existing?.endsAt;
      }
    } else if (parsed.stopType === "until") {
      endsAt = parsed.stopAt ?? existing?.endsAt;
    } else {
      endsAt = undefined;
    }
    const job: Job = {
      ...(existing ?? {}),
      ...parsed,
      id: parsed.id.trim(),
      status,
      runs: fresh ? (parsed.runs ?? 0) : (existing.runs ?? 0),
      lastResult: fresh ? (parsed.lastResult ?? "") : (existing.lastResult ?? ""),
      createdAt: fresh ? (parsed.createdAt ?? nowIso) : (existing.createdAt ?? parsed.createdAt ?? nowIso),
      nextRunAt: status === "running" ? (existing?.nextRunAt ?? null) : null,
      ...(endsAt ? { endsAt } : {}),
      thread: fresh ? parsed.thread : (existing.thread ?? parsed.thread),
      journal: fresh ? parsed.journal : (existing.journal ?? parsed.journal),
    };
    if (!endsAt) delete (job as { endsAt?: string }).endsAt;
    if (!fresh) {
      if (existing.lastRunAt !== undefined) job.lastRunAt = existing.lastRunAt;
      else delete job.lastRunAt;
      if (existing.lastTradeAt !== undefined) job.lastTradeAt = existing.lastTradeAt;
      else delete job.lastTradeAt;
      if (existing.tradeDay !== undefined) job.tradeDay = existing.tradeDay;
      if (existing.tradesToday !== undefined) job.tradesToday = existing.tradesToday;
      if (existing.dailyLossToday !== undefined) job.dailyLossToday = existing.dailyLossToday;
    }
    if (job.thread === undefined) delete job.thread;
    if (job.journal === undefined) delete job.journal;
    this.jobs = [job, ...this.jobs.filter((item) => item.id !== job.id)];
    this.persistAutomation();
    this.log.info("job_saved", { id: job.id, name: job.name, status: job.status, stopType: job.stopType, edited: !fresh });
    this.notifyState();
    return job;
  }

  /**
   * Unpauses the swarm for an explicitly started job and schedules it right away,
   * so the user never has to type a goal and press Run. Respects the kill switch.
   */
  private resumeForJob(jobId: string): void {
    if (this.killSwitch || this.closed) {
      this.log.warn("job_start_blocked", { id: jobId, reason: this.killSwitch ? "kill_switch_engaged" : "closed" });
      return;
    }
    if (this.paused) {
      this.paused = false;
      this.stepping = false;
      this.emitControlEvent("START");
    }
    this.tickJobs();
  }

  /** Starts (or restarts) a job loop. Resets the run counter for stopped/finished jobs. */
  startJob(jobId: string): Job | null {
    const existing = this.jobs.find((job) => job.id === jobId);
    if (!existing) return null;
    const nowMs = this.now();
    const restart = existing.status !== "paused";
    let endsAt = existing.endsAt;
    if (existing.stopType === "duration") endsAt = new Date(nowMs + (existing.durationSeconds ?? 60) * 1000).toISOString();
    else if (existing.stopType === "until") endsAt = existing.stopAt ?? existing.endsAt;
    else endsAt = undefined;
    const next: Job = {
      ...existing,
      status: "running",
      nextRunAt: null,
      ...(restart ? { runs: 0, lastResult: "" } : {}),
      ...(endsAt ? { endsAt } : {}),
    };
    if (!endsAt) delete (next as { endsAt?: string }).endsAt;
    this.jobs = this.jobs.map((job) => (job.id === jobId ? next : job));
    this.persistAutomation();
    this.resetRunBudget();
    this.log.info("job_started", { id: jobId, stopType: next.stopType, endsAt: next.endsAt ?? null });
    this.notifyState();
    this.resumeForJob(jobId);
    return next;
  }

  private clearActiveJob(jobId?: string): void {
    if (jobId !== undefined && this.activeJob !== jobId) return;
    this.activeJob = null;
    this.activeJobSnapshot = null;
    this.tradeRun = null;
    this.tradePendingAfter = null;
  }

  private jobRole(job: Job): AgentRole {
    const agentId = job.agentId ?? "";
    return (AGENT_ROLES as readonly string[]).includes(agentId) ? (agentId as AgentRole) : "analyst";
  }

  private appendJobMessage(job: Job, message: Omit<JobMessage, "id">): JobMessage[] {
    this.messageCounter += 1;
    const next: JobMessage = { ...message, id: `msg-${this.now()}-${this.messageCounter}` };
    return [...(job.thread ?? []), next].slice(-300);
  }

  private jobContextFor(job: Job): JobPromptContext | undefined {
    const thread = job.thread ?? [];
    if (thread.length === 0) return undefined;
    const recentResults = thread
      .filter((message) => message.sender === "agent")
      .slice(-5)
      .map((message) => `Run ${message.run ?? "?"}: ${message.text}`);
    const operatorMessages = thread
      .filter((message) => message.sender === "user")
      .slice(-5)
      .map((message) => message.text);
    if (recentResults.length === 0 && operatorMessages.length === 0) return undefined;
    return {
      ...(recentResults.length > 0 ? { recentResults } : {}),
      ...(operatorMessages.length > 0 ? { operatorMessages } : {}),
    };
  }

  pauseJob(jobId: string): Job | null {
    const existing = this.jobs.find((job) => job.id === jobId);
    if (!existing) return null;
    if (this.activeJob === jobId) {
      this.clearActiveJob(jobId);
      this.bumpGeneration();
    }
    const next: Job = { ...existing, status: "paused", nextRunAt: null };
    this.jobs = this.jobs.map((job) => (job.id === jobId ? next : job));
    this.persistAutomation();
    this.log.info("job_paused", { id: jobId });
    this.notifyState();
    return next;
  }

  stopJob(jobId: string): Job | null {
    const existing = this.jobs.find((job) => job.id === jobId);
    if (!existing) return null;
    if (this.activeJob === jobId) {
      this.clearActiveJob(jobId);
      this.bumpGeneration();
    }
    const next: Job = { ...existing, status: "stopped", nextRunAt: null };
    this.jobs = this.jobs.map((job) => (job.id === jobId ? next : job));
    this.persistAutomation();
    this.log.info("job_stopped", { id: jobId });
    this.notifyState();
    return next;
  }

  deleteJob(jobId: string): void {
    if (this.activeJob === jobId) {
      this.clearActiveJob(jobId);
      this.bumpGeneration();
    }
    this.jobs = this.jobs.filter((job) => job.id !== jobId);
    this.persistAutomation();
    this.log.info("job_deleted", { id: jobId });
    this.notifyState();
  }

  /** Stops every running job at once and records why. */
  private stopRunningJobs(reason: string): void {
    let changed = false;
    let killedActive = false;
    this.jobs = this.jobs.map((job) => {
      if (job.status !== "running") return job;
      changed = true;
      if (this.activeJob === job.id) killedActive = true;
      const thread = this.appendJobMessage(job, {
        ts: new Date(this.now()).toISOString(),
        sender: "agent",
        role: this.jobRole(job),
        run: job.runs ?? 0,
        text: reason,
      });
      return { ...job, status: "stopped", nextRunAt: null, lastResult: reason, thread };
    });
    if (this.activeJob !== null) {
      this.clearActiveJob();
      this.bumpGeneration();
    }
    if (changed || killedActive) {
      this.persistAutomation();
      this.log.info("jobs_stopped", { reason });
      this.notifyState();
    }
  }

  /** Kill switch path: stop every running job with a clear result line. */
  private stopJobsForKill(): void {
    this.stopRunningJobs("Stopped by kill switch");
  }

  /** Returns a plain reason when a Trade job's optional daily caps are hit. */
  private tradeCapReason(job: Job, nowMs: number): string | null {
    if (job.jobType !== "trade" || !job.trade) return null;
    const today = localDay(nowMs);
    const activeToday = job.tradeDay === today;
    const tradesToday = activeToday ? (job.tradesToday ?? 0) : 0;
    if (job.trade.maxTradesPerDay !== undefined && tradesToday >= job.trade.maxTradesPerDay) {
      return `Paused: daily trade cap reached (${tradesToday}/${job.trade.maxTradesPerDay} trades today). Raise or clear the cap, then resume the job.`;
    }
    const lossToday = activeToday ? (job.dailyLossToday ?? 0) : 0;
    if (job.trade.maxDailyLoss !== undefined && job.trade.maxDailyLoss > 0 && lossToday >= job.trade.maxDailyLoss) {
      return `Paused: daily loss cap reached ($${lossToday.toFixed(2)} of $${job.trade.maxDailyLoss.toFixed(2)}). Review the account, then resume the job.`;
    }
    return null;
  }

  /** Pauses a running job with a plain reason in its thread, result, and journal. */
  private pauseJobWithReason(job: Job, reason: string, nowMs: number): Job {
    const nowIso = new Date(nowMs).toISOString();
    const entry: TradeJournalEntry = {
      ts: nowIso,
      run: job.runs ?? 0,
      action: "Paused",
      ...(job.trade?.lotSize !== undefined ? { lot: job.trade.lotSize } : {}),
      ...(job.trade?.stopLoss !== undefined ? { sl: job.trade.stopLoss } : {}),
      ...(job.trade?.takeProfit !== undefined ? { tp: job.trade.takeProfit } : {}),
      result: reason.slice(0, 500),
      ok: false,
    };
    return {
      ...job,
      status: "paused",
      nextRunAt: null,
      lastResult: reason.slice(0, 500),
      thread: this.appendJobMessage(job, {
        ts: nowIso,
        sender: "agent",
        role: this.jobRole(job),
        run: job.runs ?? 0,
        text: reason.slice(0, 1000),
      }),
      journal: [...(job.journal ?? []), entry].slice(-300),
    };
  }

  /**
   * Job scheduler: enforces stop conditions and starts the next due run.
   * Called on a timer, and on demand in tests.
   */
  tickJobs(nowMs: number = this.now()): void {
    if (this.closed) return;
    if (this.killSwitch) {
      this.stopJobsForKill();
      return;
    }
    // Pause holds the whole swarm, including persistent job scheduling.
    if (this.paused) return;
    let changed = false;
    for (const job of [...this.jobs]) {
      if (job.status !== "running") continue;
      const endsAtMs = job.endsAt ? Date.parse(job.endsAt) : NaN;
      if ((job.stopType === "duration" || job.stopType === "until") && Number.isFinite(endsAtMs) && nowMs >= endsAtMs) {
        if (this.activeJob === job.id) {
          this.clearActiveJob(job.id);
          this.bumpGeneration();
        }
        const finishLine = "Finished — stop time reached";
        this.jobs = this.jobs.map((item) =>
          item.id === job.id
            ? {
                ...item,
                status: "finished",
                nextRunAt: null,
                lastResult: finishLine,
                thread: this.appendJobMessage(item, {
                  ts: new Date(nowMs).toISOString(),
                  sender: "agent",
                  role: this.jobRole(item),
                  run: item.runs ?? 0,
                  text: finishLine,
                }),
              }
            : item,
        );
        changed = true;
        continue;
      }
      if (this.activeJob === job.id) continue;
      const capReason = this.tradeCapReason(job, nowMs);
      if (capReason) {
        this.jobs = this.jobs.map((item) => (item.id === job.id ? this.pauseJobWithReason(item, capReason, nowMs) : item));
        changed = true;
        continue;
      }
      if (this.activeJob !== null || this.phoneBusy || this.phoneTimer) break;
      const nextMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
      if (Number.isFinite(nextMs) && nowMs < nextMs) continue;
      this.startJobIteration(job, nowMs);
      changed = true;
      break;
    }
    if (changed) {
      this.persistAutomation();
      this.notifyState();
    }
  }

  private startJobIteration(job: Job, nowMs: number): void {
    const runs = (job.runs ?? 0) + 1;
    const today = localDay(nowMs);
    const normalized: Job =
      job.jobType === "trade" && job.tradeDay !== today
        ? { ...job, tradeDay: today, tradesToday: 0, dailyLossToday: 0 }
        : job;
    this.activeJob = normalized.id;
    this.activeJobSnapshot = { ...normalized, runs };
    if (normalized !== job) {
      this.jobs = this.jobs.map((item) => (item.id === job.id ? { ...normalized, runs } : item));
    }
    this.tradeRun = job.jobType === "trade" ? newTradeRunState() : null;
    this.tradePendingAfter = null;
    this.vetoedTargets.clear();
    this.jobs = this.jobs.map((item) =>
      item.id === job.id
        ? {
            ...item,
            runs,
            lastRunAt: new Date(nowMs).toISOString(),
            nextRunAt: null,
          }
        : item,
    );
    const goal =
      job.jobType === "trade"
        ? job.goal.trim() || `Trade ${job.trade?.symbol ?? "XAUUSD"} on ${job.trade?.app ?? "MetaTrader 5"}`
        : job.goal;
    this.log.info("job_run_started", { id: job.id, runs, goal, jobType: job.jobType ?? "goal" });
    this.handleCommand({ type: "SET_GOAL", value: goal });
    this.handleCommand({ type: "START" });
  }

  /** Records the result of the active job run, posts it to the job thread, and schedules the next one. */
  private finishJobIteration(goalDone: boolean, line: string): void {
    const id = this.activeJob;
    if (!id) return;
    const snapshot = this.activeJobSnapshot;
    this.clearActiveJob();
    const job = this.jobs.find((item) => item.id === id);
    if (!job || job.status !== "running") return;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const result = (line.trim() || (goalDone ? "Goal complete" : "Run ended")).slice(0, 500);
    const endsAtMs = job.endsAt ? Date.parse(job.endsAt) : NaN;
    const timedOut =
      (job.stopType === "duration" || job.stopType === "until") && Number.isFinite(endsAtMs) && nowMs >= endsAtMs;
    const doneByCondition = job.stopType === "when_done" && goalDone;
    const thread = this.appendJobMessage(job, {
      ts: nowIso,
      sender: "agent",
      role: this.jobRole(snapshot ?? job),
      run: job.runs ?? snapshot?.runs ?? 0,
      text: timedOut && !doneByCondition ? `${result} · stop time reached` : result,
    });
    const openedTrade = snapshot?.jobType === "trade" && goalDone && /\bOpened\s+(?:Buy|Sell)\s/i.test(result);
    const closedTrade = snapshot?.jobType === "trade" && goalDone && /^Closed\s/i.test(result);
    const refused = /^Refused:/i.test(result);
    const pausedByCap = /^Paused:/i.test(result);
    const skipped = /^Skipped:/i.test(result);
    const tradeAction = openedTrade
      ? `Open ${this.tradeRun?.side ?? "Buy"}`
      : closedTrade
        ? "Close"
        : pausedByCap
          ? "Paused"
          : refused
            ? "Blocked"
            : skipped
              ? "Skip"
              : "Check";
    const tradeSnapshot = snapshot?.jobType === "trade" ? snapshot : null;
    const journalEntry: TradeJournalEntry | null = tradeSnapshot
      ? {
          ts: nowIso,
          run: job.runs ?? snapshot?.runs ?? 0,
          action: tradeAction,
          ...(tradeSnapshot.trade?.lotSize !== undefined ? { lot: tradeSnapshot.trade.lotSize } : {}),
          ...(this.tradeRun?.entry !== undefined ? { entry: this.tradeRun.entry } : {}),
          ...(tradeSnapshot.trade?.stopLoss !== undefined ? { sl: tradeSnapshot.trade.stopLoss } : {}),
          ...(tradeSnapshot.trade?.takeProfit !== undefined ? { tp: tradeSnapshot.trade.takeProfit } : {}),
          result: (timedOut && !doneByCondition ? `${result} · stop time reached` : result).slice(0, 500),
          ok: goalDone,
        }
      : null;
    const journal = journalEntry ? [...(job.journal ?? []), journalEntry].slice(-300) : job.journal;
    const today = localDay(nowMs);
    const activeToday = job.tradeDay === today;
    const tradesToday = (activeToday ? (job.tradesToday ?? 0) : 0) + (openedTrade ? 1 : 0);
    const lossMatch = !openedTrade ? /\bloss\s*\$?(\d+(?:\.\d+)?)/i.exec(result) : null;
    const dailyLossToday = (activeToday ? (job.dailyLossToday ?? 0) : 0) + (lossMatch?.[1] ? Number(lossMatch[1]) : 0);
    const tradeCounters: Partial<Job> = tradeSnapshot
      ? { tradeDay: today, tradesToday, dailyLossToday }
      : {};
    const next: Job =
      pausedByCap
        ? {
            ...job,
            ...tradeCounters,
            lastRunAt: nowIso,
            lastResult: result,
            status: "paused",
            nextRunAt: null,
            thread,
            ...(journal ? { journal } : {}),
          }
        : doneByCondition || timedOut
        ? {
            ...job,
            ...tradeCounters,
            lastRunAt: nowIso,
            lastResult: timedOut && !doneByCondition ? `${result} · stop time reached` : result,
            status: "finished",
            nextRunAt: null,
            thread,
            ...(journal ? { journal } : {}),
            ...(openedTrade || this.tradeRun?.orderSubmitted ? { lastTradeAt: nowIso } : {}),
          }
        : {
            ...job,
            ...tradeCounters,
            lastRunAt: nowIso,
            lastResult: result,
            nextRunAt: new Date(nowMs + Math.max(5, job.delaySeconds) * 1000).toISOString(),
            thread,
            ...(journal ? { journal } : {}),
            ...(openedTrade || this.tradeRun?.orderSubmitted ? { lastTradeAt: nowIso } : {}),
          };
    this.jobs = this.jobs.map((item) => (item.id === id ? next : item));
    this.log.info("job_run_finished", {
      id,
      goalDone,
      status: next.status,
      nextRunAt: next.nextRunAt ?? null,
      result: next.lastResult,
    });
    this.persistAutomation();
    this.notifyState();
  }

  /** Posts a message to a job's thread; Trade jobs apply safe structured overrides. */
  postJobMessage(jobId: string, rawText: string): Job | null {
    const existing = this.jobs.find((job) => job.id === jobId);
    if (!existing) return null;
    const text = rawText.trim().slice(0, 1000);
    if (!text) return existing;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let next: Job = {
      ...existing,
      thread: this.appendJobMessage(existing, { ts: nowIso, sender: "user", text }),
    };
    let reply: string | null = null;
    if (next.jobType === "trade" && next.trade) {
      const parsed = parseTradeMessage(text, next.trade);
      if (parsed.understood) {
        next = { ...next, trade: { ...next.trade, ...parsed.updates } };
        const parts = [...parsed.changes];
        if (parsed.pause && next.status !== "paused") {
          if (this.activeJob === jobId) {
            this.clearActiveJob(jobId);
            this.bumpGeneration();
          }
          next = { ...next, status: "paused", nextRunAt: null };
          parts.push('Paused the job. Send "resume" to start it again.');
        }
        if (parsed.resume && next.status !== "running") {
          let endsAt = next.endsAt;
          if (next.stopType === "duration") endsAt = new Date(nowMs + (next.durationSeconds ?? 60) * 1000).toISOString();
          else if (next.stopType === "until") endsAt = next.stopAt ?? next.endsAt;
          next = { ...next, status: "running", nextRunAt: null, ...(endsAt ? { endsAt } : {}) };
          parts.push("Resumed the job.");
        }
        reply = parts.length > 0 ? parts.join(" ") : "No trade setting changed.";
      } else {
        reply = "Saved as guidance for the next runs. No trade setting changed.";
      }
    } else {
      reply = "Saved as guidance for the next run.";
    }
    if (reply) {
      next = {
        ...next,
        thread: this.appendJobMessage(next, {
          ts: new Date(this.now()).toISOString(),
          sender: "agent",
          role: this.jobRole(next),
          ...(next.runs !== undefined ? { run: next.runs } : {}),
          text: reply,
        }),
      };
    }
    if (this.activeJob === jobId && this.activeJobSnapshot) {
      this.activeJobSnapshot = { ...this.activeJobSnapshot, thread: next.thread };
    }
    this.jobs = this.jobs.map((job) => (job.id === jobId ? next : job));
    this.persistAutomation();
    this.log.info("job_message", { id: jobId, understood: reply !== null, chars: text.length });
    this.notifyState();
    return next;
  }

  /**
   * Fires every interval/daily routine whose next run time has passed.
   * Runs on the server timer, so scheduled routines fire with no browser open.
   */
  tickRoutines(nowMs: number = this.now()): string[] {
    const fired: string[] = [];
    if (this.scenario !== "phone") return fired;
    const due = [...this.routines].filter((routine) => {
      if (routine.trigger !== "interval" && routine.trigger !== "daily") return false;
      const next = computeNextRunAt(routine, nowMs);
      return next !== null && next <= nowMs;
    });
    // Drop skip markers for routines that are no longer due or were deleted.
    const dueIds = new Set(due.map((routine) => routine.id));
    for (const id of [...this.skippedRoutines]) if (!dueIds.has(id)) this.skippedRoutines.delete(id);
    if (due.length === 0) return fired;
    if (this.killSwitch) {
      // Log once per due window instead of every timer tick; the routine stays
      // due and fires after the kill switch is released.
      for (const routine of due) {
        if (this.skippedRoutines.has(routine.id)) continue;
        this.skippedRoutines.add(routine.id);
        this.log.warn("routine_skipped", { id: routine.id, reason: "kill_switch_engaged" });
      }
      return fired;
    }
    // Fire one routine per tick so two due routines never overwrite each other's goal.
    const routine = due[0];
    if (!routine) return fired;
    this.skippedRoutines.delete(routine.id);
    const updated: Routine = { ...routine, lastRunAt: new Date(nowMs).toISOString() };
    this.routines = this.routines.map((item) => (item.id === routine.id ? updated : item));
    this.persistAutomation();
    this.log.info("routine_triggered", { trigger: routine.trigger, id: routine.id, goal: routine.goal });
    this.handleCommand({ type: "SET_GOAL", value: routine.goal });
    this.handleCommand({ type: "START" });
    fired.push(routine.id);
    this.notifyState();
    return fired;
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
    if (source === "web") {
      const ids = targets.map((target) => target.targetId);
      // A render can briefly report the new screen name with the previous
      // screen's DOM nodes. Drop that mixed set instead of flapping targets.
      const mixed = message.screen === "mt5" ? ids.includes("app_mt5") : message.screen === "launcher" ? ids.some((id) => id.startsWith("mt5_")) : false;
      if (mixed) return;
      if (this.webResetPending) {
        if (message.screen === "launcher") this.webResetPending = false;
        else return;
      }
    }
    this.targets[source] = targets;
    this.screens[source] = message.screen ?? null;
    if (
      source === "android" &&
      message.screen &&
      message.screen !== "android" &&
      message.screen !== "inactive" &&
      message.screen !== "com.swarmview.overlay" &&
      message.screen !== "com.android.systemui" &&
      this.androidDevice
    ) {
      this.androidDevice = { ...this.androidDevice, packageName: message.screen };
    }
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
    if (!this.goalExplicitlySet && this.goal === DEFAULT_GOAL) {
      this.paused = true;
      this.goal = "";
      this.notifyState();
    }
  }

  handleBridgeDisconnected(): void {
    const hadDevice = this.androidDevice !== null;
    this.androidDevice = null;
    this.targets.android = [];
    this.screens.android = null;
    this.targetsRevision += 1;
    if (hadDevice && this.scenario === "phone" && !this.goalDone && !this.paused && !this.killSwitch) {
      // Stop the live run cleanly: abort in-flight work (releases the executor
      // lock) and tell the user in chat and the status log.
      const message = "Android bridge disconnected — live run stopped. Reconnect the phone and press Start to continue.";
      this.log.warn("android_bridge_disconnected", { goal: this.goal });
      this.phoneSettled = true;
      this.bumpGeneration();
      this.emit({
        role: "executor",
        status: "error",
        action: "ERROR",
        x: 0.5,
        y: 0.5,
        payload: { scenario: "phone", reason: "bridge_disconnected", message },
        reasoning: message,
      });
      return;
    }
    if (this.scenario === "phone") this.schedulePhone(60);
  }

  /* ------------------------------------------------------------------------ */
  /* Generation / cancellation                                                 */
  /* ------------------------------------------------------------------------ */

  private bumpGeneration(): void {
    this.generation += 1;
    this.stepping = false;
    this.lastFallbackNotice = null;
    this.aborter.abort();
    this.aborter = new AbortController();
    if (this.phoneTimer) {
      clearTimeout(this.phoneTimer);
      this.phoneTimer = null;
      this.phoneTimerDue = 0;
    }
  }

  private isCurrent(gen: number): boolean {
    return gen === this.generation && this.scenario === "phone" && !this.killSwitch && (this.stepping || !this.paused);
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
    if (this.scenario !== "phone" || this.killSwitch || this.goalDone || this.phoneSettled) return false;
    if (!this.goal.trim()) return false;
    return this.stepping || !this.paused;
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
    if (!initial) {
      this.stepping = false;
      return;
    }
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
        const refreshedAction = this.pendingRefreshAction;
        this.pendingRefresh = null;
        this.pendingRefreshAction = null;
        if (!this.isCurrent(gen)) return;
        if (refreshedAction === "TEXT_INPUT" && this.bridge.isConnected() && this.targets.android.length > 0) {
          // Android publishes a second snapshot ~650ms after TEXT_INPUT, once the keyboard
          // has closed and the layout settled. Wait for it (bounded) before planning BUY/SELL.
          const settledBaseline = this.targetsRevision;
          const settleDeadline = Date.now() + 900;
          while (this.targetsRevision === settledBaseline && this.isCurrent(gen) && Date.now() < settleDeadline) {
            const ok = await sleepAbortable(this.timings.registerPollMs, signal);
            if (!ok) break;
          }
          if (!this.isCurrent(gen)) return;
        }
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
      // Stream the readable "reason" text from the LLM reply so the chat bubble
      // types out plain words live. Raw JSON never reaches the chat view.
      const tradeJob = this.activeJobSnapshot?.jobType === "trade" ? this.activeJobSnapshot : null;
      let outcome: PhoneAnalystOutcome;
      if (tradeJob) {
        // Trade jobs follow a fixed server-built plan; the LLM is only asked
        // to pick an existing control when labels differ or are unexpected.
        outcome = await this.decideTradePhone(tradeJob, targets, source, signal, gen);
        if (!this.isCurrent(gen)) return;
      } else {
        const streamId = `stream-${gen}-${this.phoneSteps}`;
        const emitStream = (delta: string) => {
          const pos = this.lastPositions.get("analyst") ?? { x: 0.5, y: 0.5 };
          this.emit({
            role: "analyst",
            status: "thinking",
            action: "STREAM",
            x: pos.x,
            y: pos.y,
            payload: {
              scenario: "phone",
              streamId,
              delta,
              provider: "llm",
              ...(this.analyst.model ? { model: this.analyst.model } : {}),
            },
          });
        };
        // Empty delta first: the chat shows a "thinking" state before the first word.
        if (this.analyst.configured) emitStream("");
        let streamRaw = "";
        let streamShown = "";
        let streamLastFlush = 0;
        const flushStream = (force = false) => {
          const readable = extractStreamingReason(streamRaw);
          if (readable.length <= streamShown.length || !readable.startsWith(streamShown)) return;
          if (!force && readable.length - streamShown.length < 24 && Date.now() - streamLastFlush < 80) return;
          const delta = readable.slice(streamShown.length);
          streamShown = readable;
          streamLastFlush = Date.now();
          emitStream(delta);
        };
        const onDelta = (delta: string) => {
          streamRaw += delta;
          flushStream();
        };
        const jobContext = this.activeJob && this.activeJobSnapshot ? this.jobContextFor(this.activeJobSnapshot) : undefined;
        outcome = await this.analyst.decidePhone(
          {
            goal: this.goal,
            state: this.phoneState,
            targets,
            vetoedTargets: this.vetoedTargets,
            source,
            ...(source === "android" && this.androidDevice?.packageName
              ? { packageName: this.androidDevice.packageName }
              : {}),
            ...(jobContext ? { jobContext } : {}),
          },
          signal,
          onDelta,
        );
        flushStream(true);
        if (!this.isCurrent(gen)) return;

        // Surface LLM failures (timeout, bad key, unknown model, bad response) once per reason.
        if (outcome.provider === "llm") {
          this.lastFallbackNotice = null;
        } else if (outcome.fallbackReason && outcome.fallbackReason !== "no_llm_configured" && outcome.fallbackReason !== "aborted") {
          const message = llmFallbackMessage(outcome.fallbackReason, this.analyst.model);
          if (message !== this.lastFallbackNotice) {
            this.lastFallbackNotice = message;
            this.log.warn("analyst_llm_fallback", { reason: outcome.fallbackReason, message });
            const pos = this.lastPositions.get("analyst") ?? { x: 0.5, y: 0.5 };
            this.emit({
              role: "analyst",
              status: "error",
              action: "ERROR",
              x: pos.x,
              y: pos.y,
              ...(pos.box ? { box: pos.box } : {}),
              payload: {
                scenario: "phone",
                reason: outcome.fallbackReason,
                message,
                provider: outcome.provider,
                ...(outcome.model ? { model: outcome.model } : {}),
              },
              reasoning: message,
            });
          }
        }
      }

      if (outcome.type === "done") {
        this.emitGoalDone(outcome.reason, outcome.provider, outcome.model);
        return;
      }
      if (outcome.type === "hold") {
        this.emitPhoneHold(
          outcome.reason,
          outcome.blocked,
          outcome.provider,
          outcome.model,
          outcome.fallbackReason,
          outcome.blocked ? outcome.reason : undefined,
        );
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
      let action: BridgeAction = decision.action;
      let targetId = decision.targetId;
      let target = await this.waitForTarget(source, targetId, action, gen, signal);
      if (!this.isCurrent(gen)) return;
      if (!target && (action === "TAP" || action === "TEXT_INPUT")) {
        this.emitPhoneHold(
          `Could not use "${targetId}": the control is not on the current screen. Screen showed: ${screenSummary(targets)}.`,
          true,
          outcome.provider,
          outcome.model,
          "target_missing",
        );
        this.phoneSettled = true;
        return;
      }
      let box = target ? toBox(target) : this.syntheticBoxFor(targetId, action);
      let center = boxCenterOf(box);
      let label = target?.label ?? targetId;
      let reason = decision.reason;

      // Repeat & ping-pong detector across BOTH executed and vetoed actions using true screen fingerprinting.
      const fp = screenFingerprint(
        targets,
        source === "android" ? (this.screens.android ?? this.androidDevice?.packageName) : this.phoneState.screen,
      );
      const screenChanged = this.repeatFingerprint !== fp;
      if (screenChanged) {
        this.repeatFingerprint = fp;
        this.screenActionCounts.clear();
        this.unchangedScreenSteps = 0;
        this.repeatFallbackUsed = false;
      }
      const coordKey = `${Math.round(center.x * 20)},${Math.round(center.y * 20)}`;
      const currentRepeatKey = `${action}:${targetId}@${coordKey}`;
      const repeatLimit = Math.max(2, Math.min(10, this.settings.repeatLimit ?? 2));

      // Multi-screen bounce cycle detector (catches Screen A -> Screen B -> Screen A -> Screen B).
      const cycleKey = `${fp}|${currentRepeatKey}`;
      const priorBounceCount = this.recentStepWindow.filter((item) => item === cycleKey).length;
      this.recentStepWindow.push(cycleKey);
      if (this.recentStepWindow.length > 10) this.recentStepWindow.shift();
      if (screenChanged && priorBounceCount + 1 >= repeatLimit) {
        const stopReason = `Stopped: bounced back and forth between the same two screens without making progress (${action} on "${label}" repeated ${priorBounceCount + 1} times).`;
        this.log.warn("multi_screen_bounce_stopped", { action, targetId, label, count: priorBounceCount + 1 });
        this.emitPhoneHold(stopReason, true, outcome.provider, outcome.model, "bounce_loop", stopReason);
        this.phoneSettled = true;
        return;
      }

      const nextCount = (this.screenActionCounts.get(currentRepeatKey) ?? 0) + 1;
      this.screenActionCounts.set(currentRepeatKey, nextCount);
      this.unchangedScreenSteps += 1;

      const pingPongHit = this.unchangedScreenSteps >= repeatLimit * 2 + 1;
      if (nextCount >= repeatLimit || pingPongHit) {
        if (!this.repeatFallbackUsed && !pingPongHit) {
          this.repeatFallbackUsed = true;
          this.vetoedTargets.add(targetId);
          const appFromGoal = extractAppNameFromGoal(this.goal);
          const targetLabel = (target?.label ?? target?.text ?? "").trim();
          const alternate = this.findAlternateTarget(targets, targetId, action, targetLabel || targetId);
          const currentPkg = source === "android" ? (this.screens.android ?? this.androidDevice?.packageName ?? null) : null;
          if (action === "TAP" && (appFromGoal || (targetLabel && !/^n_\d+_/i.test(targetLabel)))) {
            const launchName = appFromGoal ?? targetLabel;
            const openKey = `OPEN_APP:${launchName}@10,10`;
            if ((this.screenActionCounts.get(openKey) ?? 0) === 0 && !isInsideAppPackage(currentPkg, launchName)) {
              this.log.warn("repeat_smart_fallback_open_app", { stuckTarget: targetId, launchName, repeatCount: nextCount });
              action = "OPEN_APP";
              targetId = launchName;
              target = null;
              box = this.syntheticBoxFor(targetId, "OPEN_APP");
              center = boxCenterOf(box);
              label = launchName;
              reason = `Tapping "${targetLabel || decision.targetId}" did not change the screen; switching to OPEN_APP for "${launchName}".`;
              this.screenActionCounts.set(`${action}:${targetId}@${Math.round(center.x * 20)},${Math.round(center.y * 20)}`, 1);
            } else {
              const stopReason = `Stopped to avoid a loop: "${label}" did not change the screen and OPEN_APP was already tried.`;
              this.emitPhoneHold(stopReason, true, outcome.provider, outcome.model, "repeat_loop", stopReason);
              this.phoneSettled = true;
              return;
            }
          } else if (alternate) {
            this.log.warn("repeat_smart_fallback_alternate", { stuckTarget: targetId, alternate: alternate.targetId, repeatCount: nextCount });
            action = "TAP";
            targetId = alternate.targetId;
            target = alternate;
            box = toBox(alternate);
            center = boxCenterOf(box);
            label = alternate.label ?? alternate.targetId;
            reason = `"${decision.targetId}" did not change the screen; trying matching control "${label}" instead.`;
            this.screenActionCounts.set(`${action}:${targetId}@${Math.round(center.x * 20)},${Math.round(center.y * 20)}`, 1);
          } else {
            const stopReason = `Stopped to avoid a loop: ${action} on "${label}" ran ${nextCount} times with no screen change and no matching alternate control was found.`;
            this.emitPhoneHold(stopReason, true, outcome.provider, outcome.model, "repeat_loop", stopReason);
            this.phoneSettled = true;
            return;
          }
        } else {
          const stopReason = `Stopped to avoid a loop: screen did not change after ${this.unchangedScreenSteps} attempts (${action} on "${label}").`;
          this.emitPhoneHold(stopReason, true, outcome.provider, outcome.model, "repeat_loop", stopReason);
          this.phoneSettled = true;
          return;
        }
      }

      const signalId = `phone-${++this.signalCounter}`;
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
        targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          sizeUsd: 0,
          confidence: decision.confidence,
          targetId,
          provider: llmMeta.provider,
          ...(llmMeta.model ? { model: llmMeta.model } : {}),
          ...(llmMeta.fallbackReason ? { fallbackReason: llmMeta.fallbackReason } : {}),
          ...(decision.text !== undefined ? { text: decision.text } : {}),
          source,
          dryRun: this.dryRun,
        },
        reasoning: reason,
      });
      if (!(await this.pacePhone(gen, signal))) return;

      /* 4 — Risk CHECK (deterministic, no LLM). */
      const rules = this.settings.stepBudget
        ? PHONE_RULES.map((rule) => (rule.kind === "MAX_STEPS" ? { ...rule, limit: this.settings.stepBudget! } : rule))
        : PHONE_RULES;
      const checks = enabledRuleKinds(rules);
      this.emit({
        role: "risk",
        status: "checking",
        action: "CHECK",
        targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          targetId,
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
          targetId,
          source: "analyst",
          ...(decision.text !== undefined ? { text: decision.text } : {}),
        },
        this.riskContext("phone", targets),
        rules,
      );
      const approved = evaluation.decision.approved;
      const vetoHelp = approved ? undefined : plainBlockExplanation(evaluation.decision.ruleKinds, evaluation.decision.reasons);
      this.emit({
        role: "risk",
        status: approved ? "success" : "blocked",
        action: approved ? "APPROVE" : "VETO",
        targetId,
        x: center.x,
        y: center.y,
        box,
        payload: {
          scenario: "phone",
          action,
          signalId,
          targetId,
          approved,
          reasons: evaluation.decision.reasons,
          ruleKinds: evaluation.decision.ruleKinds,
          ...(vetoHelp ? { help: vetoHelp, blockedReason: vetoHelp } : {}),
          checked: evaluation.checked,
          source,
          dryRun: this.dryRun,
        },
        reasoning: approved
          ? `Approved · ${action} ${targetId} within policy`
          : `${evaluation.decision.reasons.join(" · ")} — ${vetoHelp}`,
        ...(vetoHelp ? { blockedReason: vetoHelp } : {}),
      });
      if (!approved) {
        this.vetoedTargets.add(targetId);
        const ruleKinds = evaluation.decision.ruleKinds;
        const help = vetoHelp ?? plainBlockExplanation(ruleKinds, evaluation.decision.reasons);
        this.log.warn("risk_veto", {
          scenario: "phone",
          action,
          targetId,
          reasons: evaluation.decision.reasons,
          ruleKinds,
        });
        // Global vetoes (kill switch, step budget, no armed phone) cannot be
        // fixed by trying another control: stop the run with a plain HOLD.
        const globalVeto = ruleKinds.some((kind) => kind === "KILL_SWITCH" || kind === "MAX_STEPS" || kind === "NO_BRIDGE");
        if (globalVeto) {
          this.emitPhoneHold(help, true, outcome.provider, outcome.model, ruleKinds[0]?.toLowerCase() ?? "risk_veto", help);
          this.phoneSettled = true;
          return;
        }
        if (!(await this.pacePhone(gen, signal))) return;
        return;
      }
      if (!(await this.pacePhone(gen, signal))) return;

      /* 6 — Executor: LOCK → dispatch → UNLOCK (or aborted). */
      const baseline = this.targetsRevision;
      const result = await this.executor.executePhone({
        signalId,
        action,
        targetId,
        box,
        label,
        ...(decision.text !== undefined ? { text: decision.text } : {}),
        ...(decision.direction !== undefined ? { direction: decision.direction } : {}),
        dryRun: this.dryRun,
        provider: llmMeta.provider,
        signal,
        isKilled: () => this.killSwitch,
      });
      if (gen !== this.generation) return;
      if (result === "executed") {
        if (source === "web" && this.dryRun) {
          this.phoneState = applyPhoneTarget(this.phoneState, targetId, decision.text);
        }
        if (
          tradeJob &&
          this.tradePendingAfter &&
          this.tradePendingAfter.targetId === decision.targetId &&
          this.tradePendingAfter.action === decision.action
        ) {
          this.applyTradeAfter(this.tradePendingAfter.after);
          this.tradePendingAfter = null;
        }
        this.pendingRefresh = baseline;
        this.pendingRefreshAction = action;
      }
    } catch (error) {
      const message = `Run stopped by an internal error: ${errText(error)}`;
      this.log.error("phone_cycle_error", { error: errText(error) });
      this.finishJobIteration(false, message);
      this.phoneSettled = true;
      this.emit({
        role: "analyst",
        status: "error",
        action: "ERROR",
        x: 0.5,
        y: 0.5,
        payload: { scenario: "phone", reason: "internal_error", message },
        reasoning: message,
      });
    } finally {
      this.phoneBusy = false;
      if (this.stepping) {
        // One STEP cycle only: drop back to paused and do not reschedule.
        this.stepping = false;
      } else if (gen === this.generation && this.phoneCanRun() && this.activePhoneSource() !== null) {
        this.schedulePhone(this.timings.cycleGapMs);
      }
    }
  }

  private applyTradeAfter(after: TradeAfter | undefined): void {
    if (!after || !this.tradeRun) return;
    if (after.stage) this.tradeRun.stage = after.stage;
    if (after.filled) this.tradeRun.filled[after.filled] = true;
    if (after.actionLabel) this.tradeRun.actions.push(after.actionLabel);
    if (after.triedTradeTab) this.tradeRun.triedTradeTab = true;
    if (after.closing) this.tradeRun.closing = true;
    if (after.symbolPicked) this.tradeRun.symbolPicked = true;
    if (after.symbolTyped !== undefined) this.tradeRun.symbolTyped = after.symbolTyped;
    if (after.symbolTried) this.tradeRun.symbolTried = true;
    if (after.orderSubmitted) this.tradeRun.orderSubmitted = true;
  }

  /** One server-built step for a Trade job. LLM is used only to pick a missing control. */
  private async decideTradePhone(
    job: Job,
    targets: TargetBox[],
    source: TargetSource,
    signal: AbortSignal,
    gen: number,
  ): Promise<PhoneAnalystOutcome> {
    if (!this.tradeRun) this.tradeRun = newTradeRunState();
    const symbolKey = (job.trade?.symbol ?? "XAUUSD").trim().toUpperCase();
    const quoteNow = readLiveQuote(targets, symbolKey);
    if (quoteNow) {
      const mid = (quoteNow.bid + quoteNow.ask) / 2;
      const hist = this.mt5PriceHistory.get(symbolKey) ?? [];
      if (hist[hist.length - 1] !== mid) {
        hist.push(mid);
        if (hist.length > 60) hist.shift();
        this.mt5PriceHistory.set(symbolKey, hist);
      }
    }

    const baseInput = {
      state: this.tradeRun,
      job,
      targets,
      source,
      ...(source === "web" ? { phoneState: this.phoneState } : {}),
      ...(source === "android" && this.androidDevice?.packageName ? { packageName: this.androidDevice.packageName } : {}),
      nowMs: this.now(),
      vetoedTargets: this.vetoedTargets,
    };
    let first = planTradeStep(baseInput);
    this.tradeRun = first.state;

    // Run real market analysis BEFORE opening a new order or submitting a ticket on Android
    // (or whenever a custom marketAnalyzer is injected). Never blindly alternate Buy/Sell!
    const shouldAnalyze =
      (source === "android" || Boolean(this.marketAnalyzer)) &&
      !this.tradeRun.analysisDone &&
      !this.tradeRun.closing &&
      this.tradeRun.stage !== "confirm" &&
      this.tradeRun.stage !== "result" &&
      ((first.plan.kind === "propose" && (first.plan.after?.stage === "ticket" || this.tradeRun.stage === "ticket")) ||
        (first.plan.kind === "done" && /live Bid\/Ask price is not readable/i.test(first.plan.reason)));

    if (shouldAnalyze) {
      const analyzer = this.marketAnalyzer ?? analyzeMarket;
      const analysis = await analyzer({
        symbol: job.trade?.symbol ?? "XAUUSD",
        direction: job.trade?.direction ?? "both",
        signal,
        recentPrices: this.mt5PriceHistory.get(symbolKey) ?? [],
      });
      if (!this.isCurrent(gen)) {
        return { type: "hold", reason: "Aborted during market analysis", blocked: false, provider: "heuristic" };
      }
      this.tradeRun.analysisDone = true;
      this.tradeRun.analysisReason = analysis.reason;
      // MT5 Android draws Bid/Ask on a canvas that accessibility cannot read.
      // Use the live price from the 1m candles we just analyzed for SL/TP.
      if (!this.tradeRun.liveQuote && typeof analysis.price === "number" && Number.isFinite(analysis.price) && analysis.price > 0) {
        const sym = (job.trade?.symbol ?? analysis.symbol ?? "XAUUSD").toUpperCase();
        const precision = analysis.price >= 100 ? 2 : /JPY/.test(sym) ? 3 : analysis.price < 10 ? 5 : 3;
        this.tradeRun.liveQuote = { bid: analysis.price, ask: analysis.price, precision };
        this.tradeRun.liveQuoteFromAnalysis = true;
      }
      this.log.info("trade_market_analysis", {
        symbol: analysis.symbol,
        verdict: analysis.verdict,
        source: analysis.source,
        price: analysis.price,
        rsi: analysis.rsi,
        reason: analysis.reason,
      });
      if (analysis.verdict === "HOLD") {
        return { type: "hold", reason: analysis.reason, blocked: false, provider: "heuristic" };
      }
      this.tradeRun.side = analysis.verdict === "BUY" ? "Buy" : "Sell";
      first = planTradeStep({ ...baseInput, state: this.tradeRun });
      this.tradeRun = first.state;
    }

    let plan = first.plan;

    // Missing controls are never guessed or tapped: stop and give the plain reason.
    if (plan.kind === "pick_control") {
      return { type: "hold", reason: plan.failMessage, blocked: true, provider: "heuristic" };
    }
    if (plan.kind === "done") {
      return plan.goalDone
        ? { type: "done", reason: plan.reason, provider: "heuristic" }
        : { type: "hold", reason: plan.reason, blocked: false, provider: "heuristic" };
    }
    this.tradePendingAfter = { targetId: plan.targetId, action: plan.action, after: plan.after };
    return {
      type: "propose",
      provider: "heuristic",
      decision: {
        action: plan.action,
        sizeUsd: 0,
        confidence: Math.max(0, Math.min(1, plan.confidence)),
        targetId: plan.targetId,
        ...(plan.text !== undefined ? { text: plan.text } : {}),
        reason: plan.reason,
      },
    };
  }

  private emitGoalDone(reason: string, provider?: string, model?: string | null): void {
    this.goalDone = true;
    const jobBefore = this.activeJob;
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
    if (jobBefore) this.finishJobIteration(true, reason);
  }

  private emitPhoneHold(
    reason: string,
    blocked: boolean,
    provider?: string,
    model?: string | null,
    fallbackReason?: string,
    help?: string,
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
        ...(help ? { help, blockedReason: help } : blocked ? { blockedReason: reason } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
      },
      ...(blocked ? { blockedReason: (help ?? reason).slice(0, 400) } : {}),
      reasoning: reason,
    });
    this.finishJobIteration(false, reason);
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
      blockedApps: this.settings.blockedApps,
      ...(scenario === "phone" && this.androidDevice?.packageName
        ? { packageName: this.androidDevice.packageName }
        : {}),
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
    if (this.jobTimer) {
      clearInterval(this.jobTimer);
      this.jobTimer = null;
    }
    this.clearActiveJob();
    this.bumpGeneration();
    this.stopTradeLoop();
  }
}
