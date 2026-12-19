import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SwarmEngine, type EngineTimings } from "../src/engine";
import { makeEmitter, silentLogger, waitFor } from "./helpers";

const FAST: Partial<EngineTimings> = {
  stepMs: 2,
  cycleGapMs: 5,
  tickMs: 30,
  targetWaitMs: 150,
  registerPollMs: 5,
  refreshWaitMs: 300,
  preDispatchMs: 2,
  postDispatchMs: 2,
};

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Engine: streamed analyst reply", () => {
  it("emits STREAM events with text pieces before the final PROPOSE", async () => {
    const decision = '{"action":"TAP","sizeUsd":0,"confidence":0.9,"targetId":"app_settings","reason":"Open Settings"}';
    const pieces = [decision.slice(0, 24), decision.slice(24, 52), decision.slice(52)];
    const enc = new TextEncoder();
    const stub = vi.fn(async () => {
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
    });
    vi.stubGlobal("fetch", stub);

    const dir = mkdtempSync(join(tmpdir(), "swarmview-stream-test-"));
    dirs.push(dir);
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      dataDir: dir,
      dryRun: true,
      llm: { baseUrl: "https://llm.test/v1", apiKey: "sk-test-0000", model: "cheap-model", timeoutMs: 1500 },
      goal: "Open Settings and turn on Wi-Fi",
      timings: FAST,
    });
    engine.registerTargets("web", {
      type: "REGISTER_TARGETS",
      source: "web",
      screen: "launcher",
      targets: [{ targetId: "app_settings", label: "Settings", kind: "app", clickable: true, x: 0.2, y: 0.3, w: 0.2, h: 0.1 }],
    });
    engine.handleCommand({ type: "START" });

    await waitFor(() => emitter.events.some((event) => event.action === "PROPOSE"), 4000, "propose after stream");
    const streamEvents = emitter.events.filter((event) => event.action === "STREAM");
    expect(streamEvents.length).toBeGreaterThanOrEqual(2);
    // First STREAM event is empty: the chat shows a "thinking" state before words.
    expect(streamEvents[0]?.payload.delta).toBe("");
    const streamedText = streamEvents.map((event) => String(event.payload.delta ?? "")).join("");
    // Only the readable reason is streamed; raw JSON never reaches the chat view.
    expect(streamedText).toBe("Open Settings");
    expect(streamedText).not.toContain("{");
    expect(streamEvents.every((event) => event.role === "analyst" && event.payload.streamId === streamEvents[0]?.payload.streamId)).toBe(true);
    const proposeSeq = emitter.events.find((event) => event.action === "PROPOSE")?.seq ?? 0;
    expect(streamEvents.every((event) => event.seq < proposeSeq)).toBe(true);
    engine.close();
  });
});
