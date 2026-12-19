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
  extractAppNameFromGoal,
  scrollDirectionFromGoal,
  SYSTEM_BACK_TARGET_ID,
  SYSTEM_SCROLL_TARGET_ID,
  goalKeywords,
  isInsideAppPackage,
  planFromTargetLabels,
  planPhoneStep,
  type PhonePlan,
  type PhoneState,
} from "./phone";
import { scrubSecrets } from "./redact";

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

export interface JobPromptContext {
  /** Results of the last few runs (plain text, newest last). */
  recentResults?: string[];
  /** Last few messages from the operator in this job's thread (newest last). */
  operatorMessages?: string[];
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
  /** Per-job conversation context for persistent jobs. */
  jobContext?: JobPromptContext;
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

export const PHONE_SYSTEM_PROMPT = `You are the Analyst agent in SwarmView, a multi-agent phone-control system. You drive ANY Android app through the accessibility overlay. You receive the user's goal, the current screen summary, and the list of registered Set-of-Mark targets on the current screen.
Pick the single next UI action.
Respond with ONLY a JSON object, no prose, exactly these keys:
{"action":"TAP"|"SCROLL"|"TEXT_INPUT"|"BACK"|"OPEN_APP"|"WAIT"|"DONE","sizeUsd":0,"confidence":<0..1>,"targetId":"<registered targetId or none>","text":"<text to type, only for TEXT_INPUT>","direction":"up"|"down"|"left"|"right","reason":"<12 words or fewer>"}
Rules:
- TAP / TEXT_INPUT must target a registered targetId from the list. Never invent target ids.
- SCROLL scrolls the screen (use targetId "system_scroll" or a list target). BACK presses Back (use targetId "system_back" or a Back target).
- OPEN_APP may use targetId "open_app", the app label (e.g. "notes") or the Android package name (e.g. com.android.settings). The bridge checks installed packages and launches directly by intent, so prefer the package name when you know it.
- The input has "source". When source is "web" it is the simulated phone: use ONLY TAP, TEXT_INPUT, WAIT or DONE. BACK, SCROLL and OPEN_APP are allowed only when source is "android".
- To find an app visually: SCROLL at the bottom of the screen swipes up to open the App Drawer; horizontal SCROLL on the Home screen moves between pages; BACK returns to the previous screen or Home.
- DONE when the goal is already complete. WAIT if nothing safe should be tapped yet.
- Take the most direct, minimal step toward the goal (e.g. open Settings before tapping Wi-Fi).
- Never propose OPEN_APP for an app that is ALREADY open on the current screen (check foreground package/targets first).
- Never guess or tap unrelated display/text rows (e.g. Balance/Equity headers) when the needed control is missing; return WAIT with a clear short reason instead.
- If the goal asks for a destructive or high-stakes action, still pick the matching target; the risk gate decides.
- For SCROLL, set direction: "up" (default, reveals lower content), "down", "left" or "right" (home screen pages). Omit direction for other actions.
- reason must be at most 12 words and explain why this step. Omit "text" unless action is TEXT_INPUT.
- If jobContext is present, it has results of recent runs and messages from the operator for this job. Follow the operator's recent messages as guidance for this run unless they conflict with safety or the current screen.`;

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
/** User-facing explanation for an LLM fallback reason (shown in chat and logs). */
export function llmFallbackMessage(reason: string, model?: string | null): string {
  if (reason === "timeout") return "LLM request timed out — using the built-in heuristic for this step.";
  if (reason === "network_error") return "Could not reach the LLM endpoint. Check the base URL and network. Using the built-in heuristic.";
  if (reason === "empty_response") return "The model returned an empty response. Using the built-in heuristic.";
  if (reason === "invalid_json" || reason === "schema_invalid") return "The model returned an invalid response. Using the built-in heuristic.";
  if (reason === "http_401" || reason === "http_403") return `The LLM endpoint rejected the API key (${reason.replace("http_", "HTTP ")}). Check the key in Settings.`;
  if (reason === "http_404") return `Model "${model ?? "selected"}" was not found on the endpoint. Check the model name in Settings.`;
  if (reason === "http_429") return "The LLM endpoint is rate-limiting requests (HTTP 429). Using the built-in heuristic.";
  const http = /^http_(\d{3})$/.exec(reason);
  if (http) return `The LLM endpoint returned HTTP ${http[1]}. Using the built-in heuristic.`;
  return `LLM step failed (${reason}) — using the built-in heuristic.`;
}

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

/**
 * Every top-level JSON object embedded in the text, in order. Some models emit
 * a short stub object (e.g. `{"action":"TAP"}`) before the full decision, so
 * callers try each candidate against the schema instead of only the first.
 */
export function extractJsonObjects(content: string): unknown[] {
  const trimmed = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const whole = extractJsonObject(candidate);
  if (whole !== null && typeof whole === "object" && !Array.isArray(whole)) return [whole];
  const results: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          results.push(JSON.parse(candidate.slice(start, i + 1)));
        } catch {
          // Not valid JSON on its own; keep scanning.
        }
        start = -1;
      }
    }
  }
  return results;
}

/** Reminder sent once when the model replies without a usable full decision object. */
const RETRY_REMINDER =
  "Your last reply did not contain a complete decision. Reply again with ONLY the full JSON object and every required key: action, sizeUsd, confidence, targetId, reason. No prose, no partial object.";

/**
 * Strict JSON schema for phone decisions. Used as `response_format` on the
 * retry: with plain `json_object` mode the cheap model often stops at a stub
 * like {"action":"TAP"}; schema-constrained decoding returns the full object.
 */
const PHONE_DECISION_SCHEMA = {
  type: "json_schema",
  json_schema: {
    name: "phone_decision",
    strict: false,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["action", "sizeUsd", "confidence", "targetId", "reason"],
      properties: {
        action: { type: "string", enum: ["TAP", "SCROLL", "TEXT_INPUT", "BACK", "OPEN_APP", "WAIT", "DONE"] },
        sizeUsd: { type: "number" },
        confidence: { type: "number" },
        targetId: { type: "string" },
        reason: { type: "string" },
        text: { type: "string" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
      },
    },
  },
} as const;

interface LlmRequestOptions {
  temperature?: number;
  responseFormat?: unknown;
  /** Extra user message that nudges the model after an unusable reply. */
  reminder?: string;
}

const REASON_KEY = /"(?:reason|thought)"\s*:\s*"/g;

/**
 * Readable "reason"/"thought" text from a partial streaming reply. The chat
 * bubble shows this instead of the raw JSON as tokens arrive. Incomplete
 * escapes at the tail are ignored until more text arrives.
 */
export function extractStreamingReason(raw: string): string {
  let start = -1;
  for (const match of raw.matchAll(REASON_KEY)) {
    start = (match.index ?? 0) + match[0].length;
  }
  if (start < 0) return "";
  let out = "";
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') break;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) break;
      if (next === "n" || next === "t" || next === "r") out += " ";
      else if (next === "u") {
        const hex = raw.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code)) out += String.fromCharCode(code);
        i += 4;
      } else {
        out += next;
      }
      i += 1;
      continue;
    }
    out += ch ?? "";
  }
  return out.replace(/\s+/g, " ").trim();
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

  private llmRequest(
    system: string,
    user: Record<string, unknown>,
    stream: boolean,
    options: LlmRequestOptions = {},
  ): { url: string; init: RequestInit } {
    const url = `${(this.config.baseUrl ?? "").replace(/\/+$/, "")}/chat/completions`;
    return {
      url,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: options.temperature ?? 0.1,
          max_tokens: 800,
          response_format: options.responseFormat ?? { type: "json_object" },
          ...(stream ? { stream: true } : {}),
          messages: [
            { role: "system", content: system },
            { role: "user", content: JSON.stringify(user) },
            ...(options.reminder ? [{ role: "user", content: options.reminder }] : []),
          ],
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      },
    };
  }

  private failureReason(error: unknown): string {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = name === "TimeoutError" || name === "AbortError" || /timeout/i.test(message);
    return timedOut ? "timeout" : "network_error";
  }

  /** Non-streaming chat completion (also the fallback when streaming fails). */
  private async callLlmOnce(
    system: string,
    user: Record<string, unknown>,
    options: LlmRequestOptions = {},
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    const { url, init } = this.llmRequest(system, user, false, options);
    try {
      const response = await this.fetcher(url, init);
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        this.log.error("analyst_llm_http_error", { status: response.status, body: scrubSecrets(body.slice(0, 200), this.config.apiKey) });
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
      const reason = this.failureReason(error);
      const message = error instanceof Error ? error.message : String(error);
      this.log.error("analyst_llm_request_failed", { reason, message: scrubSecrets(message, this.config.apiKey) });
      return { ok: false, reason };
    }
  }

  /**
   * Streaming chat completion (OpenAI-compatible SSE). Calls `onDelta` for each
   * text piece so the UI can type the reply out live. Returns null when the
   * endpoint does not stream or the stream fails, so the caller can fall back.
   */
  private async callLlmStream(
    system: string,
    user: Record<string, unknown>,
    onDelta: (delta: string) => void,
    options: LlmRequestOptions = {},
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string } | null> {
    const { url, init } = this.llmRequest(system, user, true, options);
    try {
      const response = await this.fetcher(url, init);
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        this.log.error("analyst_llm_http_error", { status: response.status, body: scrubSecrets(body.slice(0, 200), this.config.apiKey) });
        return { ok: false, reason: `http_${response.status}` };
      }
      const contentType = response.headers?.get?.("content-type") ?? "";
      if (!contentType.includes("text/event-stream") || !response.body) {
        // Endpoint ignored stream:true and sent a normal JSON body.
        const json = (await response.json().catch(() => null)) as
          | { choices?: Array<{ message?: { content?: unknown } }> }
          | null;
        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.trim() === "") return { ok: false, reason: "empty_response" };
        onDelta(content);
        return { ok: true, content };
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";
      let done = false;
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") {
            done = true;
            break;
          }
          try {
            const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: unknown } }> };
            const piece = parsed.choices?.[0]?.delta?.content;
            if (typeof piece === "string" && piece.length > 0) {
              content += piece;
              onDelta(piece);
            }
          } catch {
            // Ignore keep-alive or malformed SSE lines.
          }
        }
      }
      if (content.trim() === "") {
        this.log.error("analyst_llm_empty_response", {});
        return { ok: false, reason: "empty_response" };
      }
      return { ok: true, content };
    } catch (error) {
      const reason = this.failureReason(error);
      const message = error instanceof Error ? error.message : String(error);
      this.log.error("analyst_llm_stream_failed", { reason, message: scrubSecrets(message, this.config.apiKey) });
      return { ok: false, reason };
    }
  }

  private async callLlm(
    system: string,
    user: Record<string, unknown>,
    onDelta?: (delta: string) => void,
    options: LlmRequestOptions = {},
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    if (!this.configured || !this.config.baseUrl || !this.config.apiKey || !this.config.model) {
      return { ok: false, reason: "no_llm_configured" };
    }
    if (onDelta) {
      const streamed = await this.callLlmStream(system, user, onDelta, options);
      if (streamed && streamed.ok) return streamed;
      // Fall back to the non-streaming endpoint. If it fails, report its reason.
      const fallback = await this.callLlmOnce(system, user, options);
      if (fallback.ok) return fallback;
      return { ok: false, reason: streamed && !streamed.ok ? streamed.reason : fallback.reason };
    }
    return this.callLlmOnce(system, user, options);
  }

  /** True when this provider has rejected `response_format: json_schema` before. */
  private schemaUnsupported = false;

  /** HTTP errors that mean the endpoint refused the request format, not the key or network. */
  private isSchemaRejection(reason: string): boolean {
    return reason === "http_400" || reason === "http_404" || reason === "http_415" || reason === "http_422";
  }

  /** Schema-constrained decoding makes the cheap model return the full decision object. */
  private phoneFormat(): unknown {
    return this.schemaUnsupported ? { type: "json_object" } : PHONE_DECISION_SCHEMA;
  }

  /**
   * Phone decision call with `response_format: json_schema`. If the endpoint
   * rejects the schema (HTTP 400/404/415/422), retry once with plain JSON mode
   * and remember that so later calls skip the schema.
   */
  private async callPhoneLlm(
    system: string,
    user: Record<string, unknown>,
    onDelta?: (delta: string) => void,
    extra: LlmRequestOptions = {},
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    const format = this.phoneFormat();
    const result = await this.callLlm(system, user, onDelta, { ...extra, responseFormat: format });
    if (result.ok || this.schemaUnsupported || format !== PHONE_DECISION_SCHEMA || !this.isSchemaRejection(result.reason)) {
      return result;
    }
    this.schemaUnsupported = true;
    this.log.error("analyst_schema_rejected", { reason: result.reason, call: "first" });
    const plain = await this.callLlm(system, user, undefined, { ...extra, responseFormat: { type: "json_object" } });
    if (plain.ok) this.log.info("analyst_schema_fallback", { call: "first" });
    return plain;
  }

  /** Non-streaming variant of callPhoneLlm, used by the retry and when no stream is needed. */
  private async callPhoneLlmOnce(
    system: string,
    user: Record<string, unknown>,
    extra: LlmRequestOptions = {},
  ): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
    const format = this.phoneFormat();
    const result = await this.callLlmOnce(system, user, { ...extra, responseFormat: format });
    if (result.ok || this.schemaUnsupported || format !== PHONE_DECISION_SCHEMA || !this.isSchemaRejection(result.reason)) {
      return result;
    }
    this.schemaUnsupported = true;
    this.log.error("analyst_schema_rejected", { reason: result.reason, call: "retry" });
    const plain = await this.callLlmOnce(system, user, { ...extra, responseFormat: { type: "json_object" } });
    if (plain.ok) this.log.info("analyst_schema_fallback", { call: "retry" });
    return plain;
  }

  private parseDecision(content: string): { ok: true; decision: AnalystDecision } | { ok: false; reason: string } {
    const candidates = extractJsonObjects(content);
    if (candidates.length === 0) {
      this.log.error("analyst_llm_invalid_json", { preview: content.slice(0, 160) });
      return { ok: false, reason: "invalid_json" };
    }
    let lastIssues: Array<{ path: string; message: string }> = [];
    for (const raw of candidates) {
      const parsed = AnalystDecisionSchema.safeParse(raw);
      if (parsed.success) return { ok: true, decision: parsed.data };
      lastIssues = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    }
    this.log.error("analyst_llm_schema_invalid", { issues: lastIssues });
    return { ok: false, reason: "schema_invalid" };
  }

  private heuristicPhone(input: PhoneAnalystInput): PhonePlan {
    if (input.source === "android") {
      const plan = planFromTargetLabels({
        goal: input.goal,
        targets: input.targets,
        vetoedTargets: input.vetoedTargets,
        packageName: input.packageName ?? null,
      });
      if (plan.kind === "unknown") {
        // Launch the app only if we are NOT already inside it (including sub-packages
        // like com.android.settings.intelligence inside com.android.settings).
        const appName = extractAppNameFromGoal(input.goal);
        if (appName && !isInsideAppPackage(input.packageName, appName)) {
          return {
            kind: "propose",
            action: "OPEN_APP",
            targetId: appName,
            reason: `Open ${appName} by launching its app intent`,
            confidence: 0.8,
          };
        }
      }
      return plan;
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
          ...(plan.direction !== undefined ? { direction: plan.direction } : {}),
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
    let direction: "up" | "down" | "left" | "right" | undefined;

    switch (decision.action) {
      case "TAP": {
        const target = findTarget(decision.targetId);
        if (!target) return { ok: false, reason: "unknown_target" };
        action = "TAP";
        targetId = target.targetId;
        break;
      }
      case "TEXT_INPUT": {
        // Works on the real phone (ACTION_SET_TEXT / clipboard paste) and on the web simulator.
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
        direction = decision.direction ?? scrollDirectionFromGoal(input.goal);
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
        const raw = decision.targetId !== "none" && decision.targetId !== OPEN_APP_TARGET_ID ? decision.targetId : "";
        // A node id (n_3_textview) is not an app name: use the target label,
        // then the requested name, then the app named in the goal.
        const requested = /^[nd]_\d+_/.test(raw) ? "" : raw;
        const label = target?.label?.trim() || "";
        targetId = label || requested || extractAppNameFromGoal(input.goal) || OPEN_APP_TARGET_ID;
        if (isInsideAppPackage(input.packageName, targetId)) {
          return {
            ok: true,
            outcome: {
              type: "hold",
              blocked: false,
              ...llm,
              reason: `Already inside ${targetId} (${input.packageName ?? "foreground app"}); not re-launching.`,
            },
          };
        }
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
          ...(direction !== undefined ? { direction } : {}),
          reason: decision.reason,
        },
      },
    };
  }

  async decidePhone(input: PhoneAnalystInput, signal?: AbortSignal, onDelta?: (delta: string) => void): Promise<PhoneAnalystOutcome> {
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
      ...(input.jobContext ? { jobContext: input.jobContext } : {}),
      alreadyVetoedTargets: [...input.vetoedTargets],
      targets: Array.from(
        new Map(
          input.targets
            .filter((t) => t.clickable !== false || Boolean((t.label ?? t.text ?? "").trim()))
            .map((t) => [t.targetId, t]),
        ).values(),
      ).map((target) => ({
        targetId: target.targetId,
        label: target.label ?? null,
        kind: target.kind ?? null,
        clickable: target.clickable !== false,
        checked: target.checked ?? null,
        text: target.text ?? null,
      })),
    };

    const fallback = (reason: string): PhoneAnalystOutcome =>
      this.phoneOutcomeFromPlan(heuristicPlan, { provider: "heuristic", fallbackReason: reason });

    // First call uses schema-constrained JSON so the cheap model returns every key.
    const result = await this.callPhoneLlm(PHONE_SYSTEM_PROMPT, user, onDelta);
    if (!result.ok) return fallback(result.reason);
    if (signal?.aborted) return fallback("aborted");
    let parsed = this.parseDecision(result.content);
    if (!parsed.ok) {
      // Rare safety net: the reply still had no full decision. Retry once with
      // the same schema, a slightly higher temperature and a short reminder.
      this.log.error("analyst_llm_retry", { reason: parsed.reason });
      const retry = await this.callPhoneLlmOnce(PHONE_SYSTEM_PROMPT, user, {
        temperature: 0.4,
        reminder: RETRY_REMINDER,
      });
      if (signal?.aborted) return fallback("aborted");
      if (!retry.ok) {
        this.log.error("analyst_llm_retry_failed", { reason: retry.reason });
        return fallback(retry.reason);
      }
      parsed = this.parseDecision(retry.content);
      if (!parsed.ok) {
        this.log.error("analyst_llm_retry_failed", { reason: parsed.reason });
        return fallback(parsed.reason);
      }
      this.log.info("analyst_llm_retry_fixed", { reason: "full_json_on_retry" });
    }
    const normalized = this.normalizePhoneDecision(parsed.decision, input);
    if (!normalized.ok) {
      this.log.error("analyst_llm_decision_rejected", { reason: normalized.reason, action: parsed.decision.action, targetId: parsed.decision.targetId });
      return fallback(normalized.reason);
    }
    return normalized.outcome;
  }

  /**
   * Picks one existing control for a fixed Trade-job step when the normal
   * label matcher could not find it. The LLM may only choose a registered
   * target and action; it never invents steps. One call, no retry loop.
   */
  async pickTradeControl(input: {
    goal: string;
    needTitle: string;
    needDescription: string;
    expectedAction: "TAP" | "TEXT_INPUT";
    text?: string;
    screen: string;
    targets: TargetBox[];
    history?: string[];
    operatorMessages?: string[];
  }): Promise<{ action: "TAP" | "TEXT_INPUT"; targetId: string; text?: string; reason: string } | null> {
    if (!this.configured) return null;
    if (input.targets.length === 0) return null;
    const system = `You help a fixed trading step find one existing control on a phone screen. You may ONLY pick one of the registered target ids and the requested action. Never invent targets or steps. Respond with ONLY a JSON object: {"action":"TAP"|"TEXT_INPUT","targetId":"<registered targetId>","text":"<text to type, only for TEXT_INPUT>","reason":"<12 words or fewer>"}`;
    const user = {
      scenario: "trade_control_picker",
      goal: input.goal,
      screen: input.screen,
      needTitle: input.needTitle,
      needDescription: input.needDescription,
      expectedAction: input.expectedAction,
      text: input.text ?? null,
      recentResults: input.history ?? [],
      operatorMessages: input.operatorMessages ?? [],
      targets: input.targets.map((target) => ({
        targetId: target.targetId,
        label: target.label ?? null,
        text: target.text ?? null,
        kind: target.kind ?? null,
        clickable: target.clickable !== false,
      })),
    };
    const result = await this.callLlm(system, user, undefined, { responseFormat: { type: "json_object" } });
    if (!result.ok) {
      this.log.warn("trade_control_pick_failed", { reason: result.reason, need: input.needTitle });
      return null;
    }
    const raw = extractJsonObject(result.content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const action = obj.action;
    const targetId = typeof obj.targetId === "string" ? obj.targetId.trim() : "";
    const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim().slice(0, 200) : input.needDescription;
    if (action !== input.expectedAction) return null;
    const target = input.targets.find((item) => item.targetId === targetId && item.clickable !== false);
    if (!target) return null;
    if (input.expectedAction === "TEXT_INPUT") {
      const text = input.text ?? (typeof obj.text === "string" ? obj.text.trim() : "");
      if (!text) return null;
      return { action: "TEXT_INPUT", targetId: target.targetId, text, reason };
    }
    return { action: "TAP", targetId: target.targetId, reason };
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
