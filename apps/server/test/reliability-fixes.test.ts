import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createSwarmServer, type SwarmServer } from "../src/server";
import {
  INITIAL_PHONE_STATE,
  findClickableContainerForLabel,
  isInsideAppPackage,
  planFromTargetLabels,
  resolveKnownPackage,
} from "../src/phone";
import { Analyst } from "../src/analyst";
import { newTradeRunState, planTradeStep } from "../src/tradeJob";
import { evaluateRisk, PHONE_RULES } from "../src/risk";
import { waitFor } from "./helpers";
import type { AgentEvent, Job, TargetBox } from "@swarmview/protocol";

const NO_LLM = { apiKey: "", baseUrl: "", model: "", timeoutMs: 2000 };
const TMP_DATA = path.join(os.tmpdir(), "swarmview-reliability-test");
const FAST_TIMINGS = {
  stepMs: 5,
  cycleGapMs: 15,
  tickMs: 50,
  targetWaitMs: 60,
  executeHoldMs: 10,
  bridgeTimeoutMs: 500,
};

let activeServer: SwarmServer | null = null;
const openSockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    ws.removeAllListeners();
    try { ws.close(); } catch {}
  }
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
});

describe("Fix 1: /health capabilities, uptime, and server identity", () => {
  it("exposes startedAt, uptimeMs, uptimeSec, pid, deviceDryRun, and capabilities on /health", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: true,
      paused: true,
      discoveryPort: null,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const res = await fetch(`http://127.0.0.1:${activeServer.port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.startedAt).toBe("string");
    expect(typeof body.uptimeMs).toBe("number");
    expect(typeof body.uptimeSec).toBe("number");
    expect(typeof body.pid).toBe("number");
    expect(body.deviceDryRun).toBeNull();
    expect(body.capabilities).toEqual({
      jobs: true,
      deviceDryRun: true,
      repeatGuard: true,
      launcherMapping: true,
    });

    const htmlRes = await fetch(`http://127.0.0.1:${activeServer.port}/status`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Device DRY_RUN");
    expect(html).toContain("SwarmView status");
  });
});

describe("Fix 2: Device DRY_RUN state and plain-English blockedReason", () => {
  it("reports live deviceDryRun on /health and stamps blockedReason on VETO and HOLD events", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: false,
      paused: true,
      discoveryPort: null,
      goal: "Turn on Wi-Fi",
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const events: AgentEvent[] = [];
    const device = new WebSocket(`ws://127.0.0.1:${activeServer.port}/stream?client=android`);
    openSockets.push(device);

    device.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.type === "HELLO") {
        device.send(JSON.stringify({
          type: "BRIDGE_HELLO",
          device: {
            model: "Nothing Phone (2)",
            androidVersion: "14",
            screenWidth: 1080,
            screenHeight: 2412,
            packageName: "com.nothing.launcher",
            dryRun: true,
            deviceDryRun: true,
            localStop: false,
            overlayReady: true,
          },
        }));
        device.send(JSON.stringify({
          type: "REGISTER_TARGETS",
          source: "android",
          screen: "com.android.settings",
          targets: [
            { targetId: "n_0_wifi", label: "Wi-Fi", kind: "toggle", checked: false, clickable: true, x: 0.1, y: 0.2, w: 0.8, h: 0.08 },
          ],
        }));
      } else if (frame.type === undefined && typeof frame.seq === "number") {
        events.push(frame as unknown as AgentEvent);
      }
    });

    await waitFor(() => activeServer!.engine.targetCounts.android === 1, 2000, "android targets");

    const h1 = (await (await fetch(`http://127.0.0.1:${activeServer.port}/health`)).json()) as Record<string, unknown>;
    expect(h1.deviceDryRun).toBe(true);

    device.send(JSON.stringify({ type: "START" }));
    await waitFor(() => events.some((e) => e.action === "VETO"), 3000, "risk veto");
    await waitFor(() => events.some((e) => e.action === "HOLD" && e.status === "blocked"), 3000, "blocked hold");

    const veto = events.find((e) => e.action === "VETO")!;
    expect(typeof veto.blockedReason).toBe("string");
    expect(veto.blockedReason!.toLowerCase()).toContain("device dry_run");

    const hold = events.find((e) => e.action === "HOLD" && e.status === "blocked")!;
    expect(typeof hold.blockedReason).toBe("string");
    expect(hold.blockedReason!.toLowerCase()).toContain("device dry_run");

    // Flip Device DRY_RUN OFF on the phone and confirm /health updates immediately.
    device.send(JSON.stringify({
      type: "BRIDGE_HELLO",
      device: {
        model: "Nothing Phone (2)",
        androidVersion: "14",
        screenWidth: 1080,
        screenHeight: 2412,
        packageName: "com.nothing.launcher",
        dryRun: false,
        deviceDryRun: false,
        localStop: false,
        overlayReady: true,
      },
    }));
    await waitFor(() => activeServer!.engine.androidDevice?.deviceDryRun === false, 2000, "deviceDryRun false");
    const h2 = (await (await fetch(`http://127.0.0.1:${activeServer!.port}/health`)).json()) as Record<string, unknown>;
    expect(h2.deviceDryRun).toBe(false);
  });
});

describe("Fix 3: Step budget reset & screen-fingerprint repeat-loop detector", () => {
  it("detects repeated executed TAPs on an unchanged screen, tries OPEN_APP fallback, stops cleanly, and resets on SET_GOAL", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: false,
      paused: true,
      discoveryPort: null,
      goal: "Open MetaTrader 5",
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const events: AgentEvent[] = [];
    const executes: Array<Record<string, unknown>> = [];
    const device = new WebSocket(`ws://127.0.0.1:${activeServer.port}/stream?client=android`);
    openSockets.push(device);

    const staticLauncherTargets = [
      { targetId: "n_0_textview", label: "MT5", text: "MT5", kind: "app", clickable: true, x: 0.2, y: 0.4, w: 0.15, h: 0.08 },
    ];

    device.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.type === "HELLO") {
        device.send(JSON.stringify({
          type: "BRIDGE_HELLO",
          device: {
            model: "Nothing Phone (2)",
            androidVersion: "14",
            screenWidth: 1080,
            screenHeight: 2412,
            packageName: "com.nothing.launcher",
            dryRun: false,
            deviceDryRun: false,
            localStop: false,
            overlayReady: true,
          },
        }));
        device.send(JSON.stringify({
          type: "REGISTER_TARGETS",
          source: "android",
          screen: "com.nothing.launcher",
          targets: staticLauncherTargets,
        }));
      } else if (frame.type === "BRIDGE_EXECUTE") {
        executes.push(frame);
        // ACK success, then re-send the EXACT same unchanged launcher targets (simulating a stuck tap!).
        device.send(JSON.stringify({
          type: "BRIDGE_ACK",
          signalId: frame.signalId,
          eventId: frame.eventId,
          seq: frame.seq,
          status: "OK",
        }));
        device.send(JSON.stringify({
          type: "REGISTER_TARGETS",
          source: "android",
          screen: "com.nothing.launcher",
          targets: staticLauncherTargets,
        }));
      } else if (frame.type === undefined && typeof frame.seq === "number") {
        events.push(frame as unknown as AgentEvent);
      }
    });

    await waitFor(() => activeServer!.engine.targetCounts.android === 1, 2000, "launcher registered");
    device.send(JSON.stringify({ type: "START" }));

    // Should try TAP, hit repeat limit, fall back to OPEN_APP, and then stop cleanly with a blocked HOLD (well before 24 steps!).
    await waitFor(
      () => events.some((e) => e.action === "HOLD" && e.status === "blocked"),
      3000,
      "blocked stop",
    );

    expect(executes.some((ex) => ex.action === "TAP")).toBe(true);
    expect(executes.some((ex) => ex.action === "OPEN_APP")).toBe(true);
    expect(executes.length).toBeLessThan(6);

    const stopHold = events.find((e) => e.action === "HOLD" && e.status === "blocked")!;
    expect(typeof stopHold.blockedReason).toBe("string");
    expect(stopHold.blockedReason!.length).toBeGreaterThan(10);

    // Starting a new goal must reset step budget and repeat detector cleanly.
    const countBefore = executes.length;
    device.send(JSON.stringify({ type: "SET_GOAL", value: "Open MetaTrader 5" }));
    await waitFor(() => executes.length > countBefore, 3000, "fresh run executes after SET_GOAL");
  });
});

describe("Fix 4: Nothing launcher mapping & MT5 demo-account guard", () => {
  it("maps visible app labels to known Android packages (trading + everyday apps) while keeping blockedApps guard", () => {
    expect(resolveKnownPackage("MT5")).toBe("net.metaquotes.metatrader5");
    expect(resolveKnownPackage("MetaTrader 5")).toBe("net.metaquotes.metatrader5");
    expect(resolveKnownPackage("TradingView")).toBe("com.tradingview.tradingviewapp");
    expect(resolveKnownPackage("WhatsApp")).toBe("com.whatsapp");
    expect(resolveKnownPackage("YouTube")).toBe("com.google.android.youtube");
    expect(resolveKnownPackage("Telegram")).toBe("org.telegram.messenger");
    expect(resolveKnownPackage("Chrome")).toBe("com.android.chrome");
    expect(resolveKnownPackage("Settings")).toBe("com.android.settings");
    expect(resolveKnownPackage("Gmail")).toBe("com.google.android.gm");
    expect(resolveKnownPackage("Google Maps")).toBe("com.google.android.apps.maps");
    expect(resolveKnownPackage("X")).toBe("com.twitter.android");
    expect(resolveKnownPackage("Play Store")).toBe("com.android.vending");
    expect(resolveKnownPackage("Unknown Random App")).toBeNull();

    const blockedEval = evaluateRisk(
      { signalId: "sig-blocked-store", scenario: "phone", action: "OPEN_APP", targetId: "com.android.vending", source: "analyst" },
      {
        now: Date.now(),
        killSwitch: false,
        dryRun: true,
        scenario: "phone",
        targets: [],
        androidBridgeConnected: false,
        androidDeviceDryRun: false,
        stepCount: 0,
        openPositions: 0,
        realizedDailyLossUsd: 0,
        lastTradeAt: null,
        marketPrice: 100,
        blockedApps: ["com.android.vending", "Wallet"],
      },
      PHONE_RULES,
    );
    expect(blockedEval.decision.approved).toBe(false);
    expect(blockedEval.decision.ruleKinds).toContain("FORBIDDEN_TARGET");
  });

  it("persists stepBudget and repeatLimit via /settings and reflects steps.budget on /health", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: true,
      paused: true,
      discoveryPort: null,
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const postRes = await fetch(`http://127.0.0.1:${activeServer.port}/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        llm: { provider: "nebius", baseUrl: null, model: null },
        blockedApps: ["com.android.vending", "Wallet"],
        fastMode: true,
        stepBudget: 36,
        repeatLimit: 4,
      }),
    });
    expect(postRes.status).toBe(200);
    const saved = (await postRes.json()) as { ok: boolean; settings: { stepBudget?: number; repeatLimit?: number } };
    expect(saved.ok).toBe(true);
    expect(saved.settings.stepBudget).toBe(36);
    expect(saved.settings.repeatLimit).toBe(4);

    const health = (await (await fetch(`http://127.0.0.1:${activeServer.port}/health`)).json()) as {
      steps?: { current: number; budget: number };
    };
    expect(health.steps).toEqual({ current: 0, budget: 36 });
  });

  it("matches non-clickable Nothing launcher TextView label to its clickable icon container", () => {
    const targets: TargetBox[] = [
      { targetId: "n_0_framelayout", label: "", kind: "other", clickable: true, x: 0.15, y: 0.30, w: 0.20, h: 0.14 },
      { targetId: "n_0_textview", label: "MT5", text: "MT5", kind: "app", clickable: false, x: 0.18, y: 0.42, w: 0.14, h: 0.04 },
    ];
    const container = findClickableContainerForLabel(targets, targets[1]!);
    expect(container?.targetId).toBe("n_0_framelayout");

    const plan = planFromTargetLabels({ goal: "Open MetaTrader 5", targets });
    expect(plan.kind).toBe("propose");
    if (plan.kind === "propose") {
      expect(plan.action).toBe("TAP");
      expect(plan.targetId).toBe("n_0_framelayout");
    }
  });

  it("falls back to OPEN_APP when a non-clickable launcher label has no clickable container", () => {
    const targets: TargetBox[] = [
      { targetId: "n_0_textview", label: "MT5", text: "MT5", kind: "app", clickable: false, x: 0.18, y: 0.42, w: 0.14, h: 0.04 },
    ];
    const plan = planFromTargetLabels({ goal: "Open MetaTrader 5", targets });
    expect(plan.kind).toBe("propose");
    if (plan.kind === "propose") {
      expect(plan.action).toBe("OPEN_APP");
      expect(plan.targetId).toBe("metatrader 5");
    }
  });

  it("preserves the MT5 demo-account guard on real/live accounts", () => {
    const job: Job = {
      id: "job-mt5-guard",
      name: "MT5 XAUUSD",
      goal: "Trade XAUUSD on MetaTrader 5",
      jobType: "trade",
      status: "running",
      stopType: "when_done",
      delaySeconds: 30,
      trade: {
        app: "MetaTrader 5",
        symbol: "XAUUSD",
        direction: "buy",
        lotSize: 0.01,
        stopLoss: 2,
        takeProfit: 3,
        maxOpenTrades: 1,
        cooldownSeconds: 60,
        onlyOpenWhenNone: true,
        maxTradesPerDay: 5,
        maxDailyLoss: 20,
      },
    };
    const targets: TargetBox[] = [
      { targetId: "n_0_hdr", label: "Headway-Real · Live Account", kind: "display", clickable: false, x: 0.05, y: 0.05, w: 0.9, h: 0.06 },
      { targetId: "n_1_trade", label: "Trade", kind: "nav", clickable: true, x: 0.4, y: 0.9, w: 0.2, h: 0.08 },
    ];
    const { plan } = planTradeStep({
      state: newTradeRunState(),
      job,
      targets,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
      vetoedTargets: new Set(),
    });
    expect(plan.kind).toBe("done");
    if (plan.kind === "done") {
      expect(plan.goalDone).toBe(false);
      expect(plan.reason.toLowerCase()).toContain("demo");
    }
  });

  it("recognizes real Nothing Phone MT5 Trade screen even with overlay packageName and taps n_9_menu_new_order (never OPEN_APP or n_5_trades)", () => {
    const job: Job = {
      id: "job-mt5-real-trace",
      name: "MT5 XAUUSD",
      goal: "Trade XAUUSD on MetaTrader 5",
      jobType: "trade",
      status: "running",
      stopType: "when_done",
      delaySeconds: 30,
      trade: {
        app: "MetaTrader 5",
        symbol: "XAUUSD",
        direction: "buy",
        lotSize: 0.01,
        stopLoss: 2,
        takeProfit: 3,
        maxOpenTrades: 1,
        cooldownSeconds: 60,
        onlyOpenWhenNone: true,
        maxTradesPerDay: 5,
        maxDailyLoss: 20,
      },
    };
    const realMt5Targets: TargetBox[] = [
      { targetId: "n_0_bottom_bar_quotes", label: "Quotes", kind: "nav", clickable: true, x: 0.0, y: 0.92, w: 0.2, h: 0.08 },
      { targetId: "n_1_bottom_bar_chart", label: "Charts", kind: "nav", clickable: true, x: 0.2, y: 0.92, w: 0.2, h: 0.08 },
      { targetId: "d_2_bottom_bar_trade", label: "Trade", kind: "display", clickable: false, x: 0.4, y: 0.92, w: 0.2, h: 0.08 },
      { targetId: "n_3_bottom_bar_history", label: "History", kind: "nav", clickable: true, x: 0.6, y: 0.92, w: 0.2, h: 0.08 },
      { targetId: "n_4_bottom_bar_chat", label: "Messages", kind: "nav", clickable: true, x: 0.8, y: 0.92, w: 0.2, h: 0.08 },
      { targetId: "n_5_trades", label: "Balance: · 26.68 · Equity:", kind: "other", clickable: true, x: 0.0, y: 0.12, w: 1.0, h: 0.12 },
      { targetId: "n_6_actionbar_back", label: "Navigate up", kind: "nav", clickable: true, x: 0.0, y: 0.04, w: 0.12, h: 0.06 },
      { targetId: "d_7_left_title", label: "Trade", kind: "display", clickable: false, x: 0.14, y: 0.04, w: 0.3, h: 0.06 },
      { targetId: "n_8_menu_history_sort", label: "Sort", kind: "button", clickable: true, x: 0.76, y: 0.04, w: 0.1, h: 0.06 },
      { targetId: "n_9_menu_new_order", label: "New Order", kind: "button", clickable: true, x: 0.88, y: 0.04, w: 0.1, h: 0.06 },
      { targetId: "d_10_textview", label: "26.68", kind: "display", clickable: false, x: 0.7, y: 0.14, w: 0.25, h: 0.04 },
      { targetId: "d_11_textview", label: "26.68", kind: "display", clickable: false, x: 0.7, y: 0.18, w: 0.25, h: 0.04 },
      { targetId: "d_12_margin_free_title", label: "Free margin:", kind: "display", clickable: false, x: 0.05, y: 0.22, w: 0.4, h: 0.04 },
    ];
    const { plan } = planTradeStep({
      state: newTradeRunState(),
      job,
      targets: realMt5Targets,
      source: "android",
      packageName: "com.swarmview.overlay",
      nowMs: Date.now(),
      vetoedTargets: new Set(),
    });
    expect(plan.kind).toBe("propose");
    if (plan.kind === "propose") {
      expect(plan.action).toBe("TAP");
      expect(plan.targetId).toBe("n_9_menu_new_order");
      expect(plan.targetId).not.toBe("n_5_trades");
    }
  });

  it("handles RESET_RUN by rotating runId, resetting seq and step count to 0, and preserving DRY_RUN", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: true,
      paused: true,
      discoveryPort: null,
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const before = (await (await fetch(`http://127.0.0.1:${activeServer.port}/health`)).json()) as {
      runId: string;
      seq: number;
      dryRun: boolean;
    };
    const ws = new WebSocket(`ws://127.0.0.1:${activeServer.port}/stream`);
    openSockets.push(ws);
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    await waitFor(() => frames.some((f) => f.type === "HELLO"), 2000, "hello");

    ws.send(JSON.stringify({ type: "SET_GOAL", value: "Open Settings" }));
    await waitFor(() => frames.some((f) => f.action === "HOLD"), 2000, "goal event");

    ws.send(JSON.stringify({ type: "RESET_RUN" }));
    await waitFor(() => frames.some((f) => f.type === "RUN_RESET"), 2000, "run reset frame");

    const after = (await (await fetch(`http://127.0.0.1:${activeServer.port}/health`)).json()) as {
      runId: string;
      seq: number;
      dryRun: boolean;
      steps?: { current: number; budget: number };
    };
    expect(after.runId).not.toBe(before.runId);
    expect(after.seq).toBeLessThanOrEqual(1);
    expect(after.steps?.current).toBe(0);
    expect(after.dryRun).toBe(true);
  });

  it("recognizes sub-packages like com.android.settings.intelligence as already inside Settings (no OPEN_APP bounce)", async () => {
    expect(isInsideAppPackage("com.android.settings", "settings")).toBe(true);
    expect(isInsideAppPackage("com.android.settings.intelligence", "settings")).toBe(true);
    expect(isInsideAppPackage("com.android.settings.intelligence", "com.android.settings")).toBe(true);
    expect(isInsideAppPackage("com.nothing.launcher", "settings")).toBe(false);

    const analyst = new Analyst(NO_LLM, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
    const outcome = await analyst.decidePhone(
      {
        goal: "Open Settings and turn on Wi-Fi",
        source: "android",
        packageName: "com.android.settings.intelligence",
        state: INITIAL_PHONE_STATE,
        targets: [
          { targetId: "n_0_back", label: "Navigate up", kind: "nav", clickable: true, x: 0.02, y: 0.04, w: 0.12, h: 0.07 },
          { targetId: "n_1_search_input", label: "Search query", kind: "input", clickable: true, x: 0.16, y: 0.04, w: 0.72, h: 0.07 },
        ],
        vetoedTargets: new Set(),
      },
      new AbortController().signal,
    );
    expect(outcome.type).toBe("hold");
  });

  it("catches a 2-screen bounce cycle (Screen A -> Screen B -> Screen A -> Screen B) and stops cleanly with HOLD + blockedReason", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: false,
      paused: true,
      goal: "Tap Wi-Fi",
      discoveryPort: null,
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const events: AgentEvent[] = [];
    const device = new WebSocket("ws://127.0.0.1:" + activeServer.port + "/stream?client=android");
    openSockets.push(device);

    const screenA: TargetBox[] = [
      { targetId: "n_0_wifi_btn", label: "Wi-Fi", kind: "nav", clickable: true, x: 0.1, y: 0.2, w: 0.8, h: 0.08 },
    ];
    const screenB: TargetBox[] = [
      { targetId: "n_1_wifi_sub", label: "Wi-Fi preferences", kind: "nav", clickable: true, x: 0.1, y: 0.35, w: 0.8, h: 0.08 },
    ];

    let execCount = 0;
    device.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.type === "HELLO") {
        device.send(JSON.stringify({
          type: "BRIDGE_HELLO",
          device: {
            model: "Nothing Phone",
            androidVersion: "15",
            screenWidth: 1080,
            screenHeight: 2400,
            packageName: "com.android.settings",
            dryRun: false,
            deviceDryRun: false,
            localStop: false,
            overlayReady: true,
          },
        }));
        device.send(JSON.stringify({ type: "REGISTER_TARGETS", source: "android", screen: "com.android.settings", targets: screenA }));
      } else if (frame.type === "BRIDGE_EXECUTE") {
        execCount += 1;
        device.send(JSON.stringify({ type: "BRIDGE_ACK", signalId: frame.signalId, eventId: frame.eventId, seq: frame.seq, status: "OK" }));
        const nextTargets = execCount % 2 === 1 ? screenB : screenA;
        const nextScreen = execCount % 2 === 1 ? "com.android.settings.sub" : "com.android.settings";
        device.send(JSON.stringify({ type: "REGISTER_TARGETS", source: "android", screen: nextScreen, targets: nextTargets }));
      } else if (frame.type === undefined && typeof frame.seq === "number") {
        events.push(frame as unknown as AgentEvent);
      }
    });

    await waitFor(() => activeServer!.engine.targetCounts.android === 1, 2000, "screenA registered");
    device.send(JSON.stringify({ type: "START" }));

    await waitFor(
      () => events.some((e) => e.action === "HOLD" && typeof e.blockedReason === "string" && e.blockedReason.toLowerCase().includes("bounced")),
      4000,
      "2-screen bounce HOLD",
    );
    const hold = events.find((e) => e.action === "HOLD" && e.blockedReason?.toLowerCase().includes("bounced"));
    expect(hold?.blockedReason).toMatch(/bounced/i);
  });

  it("does not auto-run the default Settings demo goal when a real phone connects without an explicit goal", async () => {
    activeServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: true,
      paused: false,
      discoveryPort: null,
      dataDir: TMP_DATA,
      llm: NO_LLM,
      timings: FAST_TIMINGS,
      logSink: () => {},
    });
    await waitFor(() => activeServer!.port !== 0, 2000, "server port");

    const bridge = new WebSocket("ws://127.0.0.1:" + activeServer.port + "/stream");
    openSockets.push(bridge);
    let hello = false;
    bridge.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { type?: string };
      if (frame.type === "HELLO") hello = true;
    });
    await waitFor(() => hello, 2000, "bridge hello");

    bridge.send(
      JSON.stringify({
        type: "BRIDGE_HELLO",
        device: { model: "Nothing Phone", androidVersion: "15", packageName: "com.nothing.launcher", screenWidth: 1080, screenHeight: 2400, dryRun: true },
      }),
    );

    let healthState: { paused: boolean; goal: string } = { paused: false, goal: "pending" };
    for (let i = 0; i < 40; i++) {
      const res = await fetch("http://127.0.0.1:" + activeServer!.port + "/health");
      healthState = (await res.json()) as { paused: boolean; goal: string };
      if (healthState.paused === true && healthState.goal === "") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(healthState.paused).toBe(true);
    expect(healthState.goal).toBe("");
  });
});
