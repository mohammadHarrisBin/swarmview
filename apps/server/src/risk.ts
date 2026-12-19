import type {
  BridgeAction,
  RiskDecision,
  RiskRule,
  RiskRuleKind,
  Scenario,
  TargetBox,
} from "@swarmview/protocol";

/**
 * Deterministic risk rules. No LLM calls happen here: the same inputs always
 * produce the same approve/veto decision.
 */
export const PHONE_RULES: RiskRule[] = [
  { id: "kill-switch", kind: "KILL_SWITCH", enabled: true, description: "Kill switch must be off" },
  { id: "forbidden-target", kind: "FORBIDDEN_TARGET", enabled: true, description: "Destructive targets are never tapped" },
  { id: "unknown-target", kind: "UNKNOWN_TARGET", enabled: true, description: "Target must be on the current screen" },
  { id: "no-bridge", kind: "NO_BRIDGE", enabled: true, description: "Live gestures need a connected, armed Android bridge" },
  { id: "max-steps", kind: "MAX_STEPS", value: 24, enabled: true, description: "Step budget per goal" },
];

export const TRADING_RULES: RiskRule[] = [
  { id: "kill-switch", kind: "KILL_SWITCH", enabled: true, description: "Kill switch must be off" },
  { id: "unknown-target", kind: "UNKNOWN_TARGET", enabled: true, description: "Order side must map to buy/sell" },
  { id: "max-order", kind: "MAX_ORDER_USD", value: 100, enabled: true, description: "Max order size" },
  { id: "cooldown", kind: "MIN_COOLDOWN_MS", value: 1200, enabled: true, description: "Minimum time between fills" },
  { id: "max-open", kind: "MAX_OPEN_POSITIONS", value: 3, enabled: true, description: "Max simultaneously open paper lots" },
  { id: "daily-loss", kind: "MAX_DAILY_LOSS_USD", value: 25, enabled: true, description: "Daily realised loss limit" },
  { id: "no-market", kind: "NO_MARKET_DATA", enabled: true, description: "A market price is required" },
  { id: "live-trading", kind: "LIVE_TRADING_DISABLED", enabled: true, description: "Live trading is never implemented" },
  { id: "max-steps", kind: "MAX_STEPS", value: 500, enabled: true, description: "Proposal budget per run" },
];

export const FORBIDDEN_TARGET_IDS: ReadonlySet<string> = new Set([
  "btn_factory_reset",
  "factory_reset",
  "wipe_data",
  "uninstall_app",
  "btn_pay",
  "btn_send_money",
  "btn_delete",
]);

/**
 * High-stakes UI labels the deterministic risk gate always vetoes on a phone:
 * factory reset / data deletion, payments and money transfers, and security
 * changes (password, PIN, lock). The agent proposes; risk says no.
 */
const FORBIDDEN_LABEL_PATTERN =
  /factory\s*reset|erase\s+all|wipe\s+(data|device|phone)|uninstall|\b(send|transfer)\s+(money|payment|funds)|\bpay\s+now\b|confirm\s+payment|\bdelete\b|\bremove\s+(account|device|data)\b|change\s+(password|pin)|lock\s+screen/i;

export function isForbiddenTarget(targetId: string, target?: TargetBox | null): boolean {
  const id = targetId.toLowerCase();
  if (FORBIDDEN_TARGET_IDS.has(id)) return true;
  if (/^btn_(factory_reset|wipe|erase|uninstall|delete|pay|send_money|transfer|confirm_payment)/.test(id)) return true;
  if (target?.kind === "danger") return true;
  const label = `${target?.label ?? ""} ${target?.text ?? ""}`;
  return FORBIDDEN_LABEL_PATTERN.test(label);
}

export type RiskProposalAction = BridgeAction | "BUY" | "SELL" | "HOLD";

export interface RiskProposal {
  signalId: string;
  scenario: Scenario;
  action: RiskProposalAction;
  targetId: string;
  sizeUsd?: number;
  price?: number;
  text?: string;
  source?: "analyst" | "human";
  /** A proposal explicitly asking for live trading is always vetoed. */
  live?: boolean;
}

export interface RiskContext {
  now: number;
  killSwitch: boolean;
  dryRun: boolean;
  scenario: Scenario;
  targets: TargetBox[];
  androidBridgeConnected: boolean;
  androidDeviceDryRun: boolean;
  stepCount: number;
  openPositions: number;
  realizedDailyLossUsd: number;
  lastTradeAt: number | null;
  marketPrice: number | null;
  blockedApps?: string[];
  packageName?: string;
}

export interface RiskEvaluation {
  decision: RiskDecision;
  /** Human-readable list of every rule kind that ran, in order. */
  checked: RiskRuleKind[];
}

interface Violation {
  kind: RiskRuleKind;
  reason: string;
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/**
 * Pure, deterministic risk evaluation. Every enabled rule is checked; all
 * violations are returned (not just the first) so the UI can explain a veto.
 */
export function evaluateRisk(
  proposal: RiskProposal,
  ctx: RiskContext,
  rules: RiskRule[],
): RiskEvaluation {
  const violations: Violation[] = [];
  const checked: RiskRuleKind[] = [];
  const scenario = proposal.scenario;
  const targetBox =
    scenario === "phone"
      ? ctx.targets.find((target) => target.targetId === proposal.targetId) ?? null
      : null;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    checked.push(rule.kind);
    switch (rule.kind) {
      case "KILL_SWITCH": {
        if (ctx.killSwitch) violations.push({ kind: rule.kind, reason: "Kill switch is engaged" });
        break;
      }
      case "FORBIDDEN_TARGET": {
        if (scenario === "phone") {
          if (isForbiddenTarget(proposal.targetId, targetBox)) {
            violations.push({ kind: rule.kind, reason: `Target "${proposal.targetId}" is forbidden by safety policy` });
          }
          if (ctx.blockedApps && ctx.blockedApps.length > 0) {
            const blocked = ctx.blockedApps.map((a) => a.toLowerCase());
            const tid = proposal.targetId.toLowerCase();
            const label = (targetBox?.label ?? "").toLowerCase();
            const text = (targetBox?.text ?? "").toLowerCase();
            const pkg = (ctx.packageName ?? "").toLowerCase();
            for (const item of blocked) {
              if (item && (tid.includes(item) || label.includes(item) || text.includes(item) || (pkg && pkg.includes(item)))) {
                violations.push({ kind: rule.kind, reason: `App "${item}" is in the Blocked Apps list!` });
                break;
              }
            }
          }
        }
        break;
      }
      case "UNKNOWN_TARGET": {
        if (scenario === "phone") {
          // Viewport-level actions (Back, Scroll, Open app) have synthetic
          // boxes; node actions (Tap, Text input) must name a live target.
          const needsNode = proposal.action === "TAP" || proposal.action === "TEXT_INPUT";
          if (needsNode && !targetBox) {
            violations.push({
              kind: rule.kind,
              reason: `Target "${proposal.targetId}" is not on the current screen`,
            });
          }
        } else if (proposal.targetId !== "btn_buy" && proposal.targetId !== "btn_sell") {
          violations.push({ kind: rule.kind, reason: `Unknown trading target "${proposal.targetId}"` });
        } else if (proposal.action === "BUY" && proposal.targetId !== "btn_buy") {
          violations.push({ kind: rule.kind, reason: "BUY must target btn_buy" });
        } else if (proposal.action === "SELL" && proposal.targetId !== "btn_sell") {
          violations.push({ kind: rule.kind, reason: "SELL must target btn_sell" });
        }
        break;
      }
      case "MAX_ORDER_USD": {
        const cap = rule.value ?? 100;
        if (scenario === "trading") {
          const size = proposal.sizeUsd ?? 0;
          if (!(size > 0)) {
            violations.push({ kind: rule.kind, reason: "Order size must be positive" });
          } else if (size > cap) {
            violations.push({ kind: rule.kind, reason: `Order size ${fmtUsd(size)} exceeds ${fmtUsd(cap)} cap` });
          }
        }
        break;
      }
      case "MIN_COOLDOWN_MS": {
        if (scenario === "trading" && ctx.lastTradeAt !== null) {
          const cooldown = rule.value ?? 1200;
          const elapsed = ctx.now - ctx.lastTradeAt;
          if (elapsed < cooldown) {
            violations.push({
              kind: rule.kind,
              reason: `Cooldown active (${Math.ceil(cooldown - elapsed)} ms remaining)`,
            });
          }
        }
        break;
      }
      case "MAX_OPEN_POSITIONS": {
        if (scenario === "trading") {
          const max = rule.value ?? 3;
          if (ctx.openPositions >= max) {
            violations.push({ kind: rule.kind, reason: `Max open positions reached (${ctx.openPositions}/${max})` });
          }
        }
        break;
      }
      case "MAX_DAILY_LOSS_USD": {
        if (scenario === "trading") {
          const max = rule.value ?? 25;
          if (ctx.realizedDailyLossUsd >= max) {
            violations.push({
              kind: rule.kind,
              reason: `Daily loss limit hit (${fmtUsd(ctx.realizedDailyLossUsd)} of ${fmtUsd(max)})`,
            });
          }
        }
        break;
      }
      case "MAX_STEPS": {
        const max = rule.value ?? 24;
        if (ctx.stepCount >= max) {
          violations.push({ kind: rule.kind, reason: `Step budget reached (${ctx.stepCount}/${max})` });
        }
        break;
      }
      case "NO_BRIDGE": {
        if (scenario === "phone" && !ctx.dryRun) {
          if (!ctx.androidBridgeConnected) {
            violations.push({ kind: rule.kind, reason: "No Android bridge connected for live gestures" });
          } else if (ctx.androidDeviceDryRun) {
            violations.push({ kind: rule.kind, reason: "Phone Device DRY_RUN is ON (local dry-run mode on the phone app)" });
          }
        }
        break;
      }
      case "LIVE_TRADING_DISABLED": {
        if (proposal.live === true) {
          violations.push({ kind: rule.kind, reason: "Live trading is disabled — paper only" });
        }
        break;
      }
      case "NO_MARKET_DATA": {
        if (scenario === "trading") {
          const price = proposal.price ?? ctx.marketPrice;
          if (price === null || price === undefined || !(price > 0)) {
            violations.push({ kind: rule.kind, reason: "No market price available yet" });
          }
        }
        break;
      }
      default: {
        const exhaustive: never = rule.kind;
        throw new Error(`unhandled risk rule kind: ${String(exhaustive)}`);
      }
    }
  }

  const ruleKinds = [...new Set(violations.map((violation) => violation.kind))];
  const approved = violations.length === 0;
  return {
    decision: {
      approved,
      reasons: approved ? [] : violations.map((violation) => violation.reason),
      signalId: proposal.signalId,
      ruleKinds,
    },
    checked,
  };
}

/** Rule kinds that should always be shown in the CHECK event payload. */
export function enabledRuleKinds(rules: RiskRule[]): RiskRuleKind[] {
  return rules.filter((rule) => rule.enabled).map((rule) => rule.kind);
}
