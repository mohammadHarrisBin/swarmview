import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Roles & colors                                                             */
/* -------------------------------------------------------------------------- */

export const AGENT_ROLES = ["scanner", "analyst", "risk", "executor"] as const;
export const AgentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const ROLE_COLORS = {
  scanner: "#00E5FF",
  analyst: "#FFD600",
  risk: "#FF3B5C",
  executor: "#00E676",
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

export const RoleColorSchema = z.enum(["#00E5FF", "#FFD600", "#FF3B5C", "#00E676"]);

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
/* Control commands & client messages                                         */
/* -------------------------------------------------------------------------- */

export const SCENARIOS = ["phone", "trading"] as const;
export const ScenarioSchema = z.enum(SCENARIOS);
export type Scenario = z.infer<typeof ScenarioSchema>;

export const CONTROL_COMMAND_TYPES = [
  "START",
  "PAUSE",
  "KILL",
  "RESET_KILL",
  "SET_DRY_RUN",
  "SET_GOAL",
  "SET_SCENARIO",
] as const;

export const ControlCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("START") }),
  z.object({ type: z.literal("PAUSE") }),
  z.object({ type: z.literal("KILL") }),
  z.object({ type: z.literal("RESET_KILL") }),
  z.object({ type: z.literal("SET_DRY_RUN"), value: z.boolean() }),
  z.object({ type: z.literal("SET_GOAL"), value: z.string().trim().min(1).max(280) }),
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
});
export type BridgeStateMessage = z.infer<typeof BridgeStateMessageSchema>;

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
  BridgeAckMessageSchema,
  DevEmitMessageSchema,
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
  androidDevice: AndroidDeviceSchema.nullable().optional(),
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
  if (typeof event.reasoning === "string" && event.reasoning.trim()) return event.reasoning;
  if (typeof payload.reason === "string" && payload.reason.trim()) return payload.reason;
  if (typeof payload.summary === "string" && payload.summary.trim()) return payload.summary;
  if (Array.isArray(payload.reasons) && payload.reasons.length > 0) {
    return payload.reasons.map(String).join("; ");
  }
  if (typeof payload.message === "string" && payload.message.trim()) return payload.message;
  return eventLabel(event);
}

/** Human-readable absolute URL for a websocket path on the current host. */
export function buildWsUrl(location: { protocol: string; host: string }, path = WS_PATH): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${path}`;
}
