import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Roles & colors                                                             */
/* -------------------------------------------------------------------------- */

export const AGENT_ROLES = ["scanner", "analyst", "risk", "executor"] as const;
export const AgentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const ROLE_COLORS = {
  scanner: "#0EA5E9",
  analyst: "#F59E0B",
  risk: "#F43F5E",
  executor: "#10B981",
} as const satisfies Record<AgentRole, string>;

export const ROLE_LABELS: Record<AgentRole, string> = {
  scanner: "Scanner",
  analyst: "Analyst",
  risk: "Risk",
  executor: "Executor",
};

export const ROLE_AGENT_IDS: Record<AgentRole, string> = {
  scanner: "scanner-1",
  analyst: "analyst-1",
  risk: "risk-1",
  executor: "executor-1",
};

export const RoleColorSchema = z.enum(["#0EA5E9", "#F59E0B", "#F43F5E", "#10B981"]);

/* -------------------------------------------------------------------------- */
/* Core geometry                                                              */
/* -------------------------------------------------------------------------- */

/** A coordinate normalized to [0, 1] relative to the active viewport. */
export const NormalizedSchema = z.number().finite().min(0).max(1);

export const BoxSchema = z.object({
  x: NormalizedSchema,
  y: NormalizedSchema,
  w: z.number().finite().min(0).max(1),
  h: z.number().finite().min(0).max(1),
});
export type Box = z.infer<typeof BoxSchema>;

export const TARGET_KINDS = [
  "app",
  "row",
  "toggle",
  "button",
  "nav",
  "input",
  "display",
  "danger",
  "other",
] as const;
export const TargetKindSchema = z.enum(TARGET_KINDS);
export type TargetKind = z.infer<typeof TargetKindSchema>;

export const TARGET_SOURCES = ["web", "android"] as const;
export const TargetSourceSchema = z.enum(TARGET_SOURCES);
export type TargetSource = z.infer<typeof TargetSourceSchema>;

/** Set-of-Mark target box registered by a web workspace or the Android bridge. */
export const TargetBoxSchema = BoxSchema.extend({
  targetId: z.string().min(1).max(160),
  label: z.string().max(160).optional(),
  text: z.string().max(400).optional(),
  kind: TargetKindSchema.optional(),
  checked: z.boolean().optional(),
  clickable: z.boolean().optional(),
  screen: z.string().max(80).optional(),
  source: TargetSourceSchema.optional(),
});
export type TargetBox = z.infer<typeof TargetBoxSchema>;

export const TargetBoxesSchema = z.array(TargetBoxSchema).max(80);

/** Center of a normalized box, clamped to [0, 1]. */
export function boxCenter(box: Pick<Box, "x" | "y" | "w" | "h">): { x: number; y: number } {
  return {
    x: clamp01(box.x + box.w / 2),
    y: clamp01(box.y + box.h / 2),
  };
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/* -------------------------------------------------------------------------- */
/* Lock state                                                                 */
/* -------------------------------------------------------------------------- */

export const LockStateSchema = z.object({
  holder: AgentRoleSchema.nullable(),
  acquiredAt: z.string().datetime().nullable(),
  ttlMs: z.number().int().positive().nullable(),
  signalId: z.string().nullable().optional(),
});
export type LockState = z.infer<typeof LockStateSchema>;

export const EMPTY_LOCK_STATE: LockState = {
  holder: null,
  acquiredAt: null,
  ttlMs: null,
  signalId: null,
};

/* -------------------------------------------------------------------------- */
/* Risk rules                                                                 */
/* -------------------------------------------------------------------------- */

export const RISK_RULE_KINDS = [
  "MAX_ORDER_USD",
  "MIN_COOLDOWN_MS",
  "MAX_OPEN_POSITIONS",
  "MAX_DAILY_LOSS_USD",
  "KILL_SWITCH",
  "FORBIDDEN_TARGET",
  "UNKNOWN_TARGET",
  "MAX_STEPS",
  "NO_BRIDGE",
  "LIVE_TRADING_DISABLED",
  "NO_MARKET_DATA",
] as const;
export const RiskRuleKindSchema = z.enum(RISK_RULE_KINDS);
export type RiskRuleKind = z.infer<typeof RiskRuleKindSchema>;

export const RiskRuleSchema = z.object({
  id: z.string().min(1),
  kind: RiskRuleKindSchema,
  value: z.number().finite().optional(),
  enabled: z.boolean().default(true),
  description: z.string().max(240).optional(),
});
export type RiskRule = z.infer<typeof RiskRuleSchema>;

/* -------------------------------------------------------------------------- */
/* Agent events                                                               */
/* -------------------------------------------------------------------------- */

export const AGENT_STATUSES = [
  "idle",
  "reading",
  "thinking",
  "checking",
  "acting",
  "success",
  "warning",
  "error",
  "blocked",
] as const;
export const AgentStatusSchema = z.enum(AGENT_STATUSES);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

/**
 * Actions that make the overlay draw a tap ripple. EXECUTE is the committed
 * action (paper fill or DRY_RUN simulated tap, or a live Android gesture request).
 */
export const RIPPLE_ACTIONS = ["CLICK", "TAP", "EXECUTE"] as const;

export const AGENT_ACTIONS = [
  "IDLE",
  "SCAN",
  "READ",
  "PROPOSE",
  "STREAM",
  "CHECK",
  "APPROVE",
  "VETO",
  "HOLD",
  "LOCK",
  "UNLOCK",
  "CLICK",
  "TAP",
  "EXECUTE",
  "ACK",
  "FAIL",
  "ERROR",
  "GOAL_DONE",
] as const;
export const AgentActionSchema = z.enum(AGENT_ACTIONS);
export type AgentAction = z.infer<typeof AgentActionSchema>;

/**
 * General phone-control proposal actions. TAP and TEXT_INPUT act on a
 * registered target node; BACK / SCROLL are viewport-level actions; OPEN_APP
 * launches a package or app target; WAIT / DONE end the current step.
 */
export const PHONE_ACTIONS = ["TAP", "SCROLL", "TEXT_INPUT", "BACK", "OPEN_APP", "WAIT", "DONE"] as const;
export const PhoneActionSchema = z.enum(PHONE_ACTIONS);
export type PhoneAction = z.infer<typeof PhoneActionSchema>;

/** Actions the server may dispatch to an Android bridge (non-trading phone control). */
export const BRIDGE_ACTIONS = ["TAP", "SCROLL", "TEXT_INPUT", "BACK", "OPEN_APP"] as const;
export const BridgeActionSchema = z.enum(BRIDGE_ACTIONS);
export type BridgeAction = z.infer<typeof BridgeActionSchema>;

/**
 * Exact event contract shared by the server, web UI and Android bridge.
 * `x`, `y` and `box` are normalized to [0, 1] relative to the active viewport.
 */
export const AgentEventSchema = z
  .object({
    id: z.string().min(1),
    runId: z.string().min(1),
    ts: z.string().datetime(),
    seq: z.number().int().nonnegative(),
    agentId: z.string().min(1),
    role: AgentRoleSchema,
    color: RoleColorSchema,
    status: AgentStatusSchema,
    action: AgentActionSchema,
    targetId: z.string().min(1).optional(),
    x: NormalizedSchema,
    y: NormalizedSchema,
    box: BoxSchema.optional(),
    payload: z.record(z.unknown()),
    reasoning: z.string().optional(),
    blockedReason: z.string().max(400).optional(),
    lockHolder: AgentRoleSchema.nullable(),
  })
  .superRefine((event, ctx) => {
    if (event.color !== ROLE_COLORS[event.role]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["color"],
        message: `color must be ${ROLE_COLORS[event.role]} for role ${event.role}`,
      });
    }
  });
export type AgentEvent = z.infer<typeof AgentEventSchema>;

/** What the dev emitter (or an agent worker) supplies; the server owns the rest. */
export const AgentEventDraftSchema = z.object({
  agentId: z.string().min(1).optional(),
  role: AgentRoleSchema,
  status: AgentStatusSchema,
  action: AgentActionSchema,
  targetId: z.string().min(1).optional(),
  x: NormalizedSchema,
  y: NormalizedSchema,
  box: BoxSchema.optional(),
  payload: z.record(z.unknown()).optional(),
  reasoning: z.string().optional(),
  blockedReason: z.string().max(400).optional(),
});
export type AgentEventDraft = z.infer<typeof AgentEventDraftSchema>;

/** Event before the server stamps id/runId/ts/seq/color/lockHolder. */
export type AgentEventInput = Omit<
  AgentEvent,
  "id" | "runId" | "ts" | "seq" | "color" | "agentId" | "lockHolder"
> & {
  agentId?: string;
  payload?: Record<string, unknown>;
};

/* -------------------------------------------------------------------------- */
/* Settings, Routines & Custom Agents                                         */
/* -------------------------------------------------------------------------- */

export const LlmRoleConfigSchema = z.object({
  apiKey: z.string().max(300).nullable().optional(),
  /** Read-only flag in API responses: true when a key is saved (the key itself is masked). */
  hasApiKey: z.boolean().optional(),
  baseUrl: z.string().max(300).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
});
export type LlmRoleConfig = z.infer<typeof LlmRoleConfigSchema>;

export const AppSettingsSchema = z.object({
  llm: z.object({
    provider: z.enum(["nebius", "openai", "openrouter", "groq", "ollama", "custom"]).default("nebius"),
    apiKey: z.string().max(300).nullable().optional(),
    /** Read-only flag in API responses: true when a key is saved (the key itself is masked). */
    hasApiKey: z.boolean().optional(),
    baseUrl: z.string().max(300).nullable().optional(),
    model: z.string().max(200).nullable().optional(),
    roleModels: z.record(LlmRoleConfigSchema).optional(),
  }),
  blockedApps: z.array(z.string().max(100)).max(100).default([
    "com.android.vending",
    "com.bank.app",
    "Wallet",
    "CryptoWallet",
    "com.facebook.katana",
  ]),
  fastMode: z.boolean().default(true),
  stepBudget: z.number().int().min(4).max(100).optional(),
  repeatLimit: z.number().int().min(2).max(10).optional(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export const RoutineSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(200).optional(),
    goal: z.string().trim().min(1).max(280),
    icon: z.string().optional(),
    app: z.string().optional(),
    /** Agent that runs this routine (custom agent id or role name). */
    agentId: z.string().max(80).optional(),
    /** Trigger: "manual" | "on_start" | "interval" | "daily". */
    trigger: z.string().max(40).optional(),
    /** For trigger "interval": run every N minutes (1..1440). */
    intervalMinutes: z.number().int().min(1).max(1440).optional(),
    /** For trigger "daily": local server time HH:MM (24h). */
    dailyAt: z.string().regex(DAILY_TIME_PATTERN, "dailyAt must be HH:MM").optional(),
    /** ISO timestamp of the last scheduled/triggered run (server-managed). */
    lastRunAt: z.string().optional(),
  })
  .superRefine((routine, ctx) => {
    if (routine.trigger === "interval" && routine.intervalMinutes === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["intervalMinutes"], message: "intervalMinutes is required for interval trigger" });
    }
    if (routine.trigger === "daily" && !routine.dailyAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dailyAt"], message: "dailyAt is required for daily trigger" });
    }
  });
export type Routine = z.infer<typeof RoutineSchema>;

/** Routine plus the server-computed next run time (ISO string, or null when not scheduled). */
export const RoutineViewSchema = RoutineSchema.and(
  z.object({ nextRunAt: z.string().nullable().optional() }),
);
export type RoutineView = z.infer<typeof RoutineViewSchema>;

/* -------------------------------------------------------------------------- */
/* Persistent Jobs (loop a goal until a stop condition ends it)               */
/* -------------------------------------------------------------------------- */

export const JOB_STOP_TYPES = ["never", "duration", "until", "when_done"] as const;
export const JobStopTypeSchema = z.enum(JOB_STOP_TYPES);
export type JobStopType = z.infer<typeof JobStopTypeSchema>;

export const JOB_STATUSES = ["running", "paused", "stopped", "finished"] as const;
export const JobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JOB_MIN_DELAY_SECONDS = 5;
export const JOB_MAX_DELAY_SECONDS = 86_400;
export const JOB_GOAL_MAX_LENGTH = 2000;

export const JOB_TYPES = ["goal", "trade"] as const;
export const JobTypeSchema = z.enum(JOB_TYPES);
export type JobType = z.infer<typeof JobTypeSchema>;

export const TRADE_DIRECTIONS = ["buy", "sell", "both"] as const;
export const TradeDirectionSchema = z.enum(TRADE_DIRECTIONS);
export type TradeDirection = z.infer<typeof TradeDirectionSchema>;

export const TRADE_JOB_DEFAULTS = {
  app: "MetaTrader 5",
  symbol: "XAUUSD",
  direction: "both",
  lotSize: 0.01,
  stopLoss: 2.0,
  takeProfit: 3.0,
  maxOpenTrades: 1,
  cooldownSeconds: 0,
  onlyOpenWhenNone: true,
} as const satisfies TradeConfigInput;

export const TradeConfigSchema = z.object({
  app: z.string().trim().min(1, "App name is required").max(80).default("MetaTrader 5"),
  symbol: z.string().trim().min(1, "Symbol is required").max(30).default("XAUUSD"),
  direction: TradeDirectionSchema.default("both"),
  lotSize: z.number({ invalid_type_error: "Lot size must be a number" }).finite().min(0.01, "Lot size must be at least 0.01").max(100, "Lot size must be 100 or less").default(0.01),
  stopLoss: z.number({ invalid_type_error: "Stop loss must be a number" }).finite().min(0, "Stop loss cannot be negative").max(100000, "Stop loss is too large").default(2.0),
  takeProfit: z.number({ invalid_type_error: "Take profit must be a number" }).finite().min(0, "Take profit cannot be negative").max(100000, "Take profit is too large").default(3.0),
  maxOpenTrades: z.number({ invalid_type_error: "Max open trades must be a number" }).int("Max open trades must be a whole number").min(1, "Max open trades must be at least 1").max(100, "Max open trades must be 100 or less").default(1),
  cooldownSeconds: z.number({ invalid_type_error: "Cooldown must be a number" }).int("Cooldown must be a whole number").min(0, "Cooldown cannot be negative").max(86_400, "Cooldown must be 86400 seconds or less").default(0),
  onlyOpenWhenNone: z.boolean().default(true),
  /** Optional daily cap: pause the job after this many opened trades in one day. */
  maxTradesPerDay: z.number({ invalid_type_error: "Max trades per day must be a number" }).int("Max trades per day must be a whole number").min(1, "Max trades per day must be at least 1").max(1000, "Max trades per day must be 1000 or less").optional(),
  /** Optional daily cap: pause the job after this much realised loss in one day. */
  maxDailyLoss: z.number({ invalid_type_error: "Max daily loss must be a number" }).finite().min(0, "Max daily loss cannot be negative").max(1_000_000, "Max daily loss is too large").optional(),
  /** When true, close open positions for the symbol before opening a new one. */
  closeOpenPositions: z.boolean().optional(),
});
export type TradeConfigInput = z.input<typeof TradeConfigSchema>;
export type TradeConfig = z.output<typeof TradeConfigSchema>;

export const JOB_MESSAGE_SENDERS = ["user", "agent"] as const;
export const JobMessageSchema = z.object({
  id: z.string().min(1).max(80),
  ts: z.string().min(1).max(40),
  sender: z.enum(JOB_MESSAGE_SENDERS),
  role: AgentRoleSchema.optional(),
  /** Run number for agent messages (the run that produced this result). */
  run: z.number().int().nonnegative().optional(),
  text: z.string().min(1).max(1000),
});
export type JobMessage = z.infer<typeof JobMessageSchema>;

export const TradeJournalEntrySchema = z.object({
  ts: z.string().min(1).max(40),
  run: z.number().int().nonnegative(),
  /** Open Buy / Open Sell / Close / Check / Skip / Blocked. */
  action: z.string().min(1).max(60),
  lot: z.number().finite().min(0).optional(),
  entry: z.number().finite().optional(),
  sl: z.number().finite().min(0).optional(),
  tp: z.number().finite().min(0).optional(),
  result: z.string().max(500),
  ok: z.boolean().optional(),
});
export type TradeJournalEntry = z.infer<typeof TradeJournalEntrySchema>;

export const JobSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    name: z.string().trim().min(1, "Job name is required").max(80, "Job name must be 80 characters or fewer"),
    goal: z.string().trim().max(JOB_GOAL_MAX_LENGTH, `Goal must be ${JOB_GOAL_MAX_LENGTH} characters or fewer`).default(""),
    /** "goal" = free-text goal (default); "trade" = structured MetaTrader trade plan. */
    jobType: JobTypeSchema.optional(),
    /** Structured settings for Trade jobs. */
    trade: TradeConfigSchema.optional(),
    /** Agent that runs this job (custom agent id or role name, same as routines). */
    agentId: z.string().max(80).optional(),
    /** Seconds to wait between runs (minimum 5). */
    delaySeconds: z.number({ invalid_type_error: "Wait must be a number" }).int("Wait must be a whole number of seconds").min(JOB_MIN_DELAY_SECONDS, "Wait must be at least 5 seconds").max(JOB_MAX_DELAY_SECONDS, "Wait must be 86400 seconds or less"),
    stopType: JobStopTypeSchema,
    /** For stopType "duration": how long a started job runs before it finishes. */
    durationSeconds: z.number().int().min(1, "Duration must be at least 1").max(2_592_000, "Duration must be 30 days or less").optional(),
    /** For stopType "until": the chosen local date/time as an ISO string. */
    stopAt: z.string().optional(),
    /** Server-managed absolute stop deadline (ISO) for duration/until. */
    endsAt: z.string().optional(),
    /** Server-managed state. */
    status: JobStatusSchema.optional(),
    runs: z.number().int().nonnegative().optional(),
    lastRunAt: z.string().optional(),
    lastResult: z.string().max(500).optional(),
    nextRunAt: z.string().nullable().optional(),
    createdAt: z.string().optional(),
    /** Last time this job opened a trade (for the cooldown). */
    lastTradeAt: z.string().optional(),
    /** Per-job conversation thread: operator messages and run results. */
    thread: z.array(JobMessageSchema).max(300).optional(),
    /** Trade job journal: one structured entry per run (time, action, lot, entry, SL/TP, result). */
    journal: z.array(TradeJournalEntrySchema).max(300).optional(),
    /** Server-managed daily cap counters for Trade jobs (local date YYYY-MM-DD). */
    tradeDay: z.string().max(10).optional(),
    tradesToday: z.number().int().nonnegative().optional(),
    dailyLossToday: z.number().finite().nonnegative().optional(),
  })
  .superRefine((job, ctx) => {
    const isTrade = job.jobType === "trade";
    if (!isTrade && job.goal.trim().length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["goal"], message: "Goal is required for Goal jobs" });
    }
    if (isTrade && !job.trade) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trade"], message: "Trade settings are required for Trade jobs" });
    }
    if (job.stopType === "duration" && job.durationSeconds === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["durationSeconds"], message: "durationSeconds is required for the duration stop type" });
    }
    if (job.stopType === "until" && !job.stopAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stopAt"], message: "stopAt is required for the until stop type" });
    }
  });
export type Job = z.infer<typeof JobSchema>;

/* -------------------------------------------------------------------------- */
/* Chat sessions (server-persisted per agent + session)                       */
/* -------------------------------------------------------------------------- */

export const ChatMessageSchema = z.object({
  id: z.string().min(1).max(80),
  sender: z.enum(["user", "agent"]),
  role: AgentRoleSchema.optional(),
  text: z.string().max(2000),
  action: z.string().max(40).optional(),
  targetId: z.string().max(160).optional(),
  inputText: z.string().max(1000).optional(),
  reasons: z.array(z.string().max(400)).max(20).optional(),
  /** Plain-English sentence that explains a blocked step. */
  help: z.string().max(600).optional(),
  ts: z.string().min(1).max(40),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatSessionSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().max(120).default("New chat"),
  createdAt: z.string().max(40),
  /** Agent this session is assigned to: "all" or a role name. */
  agentId: z.string().max(40).optional(),
  lastSeq: z.number().int().nonnegative().default(0),
  messages: z.array(ChatMessageSchema).max(200).default([]),
});
export type ChatSession = z.infer<typeof ChatSessionSchema>;

export const CustomAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  role: z.string().min(1).max(40),
  description: z.string().max(200),
  color: z.string().default("#00E5FF"),
  model: z.string().nullable().optional(),
  baseUrl: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  /** Read-only flag in API responses: true when a key is saved (the key itself is masked). */
  hasApiKey: z.boolean().optional(),
});
export type CustomAgent = z.infer<typeof CustomAgentSchema>;

/* -------------------------------------------------------------------------- */
/* Control commands & client messages                                         */
/* -------------------------------------------------------------------------- */

export const SCENARIOS = ["phone", "trading"] as const;
export const ScenarioSchema = z.enum(SCENARIOS);
export type Scenario = z.infer<typeof ScenarioSchema>;

export const CONTROL_COMMAND_TYPES = [
  "START",
  "PAUSE",
  "STOP",
  "STEP",
  "KILL",
  "RESET_KILL",
  "SET_DRY_RUN",
  "SET_GOAL",
  "SET_SCENARIO",
] as const;

export const UpdateSettingsMessageSchema = z.object({
  type: z.literal("UPDATE_SETTINGS"),
  settings: AppSettingsSchema.partial(),
});
export type UpdateSettingsMessage = z.infer<typeof UpdateSettingsMessageSchema>;

export const CreateAgentMessageSchema = z.object({
  type: z.literal("CREATE_AGENT"),
  agent: CustomAgentSchema,
});
export type CreateAgentMessage = z.infer<typeof CreateAgentMessageSchema>;

export const DeleteAgentMessageSchema = z.object({
  type: z.literal("DELETE_AGENT"),
  agentId: z.string().min(1),
});
export type DeleteAgentMessage = z.infer<typeof DeleteAgentMessageSchema>;

export const BridgePongMessageSchema = z.object({
  type: z.literal("BRIDGE_PONG"),
  ts: z.number().finite().optional(),
});
export type BridgePongMessage = z.infer<typeof BridgePongMessageSchema>;

export const SaveRoutineMessageSchema = z.object({
  type: z.literal("SAVE_ROUTINE"),
  routine: RoutineSchema,
});
export type SaveRoutineMessage = z.infer<typeof SaveRoutineMessageSchema>;

export const DeleteRoutineMessageSchema = z.object({
  type: z.literal("DELETE_ROUTINE"),
  routineId: z.string().min(1),
});
export type DeleteRoutineMessage = z.infer<typeof DeleteRoutineMessageSchema>;

export const ControlCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("START") }),
  z.object({ type: z.literal("PAUSE") }),
  z.object({ type: z.literal("STOP") }),
  z.object({ type: z.literal("STEP") }),
  z.object({ type: z.literal("KILL") }),
  z.object({ type: z.literal("RESET_KILL") }),
  z.object({ type: z.literal("RESET_RUN") }),
  z.object({ type: z.literal("SET_DRY_RUN"), value: z.boolean() }),
  z.object({ type: z.literal("SET_GOAL"), value: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal("SET_SCENARIO"), value: ScenarioSchema }),
]);
export type ControlCommand = z.infer<typeof ControlCommandSchema>;

export const RegisterTargetsMessageSchema = z.object({
  type: z.literal("REGISTER_TARGETS"),
  targets: TargetBoxesSchema,
  source: TargetSourceSchema.optional(),
  screen: z.string().max(80).optional(),
});
export type RegisterTargetsMessage = z.infer<typeof RegisterTargetsMessageSchema>;

export const ManualTradeMessageSchema = z.object({
  type: z.literal("MANUAL_TRADE"),
  side: z.enum(["BUY", "SELL"]),
  sizeUsd: z.number().finite().positive().max(1_000_000),
});
export type ManualTradeMessage = z.infer<typeof ManualTradeMessageSchema>;

export const AndroidDeviceSchema = z.object({
  model: z.string().max(120),
  androidVersion: z.string().max(40),
  screenWidth: z.number().int().positive(),
  screenHeight: z.number().int().positive(),
  packageName: z.string().max(160).optional(),
  /** Local device switch: when true the bridge draws ripples only and never dispatches gestures. */
  dryRun: z.boolean().optional(),
  /** Raw Device DRY_RUN switch value (separate from localStop). */
  deviceDryRun: z.boolean().optional(),
  /** Raw local stop switch value. */
  localStop: z.boolean().optional(),
  /** True when the accessibility overlay view is attached on the phone. */
  overlayReady: z.boolean().optional(),
});
export type AndroidDevice = z.infer<typeof AndroidDeviceSchema>;

/**
 * Server → Android bridge: request one UI action at a normalized screen
 * position. TAP clicks (x, y); SCROLL swipes vertically through (x, y);
 * TEXT_INPUT focuses the node at (x, y) and enters `text`; BACK and OPEN_APP
 * are dispatched through the accessibility service. The cursor ripple is
 * always drawn at (x, y).
 */
export const BridgeExecuteMessageSchema = z.object({
  type: z.literal("BRIDGE_EXECUTE"),
  signalId: z.string().min(1),
  eventId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  /** Always "executor"; the device re-checks this before dispatching. */
  role: z.literal("executor"),
  action: BridgeActionSchema,
  targetId: z.string().min(1),
  x: NormalizedSchema,
  y: NormalizedSchema,
  text: z.string().max(400).optional(),
  /** Optional swipe direction for SCROLL (default up). */
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  dryRun: z.literal(false),
  killSwitch: z.literal(false),
});
export type BridgeExecuteMessage = z.infer<typeof BridgeExecuteMessageSchema>;

/** Server → Android bridge: current safety switches, pushed on connect and change. */
export const BridgeStateMessageSchema = z.object({
  type: z.literal("BRIDGE_STATE"),
  killSwitch: z.boolean(),
  dryRun: z.boolean(),
  scenario: ScenarioSchema,
  goal: z.string(),
  paused: z.boolean(),
  blockedApps: z.array(z.string()).optional(),
  fastMode: z.boolean().optional(),
});
export type BridgeStateMessage = z.infer<typeof BridgeStateMessageSchema>;

/** Server → web clients: live Android bridge connection state (no REST poll needed). */
export const BridgeStatusMessageSchema = z.object({
  type: z.literal("BRIDGE_STATUS"),
  androidBridgeConnected: z.boolean(),
  androidDevice: AndroidDeviceSchema.nullable().optional(),
  /** True when the connected phone has its own Device DRY_RUN switch on. */
  deviceDryRun: z.boolean().optional(),
  targets: z.object({ web: z.number().int().nonnegative(), android: z.number().int().nonnegative() }).optional(),
});
export type BridgeStatusMessage = z.infer<typeof BridgeStatusMessageSchema>;

export const BridgeHelloMessageSchema = z.object({
  type: z.literal("BRIDGE_HELLO"),
  device: AndroidDeviceSchema,
});
export type BridgeHelloMessage = z.infer<typeof BridgeHelloMessageSchema>;

export const BridgeAckMessageSchema = z.object({
  type: z.literal("BRIDGE_ACK"),
  signalId: z.string().min(1),
  eventId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  status: z.enum(["OK", "FAIL"]),
  reason: z.string().max(300).optional(),
});
export type BridgeAckMessage = z.infer<typeof BridgeAckMessageSchema>;

/** Dev-only transport used by `devEmitter.ts` on the `/dev-emit` socket. */
export const DevEmitMessageSchema = z.object({
  type: z.literal("DEV_EMIT"),
  event: AgentEventDraftSchema,
});
export type DevEmitMessage = z.infer<typeof DevEmitMessageSchema>;

export const ClientMessageSchema = z.union([
  ControlCommandSchema,
  RegisterTargetsMessageSchema,
  ManualTradeMessageSchema,
  BridgeHelloMessageSchema,
  BridgePongMessageSchema,
  BridgeAckMessageSchema,
  DevEmitMessageSchema,
  UpdateSettingsMessageSchema,
  CreateAgentMessageSchema,
  DeleteAgentMessageSchema,
  SaveRoutineMessageSchema,
  DeleteRoutineMessageSchema,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/* -------------------------------------------------------------------------- */
/* Analyst & risk payload schemas                                             */
/* -------------------------------------------------------------------------- */

export const ANALYST_ACTIONS = [
  "BUY",
  "SELL",
  "HOLD",
  "TAP",
  "WAIT",
  "SCROLL",
  "TEXT_INPUT",
  "BACK",
  "OPEN_APP",
  "DONE",
] as const;
export const AnalystActionSchema = z.enum(ANALYST_ACTIONS);
export type AnalystAction = z.infer<typeof AnalystActionSchema>;

/**
 * Strict structured output requested from the LLM. `reason` is capped at 12 words.
 * Scenario-specific constraints (trading targets/actions, phone target existence)
 * are enforced by the analyst worker and again by risk.
 */
export const AnalystDecisionSchema = z
  .object({
    action: AnalystActionSchema,
    sizeUsd: z.number().finite().min(0).max(1_000_000),
    confidence: z.number().finite().min(0).max(1),
    targetId: z.string().trim().min(1).max(160),
    /** Required for TEXT_INPUT only. */
    text: z.string().trim().max(400).optional(),
    /** Optional swipe direction for SCROLL (default up). */
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => value.split(/\s+/).length <= 12, {
        message: "reason must be 12 words or fewer",
      }),
  })
  .strict();
export type AnalystDecision = z.infer<typeof AnalystDecisionSchema>;

export const RiskDecisionSchema = z.object({
  approved: z.boolean(),
  reasons: z.array(z.string()),
  signalId: z.string().min(1),
  ruleKinds: z.array(RiskRuleKindSchema),
});
export type RiskDecision = z.infer<typeof RiskDecisionSchema>;

export const PaperFillSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  signalId: z.string().min(1),
  eventId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  ts: z.string().datetime(),
  side: z.enum(["BUY", "SELL"]),
  price: z.number().finite().positive(),
  sizeUsd: z.number().finite().positive(),
  source: z.enum(["analyst", "human"]),
});
export type PaperFill = z.infer<typeof PaperFillSchema>;

export const TradingTargetIds = [
  "price_ticker",
  "mini_chart",
  "order_size_input",
  "risk_badge",
  "btn_buy",
  "btn_sell",
  "positions_panel",
] as const;

/* -------------------------------------------------------------------------- */
/* REST payloads                                                              */
/* -------------------------------------------------------------------------- */

export const DriverModeSchema = z.enum(["heuristic", "llm"]);
export type DriverMode = z.infer<typeof DriverModeSchema>;

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  service: z.literal("swarmview-server"),
  version: z.string(),
  /** When this server process started (ISO). Missing on old/stale server builds. */
  startedAt: z.string().optional(),
  /** Server uptime in milliseconds. */
  uptimeMs: z.number().int().nonnegative().optional(),
  /** Server uptime in whole seconds. */
  uptimeSec: z.number().int().nonnegative().optional(),
  /** Process id of this server (helps find a stale process). */
  pid: z.number().int().positive().optional(),
  /** Port this server is listening on. */
  port: z.number().int().positive().optional(),
  /** Bind host of this server. */
  host: z.string().optional(),
  DRY_RUN: z.boolean(),
  dryRun: z.boolean(),
  killSwitch: z.boolean(),
  paused: z.boolean(),
  lockHolder: AgentRoleSchema.nullable(),
  scenario: ScenarioSchema,
  goal: z.string(),
  goalDone: z.boolean(),
  runId: z.string(),
  seq: z.number().int().nonnegative(),
  clients: z.number().int().nonnegative(),
  androidBridgeConnected: z.boolean(),
  /** Live Device DRY_RUN state reported by the connected Android phone (null when offline). */
  deviceDryRun: z.boolean().nullable().optional(),
  androidDevice: AndroidDeviceSchema.nullable().optional(),
  /** Feature flags advertised by this server build so the UI can detect stale servers. */
  capabilities: z.object({
    jobs: z.boolean(),
    deviceDryRun: z.boolean(),
    repeatGuard: z.boolean(),
    launcherMapping: z.boolean(),
  }).optional(),
  steps: z.object({ current: z.number().int().nonnegative(), budget: z.number().int().positive() }).optional(),
  targets: z.object({ web: z.number().int().nonnegative(), android: z.number().int().nonnegative() }),
  llm: z.object({ configured: z.boolean(), driver: DriverModeSchema, model: z.string().nullable() }),
  feed: z.object({ symbol: z.string(), simulated: z.boolean() }),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const RunSummarySchema = z.object({
  runId: z.string(),
  startedAt: z.string(),
  updatedAt: z.string(),
  symbol: z.string(),
  scenario: z.string(),
  goal: z.string(),
  eventCount: z.number().int().nonnegative(),
  paperFills: z.number().int().nonnegative(),
  vetoes: z.number().int().nonnegative(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const WAITLIST_USE_CASES = ["Trading Bots", "Phone Automation", "General AI Agents"] as const;
export const WaitlistUseCaseSchema = z.enum(WAITLIST_USE_CASES);
export type WaitlistUseCase = z.infer<typeof WaitlistUseCaseSchema>;

export const WaitlistRequestSchema = z.object({
  email: z.string().trim().email().max(200),
  useCase: WaitlistUseCaseSchema,
});
export type WaitlistRequest = z.infer<typeof WaitlistRequestSchema>;

export const WS_PATH = "/stream";
export const DEV_EMIT_PATH = "/dev-emit";
export const DEFAULT_SERVER_PORT = 8787;
export const DISCOVERY_PORT = 47899;
export const DISCOVERY_MESSAGE = "SWARMVIEW_DISCOVER";

/** Network details for phone setup: LAN addresses and WebSocket URLs of this server. */
export const NetworkResponseSchema = z.object({
  ok: z.literal(true),
  port: z.number().int().positive(),
  discoveryPort: z.number().int().positive(),
  addresses: z.array(z.string()),
  wsUrls: z.array(z.string()),
  /** Base address to show or copy, e.g. ws://192.168.1.10:8787; null when no LAN address exists. */
  primary: z.string().nullable(),
});
export type NetworkResponse = z.infer<typeof NetworkResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Small helpers shared by server and web                                     */
/* -------------------------------------------------------------------------- */

export function eventLabel(event: Pick<AgentEvent, "action" | "targetId" | "role">): string {
  if (event.targetId) return `${event.action} → ${event.targetId}`;
  return `${event.action} · ${event.role}`;
}

/** One-line summary used in cursor pills and event rails. */
export function summarizeEvent(event: AgentEvent): string {
  const payload = event.payload ?? {};
  if (event.action === "STREAM") return "Analyst is typing…";
  if (typeof event.reasoning === "string" && event.reasoning.trim()) return event.reasoning;
  if (typeof payload.reason === "string" && payload.reason.trim()) return payload.reason;
  if (typeof payload.summary === "string" && payload.summary.trim()) return payload.summary;
  if (Array.isArray(payload.reasons) && payload.reasons.length > 0) {
    return payload.reasons.map(String).join("; ");
  }
  if (typeof payload.message === "string" && payload.message.trim()) return payload.message;
  return eventLabel(event);
}

/**
 * Plain-English sentence for a blocked step (risk veto or blocked hold).
 * Used by the server and the web UI so every blocked step explains itself.
 */
export function plainBlockExplanation(
  ruleKinds: ReadonlyArray<string> | undefined,
  reasons: ReadonlyArray<string> | undefined,
): string {
  const kinds = new Set(ruleKinds ?? []);
  const joined = (reasons ?? []).join(" ");
  if (kinds.has("KILL_SWITCH")) return "The kill switch is ON. Press RESET KILL, then press Play to run again.";
  if (kinds.has("NO_BRIDGE")) {
    if (/dry[- ]?run/i.test(joined)) {
      return "Your phone's own Device DRY_RUN switch is ON. Open the SwarmView app on the phone, turn off Device DRY_RUN under Local Safety Switches, then press Play again.";
    }
    return "No phone is connected. Open the SwarmView app on the phone and tap Connect, then press Play again.";
  }
  if (kinds.has("MAX_STEPS")) return "This run used all its steps. Start the goal again to reset the step budget.";
  if (kinds.has("FORBIDDEN_TARGET")) return "This tap is blocked by safety policy. SwarmView never taps destructive or payment controls.";
  if (kinds.has("UNKNOWN_TARGET")) return "That control is not on the current screen. The screen changed or the control is missing.";
  if (joined.trim()) return joined.trim();
  return "This step was blocked by the safety check.";
}

/** Human-readable absolute URL for a websocket path on the current host. */
export function buildWsUrl(location: { protocol: string; host: string }, path = WS_PATH): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${path}`;
}
