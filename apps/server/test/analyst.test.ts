import { describe, expect, it, vi } from "vitest";
import { Analyst, extractJsonObject, extractStreamingReason, type LlmConfig, type PhoneAnalystInput, type TradingAnalystInput } from "../src/analyst";
import { INITIAL_PHONE_STATE, extractAppNameFromGoal } from "../src/phone";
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

  it("derives app names from goals and normalizes generic OPEN_APP requests", async () => {
    expect(extractAppNameFromGoal("Open WhatsApp and send a message")).toBe("whatsapp");
    expect(extractAppNameFromGoal("Launch the Notes app")).toBe("notes");
    expect(extractAppNameFromGoal("Open the App Drawer")).toBeNull();
    expect(extractAppNameFromGoal("Turn on Wi-Fi")).toBeNull();

    // Heuristic: an app not on screen becomes OPEN_APP with the app name.
    const heuristic = new Analyst(noLlm, captureLogger().log);
    const plan = await heuristic.decidePhone({
      goal: "Open Notes app",
      state: INITIAL_PHONE_STATE,
      targets: [target("n_0_home", { label: "Home" })],
      vetoedTargets: new Set<string>(),
      source: "android",
    });
    expect(plan).toMatchObject({ type: "propose", provider: "heuristic" });
    if (plan.type === "propose") {
      expect(plan.decision).toMatchObject({ action: "OPEN_APP", targetId: "notes" });
    }

    // LLM: a generic "open_app" targetId is replaced with the app name from the goal.
    const fetcher = vi.fn(async () =>
      chatResponse('{"action":"OPEN_APP","sizeUsd":0,"confidence":0.9,"targetId":"open_app","reason":"Launch WhatsApp"}'),
    );
    const llm = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await llm.decidePhone({
      goal: "Open WhatsApp and send a message",
      state: INITIAL_PHONE_STATE,
      targets: [target("n_0_home", { label: "Home" })],
      vetoedTargets: new Set<string>(),
      source: "android",
    });
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.decision).toMatchObject({ action: "OPEN_APP", targetId: "whatsapp" });
    }
  });

  it("carries a swipe direction for SCROLL goals (home pages, drawer, notifications)", async () => {
    const analyst = new Analyst(noLlm, captureLogger().log);
    const scroll = async (goal: string) => {
      const outcome = await analyst.decidePhone({
        goal,
        state: INITIAL_PHONE_STATE,
        targets: [target("n_0_home", { label: "Home" })],
        vetoedTargets: new Set<string>(),
        source: "android",
      });
      expect(outcome.type).toBe("propose");
      return outcome.type === "propose" ? outcome.decision : null;
    };
    expect(await scroll("Swipe left to the next home page")).toMatchObject({ action: "SCROLL", direction: "left" });
    expect(await scroll("Swipe right to the previous page")).toMatchObject({ action: "SCROLL", direction: "right" });
    expect(await scroll("Swipe down to open notifications")).toMatchObject({ action: "SCROLL", direction: "down" });
    expect(await scroll("Scroll down the settings list")).toMatchObject({ action: "SCROLL", direction: "up" });
  });

  it("accepts the model's TEXT_INPUT on the web simulator too", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse(
        '{"action":"TEXT_INPUT","text":"hello","sizeUsd":0,"confidence":0.92,"targetId":"input_chat_message","reason":"Type hello in the message field"}',
      ),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone({
      goal: "Open WhatsApp and send a message hello",
      state: { ...INITIAL_PHONE_STATE, screen: "chat" },
      targets: [
        target("input_chat_message", { label: "Message field", kind: "input", text: "Type a message..." }),
        target("btn_send_chat", { label: "Send message", kind: "button" }),
      ],
      vetoedTargets: new Set<string>(),
      source: "web",
    });
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("llm");
      expect(outcome.decision).toMatchObject({
        action: "TEXT_INPUT",
        targetId: "input_chat_message",
        text: "hello",
      });
    }
  });

  it("holds when the model's TEXT_INPUT has no text, and the web heuristic types then sends", async () => {
    const fetcher = vi.fn(async () =>
      chatResponse(
        '{"action":"TEXT_INPUT","text":"","sizeUsd":0,"confidence":0.9,"targetId":"input_chat_message","reason":"Type"}',
      ),
    );
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone({
      goal: "Open WhatsApp and send a message hello",
      state: { ...INITIAL_PHONE_STATE, screen: "chat" },
      targets: [
        target("input_chat_message", { label: "Message field", kind: "input" }),
        target("btn_send_chat", { label: "Send message", kind: "button" }),
      ],
      vetoedTargets: new Set<string>(),
      source: "web",
    });
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") {
      expect(outcome.provider).toBe("heuristic");
      expect(outcome.decision).toMatchObject({ action: "TEXT_INPUT", targetId: "input_chat_message", text: "hello" });
    }
  });
});

function sseResponse(pieces: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`));
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("Analyst: streaming", () => {
  const decision = '{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"app_settings","reason":"Open Settings"}';

  it("streams SSE deltas and still returns the parsed decision", async () => {
    const pieces = [decision.slice(0, 20), decision.slice(20, 45), decision.slice(45)];
    const fetcher = vi.fn(async () => sseResponse(pieces));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const deltas: string[] = [];
    const outcome = await analyst.decidePhone(phoneInput(), undefined, (delta) => deltas.push(delta));
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "app_settings" });
    expect(deltas).toEqual(pieces);
    const init = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body)).stream).toBe(true);
  });

  it("falls back to the non-streaming endpoint when streaming fails", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error("stream broke"))
      .mockResolvedValueOnce(chatResponse(decision));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const deltas: string[] = [];
    const outcome = await analyst.decidePhone(phoneInput(), undefined, (delta) => deltas.push(delta));
    expect(outcome.type).toBe("propose");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const secondInit = (fetcher.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(secondInit.body)).stream).toBeUndefined();
  });

  it("handles endpoints that ignore stream:true and return plain JSON", async () => {
    const fetcher = vi.fn(async () => chatResponse(decision));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const deltas: string[] = [];
    const outcome = await analyst.decidePhone(phoneInput(), undefined, (delta) => deltas.push(delta));
    expect(outcome.type).toBe("propose");
    expect(deltas).toEqual([decision]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("Analyst: stub object before full decision", () => {
  it("skips an incomplete leading JSON object and uses the valid decision", async () => {
    const full = '{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"app_settings","reason":"Open Settings"}';
    const content = `{"action":"TAP"}\n${full}`;
    const fetcher = vi.fn(async () => chatResponse(content));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    if (outcome.type === "propose") expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "app_settings" });
  });
});

describe("extractStreamingReason", () => {
  it("returns nothing before the reason key appears", () => {
    expect(extractStreamingReason("")).toBe("");
    expect(extractStreamingReason('{"action":"TAP","sizeUsd":0')).toBe("");
    expect(extractStreamingReason('{"action":"TAP","reason":')).toBe("");
    expect(extractStreamingReason('{"action":"TAP","reason":"')).toBe("");
  });

  it("extracts the partial reason text as it streams", () => {
    expect(extractStreamingReason('{"action":"TAP","reason":"Open Set')).toBe("Open Set");
    expect(extractStreamingReason('{"action":"TAP","reason":"Open Settings to check Wi-Fi"}')).toBe("Open Settings to check Wi-Fi");
  });

  it("decodes escapes and ignores an incomplete trailing escape", () => {
    expect(extractStreamingReason(String.raw`{"reason":"Tap \"Wi-Fi\" now`)).toBe('Tap "Wi-Fi" now');
    expect(extractStreamingReason(String.raw`{"reason":"Line one\nline two`)).toBe("Line one line two");
    expect(extractStreamingReason('{"reason":"Open' + "\\")).toBe("Open");
    expect(extractStreamingReason(String.raw`{"reason":"A\u0026B"}`)).toBe("A&B");
  });

  it("uses the last reason key when the model emits more than one object", () => {
    expect(extractStreamingReason('{"reason":"stub"}{"action":"TAP","reason":"Real reason"}')).toBe("Real reason");
  });
});

describe("Analyst: retry on a stub reply", () => {
  const full = '{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"app_settings","reason":"Open Settings"}';

  it("retries once with a schema reminder and uses the full decision", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(chatResponse('{"action":"TAP"}'))
      .mockResolvedValueOnce(chatResponse(full));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.type).toBe("propose");
    expect(outcome.provider).toBe("llm");
    if (outcome.type === "propose") expect(outcome.decision).toMatchObject({ action: "TAP", targetId: "app_settings" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const retryInit = (fetcher.mock.calls[1] as unknown as [string, RequestInit])[1];
    const retryBody = JSON.parse(String(retryInit.body)) as { messages: Array<{ role: string; content: string }> };
    expect(retryBody.messages.length).toBe(3);
    expect(retryBody.messages[2]?.content).toMatch(/full JSON object/i);
    expect((retryBody as { response_format?: { type?: string } }).response_format?.type).toBe("json_schema");
    expect((retryBody as { temperature?: number }).temperature).toBe(0.4);
  });

  it("falls back to the heuristic when the retry also fails", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(chatResponse('{"action":"TAP"}'))
      .mockResolvedValueOnce(chatResponse('{"action":"TAP"}'));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(outcome.provider).toBe("heuristic");
    expect(outcome.fallbackReason).toBe("schema_invalid");
    expect(outcome.type).toBe("propose");
  });

  it("does not retry when the first reply is already valid", async () => {
    const fetcher = vi.fn(async () => chatResponse(full));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.provider).toBe("llm");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("Analyst: schema response format", () => {
  const full = '{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"app_settings","reason":"Open Settings"}';
  type RequestBody = {
    response_format?: { type?: string; json_schema?: { name?: string; schema?: { required?: string[]; additionalProperties?: boolean } } };
    stream?: boolean;
    temperature?: number;
    messages: Array<{ role: string; content: string }>;
  };
  const bodyOf = (fetcher: ReturnType<typeof vi.fn>, index: number): RequestBody =>
    JSON.parse(String((fetcher.mock.calls[index] as unknown as [string, RequestInit])[1].body)) as RequestBody;
  const rejected = (): Response =>
    new Response(JSON.stringify({ error: { message: "response_format json_schema is not supported" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });

  it("sends json_schema on the first streaming call", async () => {
    const fetcher = vi.fn(async () => sseResponse([full]));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput(), undefined, () => {});
    expect(outcome.provider).toBe("llm");
    const body = bodyOf(fetcher, 0);
    expect(body.stream).toBe(true);
    expect(body.response_format?.type).toBe("json_schema");
    expect(body.response_format?.json_schema?.name).toBe("phone_decision");
    expect(body.response_format?.json_schema?.schema?.required).toEqual(["action", "sizeUsd", "confidence", "targetId", "reason"]);
    expect(body.response_format?.json_schema?.schema?.additionalProperties).toBe(false);
  });

  it("falls back to json_object when the endpoint rejects the schema, then remembers it", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(rejected())
      .mockResolvedValueOnce(chatResponse(full))
      .mockResolvedValueOnce(chatResponse(full));
    const logger = captureLogger();
    const analyst = new Analyst(llmConfig, logger.log, fetcher as unknown as typeof fetch);
    const first = await analyst.decidePhone(phoneInput());
    expect(first.provider).toBe("llm");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetcher, 0).response_format?.type).toBe("json_schema");
    expect(bodyOf(fetcher, 1).response_format?.type).toBe("json_object");
    const messages = logger.entries.map((entry) => entry.msg);
    expect(messages).toContain("analyst_schema_rejected");
    expect(messages).toContain("analyst_schema_fallback");

    const second = await analyst.decidePhone(phoneInput());
    expect(second.provider).toBe("llm");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(bodyOf(fetcher, 2).response_format?.type).toBe("json_object");
  });

  it("uses json_object again when the schema is rejected during the retry", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(chatResponse('{"action":"TAP"}'))
      .mockResolvedValueOnce(rejected())
      .mockResolvedValueOnce(chatResponse(full));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.provider).toBe("llm");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(bodyOf(fetcher, 1).response_format?.type).toBe("json_schema");
    expect(bodyOf(fetcher, 2).response_format?.type).toBe("json_object");
    const retryBody = bodyOf(fetcher, 2);
    expect(retryBody.messages.length).toBe(3);
    expect(retryBody.temperature).toBe(0.4);
  });

  it("falls back to the heuristic when json_object mode also fails", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(rejected()).mockResolvedValueOnce(rejected());
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.provider).toBe("heuristic");
    expect(outcome.fallbackReason).toBe("http_400");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not retry as a schema problem on auth or rate-limit errors", async () => {
    const fetcher = vi.fn(async () => chatResponse("", 401));
    const analyst = new Analyst(llmConfig, captureLogger().log, fetcher as unknown as typeof fetch);
    const outcome = await analyst.decidePhone(phoneInput());
    expect(outcome.provider).toBe("heuristic");
    expect(outcome.fallbackReason).toBe("http_401");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
