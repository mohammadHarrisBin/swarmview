import { describe, expect, it, vi } from "vitest";
import { Analyst, extractJsonObject, type LlmConfig, type PhoneAnalystInput, type TradingAnalystInput } from "../src/analyst";
import { INITIAL_PHONE_STATE } from "../src/phone";
import { target, captureLogger } from "./helpers";

const llmConfig: LlmConfig = {
  baseUrl: "https://llm.test/v1",
  apiKey: "test-key",
  model: "test-model",
  timeoutMs: 1000,
};

const noLlm: LlmConfig = { baseUrl: null, apiKey: null, model: null, timeoutMs: 1000 };

function chatResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function phoneInput(overrides: Partial<PhoneAnalystInput> = {}): PhoneAnalystInput {
  return {
    goal: "Open Settings and turn on Wi-Fi",
    state: INITIAL_PHONE_STATE,
    targets: [target("app_settings", { label: "Settings", kind: "app" })],
    vetoedTargets: new Set(),
    source: "web",
    ...overrides,
  };
}

function tradingInput(): TradingAnalystInput {
  return {
    goal: "Paper trade BTC momentum",
    quote: {
      symbol: "BTCUSDT",
      price: 96_000,
      deltaPct: 0.2,
      history: [95_800, 95_900, 96_000],
      feed: "simulated",
      simulated: true,
      tick: 3,
      signal: null,
    },
    signal: { direction: "BUY", deltaPct: 0.2, magnitude: 0.2 },
    openPositions: 0,
    stepCount: 0,
    maxOrderUsd: 100,
    maxOpenPositions: 3,
  };
}

describe("extractJsonObject", () => {
  it("parses plain JSON, fenced JSON and JSON embedded in prose", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonObject('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(extractJsonObject('Sure! {"a":3} hope that helps')).toEqual({ a: 3 });
    expect(extractJsonObject("not json at all")).toBeNull();
  });
});

describe("Analyst: phone heuristic", () => {
  it("plans from the deterministic model when no LLM is configured", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    expect(analyst.configured).toBe(false);
    expect(analyst.driver).toBe("heuristic");
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type !== "propose") return;
    expect(outcome.provider).toBe("heuristic");
    expect(outcome.model).toBeNull();
    expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "app_settings", sizeUsd: 0 });
  });

  it("reports done without calling the LLM when the goal is already satisfied", async () => {
    const fetcher = vi.fn();
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const goalInput = phoneInput({
      goal: "Turn on Wi-Fi",
      state: { screen: "wifi", wifi: true, bluetooth: false, dark: false },
      targets: [target("toggle_wifi", { label: "Wi-Fi", kind: "toggle", checked: true })],
    });
    const outcome = await analyst.decidePhone(goalInput, new AbortController().signal);
    expect(outcome.type).toBe("done");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a blocked hold when the goal was vetoed", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    const outcome = await analyst.decidePhone(
      phoneInput({
        goal: "Factory reset the phone",
        state: { screen: "settings", wifi: false, bluetooth: false, dark: false },
        targets: [target("btn_factory_reset", { label: "Factory reset", kind: "danger" })],
        vetoedTargets: new Set(["btn_factory_reset"]),
      }),
    );
    expect(outcome).toMatchObject({ type: "hold", blocked: true });
  });

  it("uses the generic label planner for Android targets", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    const outcome = await analyst.decidePhone({
      goal: "Turn on Wi-Fi",
      state: INITIAL_PHONE_STATE,
      targets: [target("n_2", { label: "Wi-Fi", kind: "toggle", checked: false, clickable: true })],
      vetoedTargets: new Set(),
      source: "android",
      packageName: "com.android.settings",
    });
    expect(outcome).toMatchObject({ type: "propose", provider: "heuristic" });
    if (outcome.type === "propose") {
      expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "n_2" });
    }
  });

  it("supports SCROLL / BACK / TEXT_INPUT through the heuristic on Android", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    const base = {
      state: INITIAL_PHONE_STATE,
      vetoedTargets: new Set<string>(),
      source: "android" as const,
    };
    const scroll = await analyst.decidePhone({
      ...base,
      goal: "scroll down",
      targets: [target("feed_1", { label: "Messages list" })],
    });
    expect(scroll.type === "propose" && scroll.decision.action).toBe("SCROLL");

    const input = await analyst.decidePhone({
      ...base,
      goal: 'search for "coffee"',
      targets: [target("search_box", { label: "Search", kind: "input", clickable: true })],
    });
    expect(input.type === "propose" && input.decision).toMatchObject({
      action: "TEXT_INPUT",
      targetId: "search_box",
      text: "coffee",
    });
  });
});

describe("Analyst: phone LLM", () => {
  it("accepts a valid LLM decision and reports provider/model", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('```json\n{"action":"TAP","sizeUsd":0,"confidence":0.91,"targetId":"app_settings","reason":"Open Settings"}\n```'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("llm");
      expect(outcome.model).toBe("test-model");
      expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "app_settings", confidence: 0.91 });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://llm.test/v1/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
  });

  it("rejects an invented target and falls back with a structured error", async () => {
    const { log, entries } = captureLogger();
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"ghost","reason":"Tap ghost"}'),
    );
    const analyst = new Analyst(llmConfig, log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("heuristic");
      expect(outcome.fallbackReason).toBe("unknown_target");
      expect(outcome.decision.targetId).toBe("app_settings");
      expect(outcome.model).toBeNull();
    }
    expect(entries.some((entry) => entry.level === "error" && entry.msg === "analyst_llm_decision_rejected")).toBe(true);
  });

  it("falls back on malformed JSON, HTTP errors, network failures and timeouts", async () => {
    const cases: Array<{ name: string; fetcher: () => Promise<Response>; reason: string }> = [
      { name: "garbage", fetcher: async () => chatResponse("I think you should tap Settings"), reason: "invalid_json" },
      {
        name: "http_500",
        fetcher: async () => chatResponse("oops", 500),
        reason: "http_500",
      },
      {
        name: "network",
        fetcher: async () => {
          throw new Error("socket hang up");
        },
        reason: "network_error",
      },
      {
        name: "timeout",
        fetcher: async () => {
          const error = new Error("The operation was aborted due to timeout");
          error.name = "TimeoutError";
          throw error;
        },
        reason: "timeout",
      },
    ];
    for (const testCase of cases) {
      const { log, entries } = captureLogger();
      const analyst = new Analyst(llmConfig, log, testCase.fetcher as unknown as typeof fetch);
      const outcome = await analyst.decidePhone(phoneInput());
      expect(outcome.type, testCase.name).toBe("propose");
      if (outcome.type === "propose") {
        expect(outcome.provider, testCase.name).toBe("heuristic");
        expect(outcome.fallbackReason, testCase.name).toBe(testCase.reason);
      }
      expect(entries.some((entry) => entry.level === "error"), testCase.name).toBe(true);
    }
  });

  it("rejects actions that are not supported on the simulated phone and falls back", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"SCROLL","sizeUsd":0,"confidence":0.8,"targetId":"system_scroll","reason":"Scroll"}'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("heuristic");
      expect(outcome.fallbackReason).toBe("unsupported_on_simulated_phone");
    }
  });

  it("returns an LLM done decision as completion", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"DONE","sizeUsd":0,"confidence":0.99,"targetId":"none","reason":"Goal already complete"}'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome).toMatchObject({ type: "done", provider: "llm", model: "test-model" });
  });
});

describe("Analyst: optional paper trading", () => {
  it("heuristic proposes BUY/SELL from the momentum signal", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    const buy = await analyst.decideTrading(tradingInput());
    expect(buy.type).toBe("propose");
    if (buy.type === "propose") {
      expect(buy.decision).toMatchObject({ action: "BUY", targetId: "btn_buy", sizeUsd: 25 });
    }
    const sell = await analyst.decideTrading({
      ...tradingInput(),
      signal: { direction: "SELL", deltaPct: -0.3, magnitude: 0.3 },
    });
    expect(sell.type === "propose" && sell.decision.targetId).toBe("btn_sell");
  });

  it("passes an LLM HOLD through", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"HOLD","sizeUsd":0,"confidence":0.6,"targetId":"none","reason":"Chop, no edge"}'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decideTrading(tradingInput());
    expect(outcome).toMatchObject({ type: "hold", provider: "llm", reason: "Chop, no edge" });
  });

  it("validates the target/action pairing and falls back on mismatch", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"BUY","sizeUsd":20,"confidence":0.8,"targetId":"btn_sell","reason":"Buy"}'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decideTrading(tradingInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("heuristic");
      expect(outcome.fallbackReason).toBe("target_action_mismatch");
    }
  });

  it("accepts an LLM BUY with the right target", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"SELL","sizeUsd":40,"confidence":0.77,"targetId":"btn_sell","reason":"Momentum fading"}'),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decideTrading(tradingInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("llm");
      expect(outcome.decision).toMatchObject({ action: "SELL", sizeUsd: 40, confidence: 0.77 });
    }
  });
});
