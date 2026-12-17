import {
  AnalystDecisionSchema,
  type AnalystDecision,
  type BridgeAction,
  type TargetBox,
} from "@swarmview/protocol";
import type { ScopedLogger } from "./log";
import type { MarketSignal, Quote } from "./market";
import {
  OPEN_APP_TARGET_ID,
  SYSTEM_BACK_TARGET_ID,
  SYSTEM_SCROLL_TARGET_ID,
  goalKeywords,
  planFromTargetLabels,
  planPhoneStep,
  type PhonePlan,
  type PhoneState,
} from "./phone";

export interface LlmConfig {
  baseUrl: string | null;
  apiKey: string | null;
  model: string | null;
  timeoutMs: number;
}

export type AnalystProvider = "llm" | "heuristic";

export interface AnalystMeta {
  provider: AnalystProvider;
  model?: string | null;
  fallbackReason?: string;
}

export interface PhoneAnalystInput {
  goal: string;
  state: PhoneState;
  targets: TargetBox[];
  vetoedTargets: ReadonlySet<string>;
  /** "web" = simulated phone workspace; "android" = real device target registry. */
  source: "web" | "android";
  /** Foreground package name reported by the Android bridge (when known). */
  packageName?: string;
}

export type PhoneAnalystOutcome =
  | ({ type: "propose"; decision: AnalystDecision } & AnalystMeta)
  | ({ type: "done"; reason: string } & AnalystMeta)
  | ({ type: "hold"; reason: string; blocked: boolean } & AnalystMeta);

export interface TradingAnalystInput {
  goal: string;
  quote: Quote;
  signal: MarketSignal;
  openPositions: number;
  stepCount: number;
  maxOrderUsd: number;
  maxOpenPositions: number;
}

export type TradingAnalystOutcome =
  | ({ type: "propose"; decision: AnalystDecision } & AnalystMeta)
  | ({ type: "hold"; reason: string } & AnalystMeta);

export const DEFAULT_ORDER_SIZE_USD = 25;

const PHONE_SYSTEM_PROMPT = `You are the Analyst agent in SwarmView, a multi-agent phone-control system. You drive ANY Android app through the accessibility overlay. You receive the user's goal, the current screen summary, and the list of registered Set-of-Mark targets on the current screen.
Pick the single next UI action.
Respond with ONLY a JSON object, no prose, exactly these keys:
{"action":"TAP"|"SCROLL"|"TEXT_INPUT"|"BACK"|"OPEN_APP"|"WAIT"|"DONE","sizeUsd":0,"confidence":<0..1>,"targetId":"<registered targetId or none>","text":"<text to type, only for TEXT_INPUT>","reason":"<12 words or fewer>"}
Rules:
- TAP / TEXT_INPUT must target a registered targetId from the list. Never invent target ids.
- SCROLL scrolls the screen (use targetId "system_scroll" or a list target). BACK presses Back (use targetId "system_back" or a Back target).
- OPEN_APP may use targetId "open_app" or the Android package name (e.g. com.android.settings).
- DONE when the goal is already complete. WAIT if nothing safe should be tapped yet.
- Take the smallest safe step (e.g. open Settings before tapping Wi-Fi).
- If the goal asks for a destructive or high-stakes action, still pick the matching target; the risk gate decides.
- reason must be at most 12 words and explain why this step. Omit "text" unless action is TEXT_INPUT.`;

const TRADING_SYSTEM_PROMPT = `You are the Analyst agent in SwarmView's PAPER-ONLY trading scenario (an optional plugin; the main product is general phone control).
You receive a BTCUSDT quote, a short momentum signal, the paper order limits and the goal.
Decide whether to place a paper order now.
Respond with ONLY a JSON object, no prose, exactly these keys:
{"action":"BUY"|"SELL"|"HOLD","sizeUsd":<number>,"confidence":<0..1>,"targetId":"btn_buy"|"btn_sell"|"none","reason":"<12 words or fewer>"}
Rules:
- BUY requires targetId "btn_buy"; SELL requires targetId "btn_sell"; HOLD uses "none".
- sizeUsd must be between 1 and the max order size given.
- This is paper trading only. Never mention or request live orders.
- reason must be at most 12 words.`;

/** Pulls a JSON object out of an LLM response (tolerates ```json fences and stray prose). */
export function extractJsonObject(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * The Analyst worker. When an OpenAI-compatible LLM endpoint is configured it
 * asks the model for a strict JSON decision and validates it; on any failure
 * (timeout, HTTP error, malformed JSON, contract violation, invalid target) it
 * logs a structured error and falls back to the deterministic heuristic.
 */
export class Analyst {
  constructor(
    private readonly config: LlmConfig,
    private readonly log: ScopedLogger,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return Boolean(this.config.baseUrl && this.config.apiKey && this.config.model);
  }

  get driver(): AnalystProvider {
    return this.configured ? "llm" : "heuristic";
  }

  get model(): string | null {
    return this.configured ? this.config.model : null;
  }

  private llmMeta(meta: AnalystMeta): AnalystMeta {
    return { ...meta, model: meta.provider === "llm" ? this.config.model : null };
  }

  private async callLlm(
    system: string,
    user: Record<string, unknown>,
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    if (!this.configured || !this.config.baseUrl || !this.config.apiKey || !this.config.model) {
      return { ok: false, reason: "no_llm_configured" };
    }
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    try {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: 0.1,
          max_tokens: 240,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: JSON.stringify(user) },
          ],
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        this.log.error("analyst_llm_http_error", { status: response.status, body: body.slice(0, 200) });
        return { ok: false, reason: `http_${response.status}` };
      }
      const json = (await response.json().catch(() => null)) as
        | { choices?: Array<{ message?: { content?: unknown } }> }
        | null;
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim() === "") {
        this.log.error("analyst_llm_empty_response", {});
        return { ok: false, reason: "empty_response" };
      }
      return { ok: true, content };
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = name === "TimeoutError" || name === "AbortError" || /timeout/i.test(message);
      this.log.error("analyst_llm_request_failed", { reason: timedOut ? "timeout" : name, message });
      return { ok: false, reason: timedOut ? "timeout" : "network_error" };
    }
  }

  private parseDecision(content: string): { ok: true; decision: AnalystDecision } | { ok: false; reason: string } {
    const raw = extractJsonObject(content);
    if (raw === null) {
      this.log.error("analyst_llm_invalid_json", { preview: content.slice(0, 160) });
      return { ok: false, reason: "invalid_json" };
    }
    const parsed = AnalystDecisionSchema.safeParse(raw);
    if (!parsed.success) {
      this.log.error("analyst_llm_schema_invalid", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
      return { ok: false, reason: "schema_invalid" };
    }
    return { ok: true, decision: parsed.data };
  }

  private heuristicPhone(input: PhoneAnalystInput): PhonePlan {
    if (input.source === "android") {
      return planFromTargetLabels({
        goal: input.goal,
        targets: input.targets,
        vetoedTargets: input.vetoedTargets,
      });
    }
    // Canonical web simulator goals use the exact phone model. Goals it does
    // not understand still get a label-matching chance before giving up.
    const modelled = planPhoneStep({ goal: input.goal, state: input.state, vetoedTargets: input.vetoedTargets });
    if (modelled.kind === "unknown" && goalKeywords(input.goal).length > 0) {
      const labelPlan = planFromTargetLabels({
        goal: input.goal,
        targets: input.targets,
        vetoedTargets: input.vetoedTargets,
      });
      if (labelPlan.kind === "propose" || labelPlan.kind === "blocked") return labelPlan;
    }
    return modelled;
  }

  private phoneOutcomeFromPlan(plan: PhonePlan, meta: AnalystMeta): PhoneAnalystOutcome {
    const base = this.llmMeta(meta);
    if (plan.kind === "propose") {
      return {
        type: "propose",
        ...base,
        decision: {
          action: plan.action,
          sizeUsd: 0,
          confidence: round3(plan.confidence),
          targetId: plan.targetId,
          ...(plan.text !== undefined ? { text: plan.text } : {}),
          reason: plan.reason,
        },
      };
    }
    if (plan.kind === "done") return { type: "done", ...base, reason: plan.reason };
    if (plan.kind === "blocked") return { type: "hold", ...base, reason: plan.reason, blocked: true };
    return { type: "hold", ...base, reason: plan.reason, blocked: true };
  }

  private normalizePhoneDecision(
    decision: AnalystDecision,
    input: PhoneAnalystInput,
  ): { ok: true; outcome: PhoneAnalystOutcome } | { ok: false; reason: string } {
    const llm = { provider: "llm" as const, model: this.config.model };
    const findTarget = (targetId: string): TargetBox | undefined =>
      input.targets.find((candidate) => candidate.targetId === targetId);

    if (decision.action === "WAIT" || decision.action === "HOLD") {
      return {
        ok: true,
        outcome: { type: "hold", ...llm, reason: decision.reason, blocked: false },
      };
    }
    if (decision.action === "DONE") {
      return { ok: true, outcome: { type: "done", ...llm, reason: decision.reason } };
    }

    let action: BridgeAction;
    let targetId: string;
    let text: string | undefined;

    switch (decision.action) {
      case "TAP": {
        const target = findTarget(decision.targetId);
        if (!target) return { ok: false, reason: "unknown_target" };
        action = "TAP";
        targetId = target.targetId;
        break;
      }
      case "TEXT_INPUT": {
        if (input.source !== "android") return { ok: false, reason: "unsupported_on_simulated_phone" };
        if (!decision.text || decision.text.trim() === "") return { ok: false, reason: "missing_text" };
        const target =
          findTarget(decision.targetId) ??
          input.targets.find((candidate) => candidate.kind === "input" && candidate.clickable !== false);
        if (!target) return { ok: false, reason: "unknown_target" };
        action = "TEXT_INPUT";
        targetId = target.targetId;
        text = decision.text.trim();
        break;
      }
      case "SCROLL": {
        if (input.source !== "android") return { ok: false, reason: "unsupported_on_simulated_phone" };
        const target = findTarget(decision.targetId);
        action = "SCROLL";
        targetId = target?.targetId ?? SYSTEM_SCROLL_TARGET_ID;
        break;
      }
      case "BACK": {
        if (input.source !== "android") return { ok: false, reason: "unsupported_on_simulated_phone" };
        const target = findTarget(decision.targetId);
        action = "BACK";
        targetId = target?.targetId ?? SYSTEM_BACK_TARGET_ID;
        break;
      }
      case "OPEN_APP": {
        if (input.source !== "android") return { ok: false, reason: "unsupported_on_simulated_phone" };
        const target = findTarget(decision.targetId);
        action = "OPEN_APP";
        targetId = target?.targetId ?? (decision.targetId !== "none" ? decision.targetId : OPEN_APP_TARGET_ID);
        break;
      }
      default:
        return { ok: false, reason: "action_not_allowed" };
    }

    if (input.vetoedTargets.has(targetId)) return { ok: false, reason: "target_vetoed" };
    return {
      ok: true,
      outcome: {
        type: "propose",
        ...llm,
        decision: {
          action,
          sizeUsd: 0,
          confidence: decision.confidence,
          targetId,
          ...(text !== undefined ? { text } : {}),
          reason: decision.reason,
        },
      },
    };
  }

  async decidePhone(input: PhoneAnalystInput, signal?: AbortSignal): Promise<PhoneAnalystOutcome> {
    const heuristicPlan = this.heuristicPhone(input);

    // A completed or risk-blocked goal never needs an LLM round trip.
    if (heuristicPlan.kind === "done" || heuristicPlan.kind === "blocked") {
      return this.phoneOutcomeFromPlan(heuristicPlan, { provider: "heuristic" });
    }

    if (!this.configured) {
      return this.phoneOutcomeFromPlan(heuristicPlan, { provider: "heuristic", fallbackReason: "no_llm_configured" });
    }

    const user = {
      goal: input.goal,
      scenario: "phone",
      source: input.source,
      app: input.packageName ?? null,
      screen: input.source === "web" ? input.state.screen : null,
      phoneState: { wifi: input.state.wifi, bluetooth: input.state.bluetooth, darkTheme: input.state.dark },
      alreadyVetoedTargets: [...input.vetoedTargets],
      targets: input.targets.map((target) => ({
        targetId: target.targetId,
        label: target.label ?? null,
        kind: target.kind ?? null,
        checked: target.checked ?? null,
        text: target.text ?? null,
      })),
    };

    const fallback = (reason: string): PhoneAnalystOutcome =>
      this.phoneOutcomeFromPlan(heuristicPlan, { provider: "heuristic", fallbackReason: reason });

    const result = await this.callLlm(PHONE_SYSTEM_PROMPT, user);
    if (!result.ok) return fallback(result.reason);
    if (signal?.aborted) return fallback("aborted");
    const parsed = this.parseDecision(result.content);
    if (!parsed.ok) return fallback(parsed.reason);
    const normalized = this.normalizePhoneDecision(parsed.decision, input);
    if (!normalized.ok) {
      this.log.error("analyst_llm_decision_rejected", { reason: normalized.reason, action: parsed.decision.action, targetId: parsed.decision.targetId });
      return fallback(normalized.reason);
    }
    return normalized.outcome;
  }

  private heuristicTrading(input: TradingAnalystInput, meta: AnalystMeta): TradingAnalystOutcome {
    const side = input.signal.direction;
    const targetId = side === "BUY" ? "btn_buy" : "btn_sell";
    const confidence = Math.min(0.9, 0.62 + input.signal.magnitude * 1.4);
    const pct = `${input.signal.deltaPct >= 0 ? "+" : ""}${input.signal.deltaPct.toFixed(2)}%`;
    const reason = `${side === "BUY" ? "Buying" : "Selling"} $${DEFAULT_ORDER_SIZE_USD} paper on ${pct} momentum`;
    return {
      type: "propose",
      ...this.llmMeta(meta),
      decision: {
        action: side,
        sizeUsd: DEFAULT_ORDER_SIZE_USD,
        confidence: round3(confidence),
        targetId,
        reason,
      },
    };
  }

  async decideTrading(input: TradingAnalystInput, _signal?: AbortSignal): Promise<TradingAnalystOutcome> {
    const heuristicMeta: AnalystMeta = { provider: "heuristic" };
    if (!this.configured) {
      return this.heuristicTrading(input, { ...heuristicMeta, fallbackReason: "no_llm_configured" });
    }

    const user = {
      goal: input.goal,
      scenario: "trading",
      paperOnly: true,
      symbol: input.quote.symbol,
      price: input.quote.price,
      deltaPct: input.quote.deltaPct,
      feed: input.quote.feed,
      simulated: input.quote.simulated,
      recentPrices: input.quote.history.slice(-10),
      signal: { direction: input.signal.direction, deltaPct: round3(input.signal.deltaPct) },
      limits: {
        maxOrderUsd: input.maxOrderUsd,
        maxOpenPositions: input.maxOpenPositions,
        openPositions: input.openPositions,
      },
      proposalCount: input.stepCount,
    };

    const result = await this.callLlm(TRADING_SYSTEM_PROMPT, user);
    if (!result.ok) {
      return this.heuristicTrading(input, { ...heuristicMeta, fallbackReason: result.reason });
    }
    const parsed = this.parseDecision(result.content);
    if (!parsed.ok) {
      return this.heuristicTrading(input, { ...heuristicMeta, fallbackReason: parsed.reason });
    }
    const decision = parsed.decision;
    if (decision.action === "HOLD" || decision.action === "WAIT") {
      return { type: "hold", provider: "llm", model: this.config.model, reason: decision.reason };
    }
    if (decision.action !== "BUY" && decision.action !== "SELL") {
      this.log.error("analyst_llm_action_not_allowed", { action: decision.action, scenario: "trading" });
      return this.heuristicTrading(input, { ...heuristicMeta, fallbackReason: "action_not_allowed" });
    }
    const expectedTarget = decision.action === "BUY" ? "btn_buy" : "btn_sell";
    if (decision.targetId !== expectedTarget) {
      this.log.error("analyst_llm_target_action_mismatch", { action: decision.action, targetId: decision.targetId });
      return this.heuristicTrading(input, { ...heuristicMeta, fallbackReason: "target_action_mismatch" });
    }
    const sizeUsd = decision.sizeUsd > 0 ? Math.min(decision.sizeUsd, 1_000_000) : DEFAULT_ORDER_SIZE_USD;
    return {
      type: "propose",
      provider: "llm",
      model: this.config.model,
      decision: { ...decision, sizeUsd },
    };
  }
}
