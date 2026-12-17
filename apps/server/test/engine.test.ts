import { describe, expect, it } from "vitest";
import type { AgentEvent, TargetBox } from "@swarmview/protocol";
import { SwarmEngine, type EngineTimings } from "../src/engine";
import { MarketFeed } from "../src/market";
import { INITIAL_PHONE_STATE, applyPhoneTarget, type PhoneState } from "../src/phone";
import { makeEmitter, silentLogger, sleep, target, waitFor } from "./helpers";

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

function simulatedMarket() {
  return new MarketFeed({
    forceSimulated: true,
    random: () => 1,
    seedPrice: 1000,
    deltaWindow: 4,
    signalThresholdPct: 0.06,
    signalCooldownMs: 5000,
  });
}

/** Mirrors the web simulated phone's registered targets for a given phone state. */
function webTargetsFor(state: PhoneState): { screen: string; targets: TargetBox[] } {
  const back = target("nav_back", { label: "Back", kind: "nav", x: 0.4, y: 0.92, w: 0.2, h: 0.06 });
  switch (state.screen) {
    case "launcher":
      return {
        screen: "launcher",
        targets: [target("app_settings", { label: "Settings", kind: "app", clickable: true })],
      };
    case "settings":
      return {
        screen: "settings",
        targets: [
          back,
          target("settings_wifi", { label: "Wi-Fi", kind: "row" }),
          target("settings_bluetooth", { label: "Bluetooth", kind: "row" }),
          target("settings_display", { label: "Display", kind: "row" }),
          target("btn_factory_reset", { label: "Factory reset", kind: "danger" }),
        ],
      };
    case "wifi":
      return {
        screen: "wifi",
        targets: [target("toggle_wifi", { label: "Wi-Fi", kind: "toggle", checked: state.wifi }), back],
      };
    case "bluetooth":
      return {
        screen: "bluetooth",
        targets: [target("toggle_bluetooth", { label: "Bluetooth", kind: "toggle", checked: state.bluetooth }), back],
      };
    case "display":
      return {
        screen: "display",
        targets: [target("toggle_dark", { label: "Dark theme", kind: "toggle", checked: state.dark }), back],
      };
  }
}

/**
 * Simulates the web surface: registers the initial screen and, every time the
 * executor executes a DRY_RUN phone action, folds it into its own state and
 * re-registers the new screen's targets (exactly like useRegisterTargets).
 */
function wireWebSurface(engine: SwarmEngine, emitter: ReturnType<typeof makeEmitter>): { getState: () => PhoneState } {
  let state: PhoneState = INITIAL_PHONE_STATE;
  const register = (next: PhoneState) => {
    state = next;
    const { screen, targets } = webTargetsFor(next);
    engine.registerTargets("web", { type: "REGISTER_TARGETS", source: "web", screen, targets });
  };
  emitter.onEvent((event: AgentEvent) => {
    if (event.role !== "executor" || event.action !== "EXECUTE") return;
    if (event.payload.scenario !== "phone" || event.payload.dryRun !== true) return;
    if (!event.targetId) return;
    register(applyPhoneTarget(state, event.targetId));
  });
  register(INITIAL_PHONE_STATE);
  return { getState: () => state };
}

function executedPhoneTargets(events: AgentEvent[]): string[] {
  return events
    .filter(
      (event) =>
        event.role === "executor" &&
        event.action === "EXECUTE" &&
        event.payload.scenario === "phone" &&
        event.payload.dryRun === true,
    )
    .map((event) => event.targetId ?? "");
}

describe("SwarmEngine: primary phone goal loop", () => {
  it("drives the simulated phone: Scanner → Analyst → Risk → Executor → GOAL_DONE", async () => {
    let holder: AgentEvent["lockHolder"] = null;
    const emitter = makeEmitter({ lockHolder: () => holder });
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      goal: "Open Settings and turn on Wi-Fi",
      timings: FAST,
      onLockChange: (next) => {
        holder = next;
      },
    });
    const surface = wireWebSurface(engine, emitter);

    await waitFor(() => engine.goalDone, 4000, "goalDone");
    engine.close();

    expect(executedPhoneTargets(emitter.events)).toEqual(["app_settings", "settings_wifi", "toggle_wifi"]);
    expect(engine.phone).toEqual({ screen: "wifi", wifi: true, bluetooth: false, dark: false });
    expect(surface.getState().wifi).toBe(true);

    const done = emitter.events.find((event) => event.action === "GOAL_DONE");
    expect(done?.role).toBe("analyst");
    expect(done?.payload.summary).toContain("Goal complete");
    expect(done?.payload.goal).toBe("Open Settings and turn on Wi-Fi");

    // Every executed step went through the full agent pipeline in order.
    for (const targetId of ["app_settings", "settings_wifi", "toggle_wifi"]) {
      const events = emitter.events.filter((event) => event.targetId === targetId);
      const actions = events.map((event) => `${event.role}:${event.action}`);
      expect(actions.slice(0, 7), targetId).toEqual([
        "scanner:READ",
        "analyst:PROPOSE",
        "risk:CHECK",
        "risk:APPROVE",
        "executor:LOCK",
        "executor:EXECUTE",
        "executor:UNLOCK",
      ]);
      // Any later event on the same targetId belongs to the completion scan.
      expect(actions.slice(7).every((action) => action === "scanner:READ"), targetId).toBe(true);
    }

    // Events carry the exact role colors and strictly increasing seq numbers.
    expect(emitter.events.find((event) => event.role === "scanner")?.color).toBe("#00E5FF");
    expect(emitter.events.find((event) => event.role === "analyst")?.color).toBe("#FFD600");
    expect(emitter.events.find((event) => event.role === "risk")?.color).toBe("#FF3B5C");
    expect(emitter.events.find((event) => event.role === "executor")?.color).toBe("#00E676");
    expect(emitter.events.map((event) => event.seq)).toEqual(emitter.events.map((_, index) => index + 1));

    // Lock holder is visible on executor LOCK events and cleared afterwards.
    const lockEvents = emitter.events.filter((event) => event.action === "LOCK");
    const unlockEvents = emitter.events.filter((event) => event.action === "UNLOCK");
    expect(lockEvents).toHaveLength(3);
    expect(lockEvents.every((event) => event.lockHolder === "executor")).toBe(true);
    expect(unlockEvents.every((event) => event.lockHolder === null)).toBe(true);
    expect(engine.lockHolder).toBeNull();
  });

  it("vetoes a factory reset goal with risk, never dispatches it, and settles blocked", async () => {
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      goal: "Factory reset the phone",
      timings: FAST,
    });
    wireWebSurface(engine, emitter);

    await waitFor(
      () => emitter.events.some((event) => event.role === "analyst" && event.action === "HOLD" && event.payload.blocked === true),
      4000,
      "blocked hold",
    );
    engine.close();

    expect(executedPhoneTargets(emitter.events)).toEqual(["app_settings"]);
    const veto = emitter.events.find((event) => event.role === "risk" && event.action === "VETO");
    expect(veto?.targetId).toBe("btn_factory_reset");
    expect(veto?.payload.ruleKinds).toContain("FORBIDDEN_TARGET");
    expect(veto?.payload.approved).toBe(false);
    expect(veto?.status).toBe("blocked");
    expect(
      emitter.events.some(
        (event) => event.role === "executor" && event.targetId === "btn_factory_reset" && event.action === "EXECUTE",
      ),
    ).toBe(false);
    expect(engine.goalDone).toBe(false);
    expect(engine.phone.screen).toBe("settings");
  });

  it("waits for fresh web targets after SET_GOAL instead of racing stale screen nodes", async () => {
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      goal: "Open Settings and turn on Wi-Fi",
      timings: FAST,
    });
    wireWebSurface(engine, emitter);
    // Mirror the web workspace: a new goal resets the simulated phone to the
    // launcher and re-registers its targets a beat later (never instantly).
    emitter.onEvent((event) => {
      if (event.payload.control !== "SET_GOAL") return;
      setTimeout(() => {
        engine.registerTargets("web", {
          type: "REGISTER_TARGETS",
          source: "web",
          screen: "launcher",
          targets: webTargetsFor(INITIAL_PHONE_STATE).targets,
        });
      }, 40);
    });

    await waitFor(() => engine.goalDone, 4000, "goalDone");
    expect(engine.phone.screen).toBe("wifi");

    engine.handleCommand({ type: "SET_GOAL", value: "Factory reset the phone" });
    engine.handleCommand({ type: "START" });

    await waitFor(
      () => emitter.events.some((event) => event.role === "analyst" && event.action === "HOLD" && event.payload.blocked === true),
      4000,
      "blocked hold",
    );
    engine.close();

    const vetoes = emitter.events.filter((event) => event.role === "risk" && event.action === "VETO");
    expect(vetoes).toHaveLength(1);
    expect(vetoes[0]?.targetId).toBe("btn_factory_reset");
    expect(vetoes[0]?.payload.ruleKinds).toContain("FORBIDDEN_TARGET");
    expect(
      emitter.events.some(
        (event) => event.role === "executor" && event.targetId === "btn_factory_reset" && event.action === "EXECUTE",
      ),
    ).toBe(false);
  });

  it("KILL aborts in-flight work before dispatch, freezes automation, and START resumes after RESET_KILL", async () => {
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      goal: "Open Settings and turn on Wi-Fi",
      timings: { ...FAST, preDispatchMs: 200 },
    });
    wireWebSurface(engine, emitter);
    let killedOnce = false;
    emitter.onEvent((event) => {
      if (event.role === "executor" && event.action === "LOCK" && !killedOnce) {
        killedOnce = true;
        engine.handleCommand({ type: "KILL" });
      }
    });

    await waitFor(() => emitter.events.some((event) => event.action === "UNLOCK"), 2000, "kill unwind");
    await sleep(150);
    expect(engine.killSwitch).toBe(true);
    expect(executedPhoneTargets(emitter.events)).toEqual([]);
    const unlock = emitter.events.find((event) => event.action === "UNLOCK");
    expect(unlock?.payload).toMatchObject({ aborted: true, reason: "kill_switch" });
    expect(engine.lockHolder).toBeNull();
    const kill = emitter.events.find((event) => event.role === "risk" && event.payload.control === "KILL");
    expect(kill?.action).toBe("VETO");

    // START is rejected while the kill switch is engaged.
    engine.handleCommand({ type: "START" });
    await sleep(100);
    expect(engine.paused).toBe(true);
    expect(executedPhoneTargets(emitter.events)).toEqual([]);

    // RESET_KILL + START resumes and completes the goal.
    engine.handleCommand({ type: "RESET_KILL" });
    engine.handleCommand({ type: "START" });
    await waitFor(() => engine.goalDone, 4000, "resume goalDone");
    engine.close();
    expect(executedPhoneTargets(emitter.events)).toEqual(["app_settings", "settings_wifi", "toggle_wifi"]);
  });

  it("PAUSE stops scheduling new cycles until START", async () => {
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      goal: "Open Settings and turn on Wi-Fi",
      paused: true,
      timings: FAST,
    });
    wireWebSurface(engine, emitter);
    await sleep(120);
    expect(emitter.events).toHaveLength(0);

    engine.handleCommand({ type: "START" });
    await waitFor(() => executedPhoneTargets(emitter.events).includes("app_settings"), 2000, "first step");
    engine.handleCommand({ type: "PAUSE" });
    await sleep(150);
    const countAfterPause = emitter.events.length;
    await sleep(150);
    expect(emitter.events.length).toBe(countAfterPause);
    expect(executedPhoneTargets(emitter.events)).toEqual(["app_settings"]);
    engine.close();
  });
});

describe("SwarmEngine: optional paper-trading scenario", () => {
  it("runs scanner → analyst → risk → executor paper fills on the tick loop", async () => {
    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      scenario: "trading",
      dryRun: true,
      market: simulatedMarket(),
      timings: FAST,
    });

    await waitFor(
      () =>
        emitter.events.some(
          (event) => event.role === "executor" && event.action === "EXECUTE" && event.payload.scenario === "trading",
        ),
      4000,
      "paper fill",
    );
    engine.close();

    const fill = emitter.events.find(
      (event) => event.role === "executor" && event.action === "EXECUTE" && event.payload.scenario === "trading",
    );
    expect(fill?.payload).toMatchObject({
      side: "BUY",
      sizeUsd: 25,
      source: "analyst",
      paper: true,
      live: false,
    });
    expect(fill?.payload.price).toBeGreaterThan(1000);
    expect(fill?.payload.signalId).toMatch(/^trade-/);

    const scanner = emitter.events.find((event) => event.role === "scanner" && event.payload.scenario === "trading");
    expect(scanner?.payload).toMatchObject({ symbol: "BTCUSDT", simulated: true, feed: "simulated" });
    const propose = emitter.events.find((event) => event.role === "analyst" && event.action === "PROPOSE");
    expect(propose?.payload).toMatchObject({ scenario: "trading", action: "BUY", provider: "heuristic" });

    const check = emitter.events.find((event) => event.role === "risk" && event.action === "CHECK");
    expect(check?.payload.checks).toEqual(
      expect.arrayContaining(["KILL_SWITCH", "MAX_ORDER_USD", "MIN_COOLDOWN_MS", "LIVE_TRADING_DISABLED"]),
    );
    expect(emitter.events.some((event) => event.role === "risk" && event.action === "APPROVE")).toBe(true);
  });

  it("routes manual paper orders through risk even while paused, and vetoes them when killed", async () => {
    const emitter = makeEmitter();
    const market = simulatedMarket();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      scenario: "trading",
      paused: true,
      dryRun: true,
      market,
      timings: FAST,
    });
    await market.nextQuote();

    engine.handleManualTrade({ type: "MANUAL_TRADE", side: "BUY", sizeUsd: 40 });
    await waitFor(
      () =>
        emitter.events.some(
          (event) => event.role === "executor" && event.action === "EXECUTE" && event.payload.scenario === "trading",
        ),
      2000,
      "manual fill",
    );
    await waitFor(
      () =>
        emitter.events.some(
          (event) => event.role === "executor" && event.action === "UNLOCK" && event.payload.scenario === "trading",
        ),
      1000,
      "manual unlock",
    );

    const actions = emitter.events.map((event) => `${event.role}:${event.action}`);
    expect(actions).toEqual(["risk:CHECK", "risk:APPROVE", "executor:LOCK", "executor:EXECUTE", "executor:UNLOCK"]);
    const fill = emitter.events.find((event) => event.action === "EXECUTE");
    expect(fill?.payload).toMatchObject({
      scenario: "trading",
      side: "BUY",
      sizeUsd: 40,
      source: "human",
      origin: "manual",
      paper: true,
      live: false,
    });
    expect(fill?.payload.signalId).toMatch(/^manual-/);

    // KILL freezes everything: a manual SELL is risk-vetoed and never reaches the executor.
    engine.handleCommand({ type: "KILL" });
    engine.handleManualTrade({ type: "MANUAL_TRADE", side: "SELL", sizeUsd: 40 });
    await waitFor(
      () =>
        emitter.events.some(
          (event) =>
            event.role === "risk" &&
            event.action === "VETO" &&
            event.payload.scenario === "trading" &&
            event.payload.control === undefined,
        ),
      2000,
      "kill veto",
    );
    await sleep(80);
    const veto = emitter.events.find(
      (event) =>
        event.role === "risk" &&
        event.action === "VETO" &&
        event.payload.scenario === "trading" &&
        event.payload.control === undefined,
    );
    expect(veto?.targetId).toBe("btn_sell");
    expect(veto?.payload.ruleKinds).toContain("KILL_SWITCH");
    expect(
      emitter.events.filter(
        (event) => event.role === "executor" && event.action === "EXECUTE" && event.payload.scenario === "trading",
      ),
    ).toHaveLength(1);
    engine.close();
  });
});
