import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobSchema, type AgentEvent, type Job, type TargetBox, type TradeConfig } from "@swarmview/protocol";
import { SwarmEngine, type EngineTimings } from "../src/engine";
import { INITIAL_PHONE_STATE, applyPhoneTarget, resetPhoneForGoal, type PhoneState } from "../src/phone";
import { newTradeRunState, parseTradeMessage, planTradeStep, type TradeRunState } from "../src/tradeJob";
import { createSwarmServer, type SwarmServer } from "../src/server";
import { makeEmitter, silentLogger, target, waitFor } from "./helpers";

const dirs: string[] = [];
const engines: SwarmEngine[] = [];
const servers: SwarmServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-trade-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NO_LLM = { baseUrl: null, apiKey: null, model: null, timeoutMs: 1000 };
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

const TRADE: TradeConfig = {
  app: "MetaTrader 5",
  symbol: "XAUUSD",
  direction: "buy",
  lotSize: 0.01,
  stopLoss: 2,
  takeProfit: 3,
  maxOpenTrades: 1,
  cooldownSeconds: 0,
  onlyOpenWhenNone: true,
};

function tradeJob(overrides: Partial<Job> = {}, trade: Partial<TradeConfig> = {}): Job {
  return {
    id: "job-trade",
    name: "Gold buy",
    goal: "Trade XAUUSD on MetaTrader 5",
    jobType: "trade",
    trade: { ...TRADE, ...trade },
    agentId: "analyst",
    delaySeconds: 5,
    stopType: "never",
    ...overrides,
  };
}

/** Mirrors the web simulator's MetaTrader 5 screen targets. */
function targetsForMt5(state: PhoneState): { screen: string; targets: TargetBox[] } {
  const back = target("nav_back", { label: "Back", kind: "nav", x: 0.4, y: 0.92, w: 0.2, h: 0.06 });
  if (state.screen === "launcher") {
    return {
      screen: "launcher",
      targets: [target("app_mt5", { label: "MetaTrader 5", kind: "app", clickable: true, x: 0.1, y: 0.3, w: 0.2, h: 0.14 })],
    };
  }
  if (state.screen !== "mt5") return { screen: state.screen, targets: [] };
  const positions = state.mt5Positions ?? [];
  const line =
    positions.length === 0
      ? "Open positions: 0"
      : `Open positions: ${positions.length} · ${positions
          .map((p) => `${p.symbol} ${p.side} ${p.lot.toFixed(2)} SL ${p.sl.toFixed(2)} TP ${p.tp.toFixed(2)}`)
          .join(" · ")}`;
  const base: TargetBox[] = [
    target("mt5_positions", { label: "Positions", kind: "display", clickable: false, text: line }),
  ];
  if (state.mt5ConfirmOpen) {
    return {
      screen: "mt5",
      targets: [
        target("mt5_confirm", { label: "Confirm", kind: "button", text: `Confirm ${state.mt5PendingSide ?? "Buy"}` }),
        target("mt5_cancel", { label: "Cancel", kind: "button" }),
        ...base,
      ],
    };
  }
  if (state.mt5TicketOpen) {
    return {
      screen: "mt5",
      targets: [
        target("mt5_volume", { label: "Volume", kind: "input", text: `Volume ${state.mt5Volume || "0.01"}` }),
        target("mt5_stop_loss", { label: "Stop Loss", kind: "input", text: `Stop Loss ${state.mt5Sl || "—"}` }),
        target("mt5_take_profit", { label: "Take Profit", kind: "input", text: `Take Profit ${state.mt5Tp || "—"}` }),
        target("mt5_buy", { label: "Buy", kind: "button", text: "Buy" }),
        target("mt5_sell", { label: "Sell", kind: "button", text: "Sell" }),
        target("mt5_cancel", { label: "Cancel", kind: "button" }),
        ...base,
      ],
    };
  }
  return {
    screen: "mt5",
    targets: [target("mt5_new_order", { label: "New Order", kind: "button", text: "New Order Open the order ticket" }), ...base],
  };
}

function executedPhoneTargets(events: AgentEvent[]): string[] {
  return events
    .filter(
      (event) =>
        event.role === "executor" &&
        event.action === "EXECUTE" &&
        event.payload.scenario === "phone" &&
        event.payload.dryRun === true &&
        event.targetId,
    )
    .map((event) => event.targetId as string);
}

function wireMt5Surface(
  engine: SwarmEngine,
  emitter: ReturnType<typeof makeEmitter>,
  options: { missingNewOrder?: boolean } = {},
): void {
  let state: PhoneState = { ...INITIAL_PHONE_STATE, mt5Positions: [] };
  const register = (next: PhoneState) => {
    state = next;
    let { screen, targets } = targetsForMt5(next);
    if (options.missingNewOrder && screen === "mt5" && targets.some((t) => t.targetId === "mt5_new_order")) {
      targets = targets.filter((t) => t.targetId !== "mt5_new_order");
    }
    engine.registerTargets("web", { type: "REGISTER_TARGETS", source: "web", screen, targets });
  };
  emitter.onEvent((event: AgentEvent) => {
    const control = event.payload?.control;
    if (control === "SET_GOAL" || (control === "SET_SCENARIO" && event.payload.scenario === "phone")) {
      register(resetPhoneForGoal(state));
      return;
    }
    if (event.role !== "executor" || event.action !== "EXECUTE") return;
    if (event.payload.scenario !== "phone" || event.payload.dryRun !== true) return;
    if (!event.targetId) return;
    register(applyPhoneTarget(state, event.targetId, typeof event.payload.text === "string" ? event.payload.text : undefined));
  });
  register(state);
}

function makeEngine(dir: string, options: { missingNewOrder?: boolean } = {}): {
  engine: SwarmEngine;
  emitter: ReturnType<typeof makeEmitter>;
} {
  const emitter = makeEmitter();
  const engine = new SwarmEngine({
    emit: emitter.emit,
    log: silentLogger,
    dataDir: dir,
    llm: NO_LLM,
    goal: "Trade XAUUSD on MetaTrader 5",
    timings: FAST,
    jobTickMs: 0,
    paused: true,
  });
  engines.push(engine);
  wireMt5Surface(engine, emitter, options);
  engine.paused = false;
  return { engine, emitter };
}

async function waitForJobRuns(engine: SwarmEngine, id: string, runs: number): Promise<Job> {
  await waitFor(
    () => {
      const job = engine.jobs.find((item) => item.id === id);
      if (!job || (job.runs ?? 0) < runs) return false;
      return job.status === "finished" || job.status === "stopped" || Boolean(job.nextRunAt);
    },
    6000,
    `job ${id} reached ${runs} runs`,
  );
  const job = engine.jobs.find((item) => item.id === id);
  if (!job) throw new Error(`job ${id} missing`);
  return job;
}

describe("job schema & validation", () => {
  it("allows goals up to 2000 characters and rejects longer ones with a clear field error", () => {
    const longOk = "a".repeat(2000);
    expect(JobSchema.safeParse({ id: "j1", name: "Long", goal: longOk, delaySeconds: 30, stopType: "never" }).success).toBe(true);
    const tooLong = JobSchema.safeParse({ id: "j1", name: "Long", goal: "a".repeat(2001), delaySeconds: 30, stopType: "never" });
    expect(tooLong.success).toBe(false);
    if (!tooLong.success) {
      const issue = tooLong.error.issues.find((item) => item.path[0] === "goal");
      expect(issue?.message).toContain("2000");
    }
    const emptyGoal = JobSchema.safeParse({ id: "j1", name: "Empty", goal: "", delaySeconds: 30, stopType: "never" });
    expect(emptyGoal.success).toBe(false);
  });

  it("requires structured trade settings for Trade jobs and validates their ranges", () => {
    const noTrade = JobSchema.safeParse({ id: "j1", name: "Trade", goal: "", jobType: "trade", delaySeconds: 30, stopType: "never" });
    expect(noTrade.success).toBe(false);
    const badLot = JobSchema.safeParse({
      id: "j2",
      name: "Trade",
      goal: "",
      jobType: "trade",
      trade: { ...TRADE, lotSize: 0 },
      delaySeconds: 30,
      stopType: "never",
    });
    expect(badLot.success).toBe(false);
    if (!badLot.success) {
      const issue = badLot.error.issues.find((item) => item.path.join(".") === "trade.lotSize");
      expect(issue).toBeTruthy();
    }
    const ok = JobSchema.safeParse({
      id: "j3",
      name: "Trade",
      goal: "",
      jobType: "trade",
      trade: { ...TRADE, symbol: "xauusd", direction: "sell", lotSize: 0.02, stopLoss: 2, takeProfit: 3 },
      delaySeconds: 30,
      stopType: "never",
    });
    expect(ok.success).toBe(true);
  });
});

describe("trade planner: plan building, skips, cooldown, clear failures", () => {
  function mt5Phone(overrides: Partial<PhoneState> = {}): PhoneState {
    return { ...INITIAL_PHONE_STATE, screen: "mt5", ...overrides };
  }

  it("builds a concrete plan from structured fields: open app, ticket, fields, side, confirm", () => {
    const job = tradeJob();
    const state0 = newTradeRunState();
    // Launcher: tap MetaTrader 5.
    const launcherTargets = targetsForMt5({ ...INITIAL_PHONE_STATE, screen: "launcher" }).targets;
    const step1 = planTradeStep({ state: state0, job, targets: launcherTargets, source: "web", phoneState: INITIAL_PHONE_STATE, nowMs: Date.now() });
    expect(step1.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "app_mt5" });

    // Main MT5 screen: observe positions and open the order ticket.
    const mainTargets = targetsForMt5(mt5Phone()).targets;
    const step2 = planTradeStep({ state: step1.state, job, targets: mainTargets, source: "web", phoneState: mt5Phone(), nowMs: Date.now() });
    expect(step2.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "mt5_new_order" });
    expect(step2.state.observed).toBe("0 open positions");
    expect(step2.state.openBefore).toBe(0);

    // Ticket: Volume, SL, TP, then Buy.
    const ticketPhone = mt5Phone({ mt5TicketOpen: true, mt5Volume: "0.01", mt5Sl: "", mt5Tp: "" });
    const ticketTargets = targetsForMt5(ticketPhone).targets;
    let state: TradeRunState = { ...step2.state, stage: "ticket", side: "Buy" };
    const vol = planTradeStep({ state, job, targets: ticketTargets, source: "web", phoneState: ticketPhone, nowMs: Date.now() });
    expect(vol.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "mt5_volume", text: "0.01" });
    state = vol.state;
    // Volume value already 0.01 would be skipped; simulate SL next.
    state = { ...state, filled: { ...state.filled, volume: true } };
    const sl = planTradeStep({ state, job, targets: ticketTargets, source: "web", phoneState: ticketPhone, nowMs: Date.now() });
    expect(sl.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "mt5_stop_loss", text: "2.00" });
    state = { ...sl.state, filled: { ...sl.state.filled, stopLoss: true } };
    const tp = planTradeStep({ state, job, targets: ticketTargets, source: "web", phoneState: ticketPhone, nowMs: Date.now() });
    expect(tp.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "mt5_take_profit", text: "3.00" });
    state = { ...tp.state, filled: { ...tp.state.filled, takeProfit: true } };
    const buy = planTradeStep({ state, job, targets: ticketTargets, source: "web", phoneState: ticketPhone, nowMs: Date.now() });
    expect(buy.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "mt5_buy" });

    // Confirm dialog.
    const confirmPhone = mt5Phone({ mt5ConfirmOpen: true, mt5PendingSide: "Buy", mt5Volume: "0.01", mt5Sl: "2.00", mt5Tp: "3.00" });
    const confirm = planTradeStep({
      state: { ...buy.state, stage: "confirm" },
      job,
      targets: targetsForMt5(confirmPhone).targets,
      source: "web",
      phoneState: confirmPhone,
      nowMs: Date.now(),
    });
    expect(confirm.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "mt5_confirm" });

    // Result read: new XAUUSD position appears.
    const afterPhone = mt5Phone({ mt5Positions: [{ symbol: "XAUUSD", side: "Buy", lot: 0.01, sl: 2, tp: 3 }] });
    const result = planTradeStep({
      state: { ...confirm.state, stage: "result", side: "Buy" },
      job,
      targets: targetsForMt5(afterPhone).targets,
      source: "web",
      phoneState: afterPhone,
      nowMs: Date.now(),
    });
    expect(result.plan).toMatchObject({
      kind: "done",
      goalDone: true,
      reason: "Saw 0 open positions. Opened Buy 0.01 XAUUSD, SL 2.00, TP 3.00.",
    });
  });

  it("finds real-phone MT5 ticket fields by their nearby label and ignores position rows", () => {
    const job = tradeJob();
    const phone = mt5Phone({ mt5TicketOpen: true });
    // Real Android nodes: the input label is the current value, the field name is a separate display node.
    const targets: TargetBox[] = [
      target("d_1_textview", { label: "Volume", kind: "display", clickable: false, x: 0.1, y: 0.3, w: 0.3, h: 0.03 }),
      target("n_2_edittext", { label: "0.01", text: "0.01", kind: "input", clickable: true, x: 0.55, y: 0.29, w: 0.3, h: 0.06 }),
      target("d_3_textview", { label: "Stop Loss", kind: "display", clickable: false, x: 0.1, y: 0.4, w: 0.3, h: 0.03 }),
      target("n_4_edittext", { label: "", text: "", kind: "input", clickable: true, x: 0.55, y: 0.39, w: 0.3, h: 0.06 }),
      target("d_5_textview", { label: "Take Profit", kind: "display", clickable: false, x: 0.1, y: 0.5, w: 0.3, h: 0.03 }),
      target("n_6_edittext", { label: "", text: "", kind: "input", clickable: true, x: 0.55, y: 0.49, w: 0.3, h: 0.06 }),
      target("n_7_button", { label: "XAUUSD Buy 0.01", text: "XAUUSD Buy 0.01", kind: "button", clickable: true, x: 0.1, y: 0.7, w: 0.8, h: 0.08 }),
    ];
    const base = { job, targets, source: "web" as const, phoneState: phone, nowMs: Date.now() };
    const s0: TradeRunState = { ...newTradeRunState(), stage: "ticket", side: "Buy" };
    const vol = planTradeStep({ ...base, state: s0 });
    expect(vol.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_2_edittext", text: "0.01" });
    const sl = planTradeStep({ ...base, state: { ...vol.state, filled: { ...vol.state.filled, volume: true } } });
    expect(sl.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_4_edittext", text: "2.00" });
    const tp = planTradeStep({ ...base, state: { ...sl.state, filled: { ...sl.state.filled, stopLoss: true } } });
    expect(tp.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_6_edittext", text: "3.00" });
    // A position row with "Buy" must never be chosen as the Buy button here.
    const side = planTradeStep({ ...base, state: { ...tp.state, filled: { volume: true, stopLoss: true, takeProfit: true } } });
    expect(side.plan).toMatchObject({ kind: "pick_control", need: "buy" });
  });

  it("picks the configured symbol when the ticket opens on another symbol, and stops without retrying", () => {
    const job = tradeJob();
    const phone = mt5Phone({ mt5TicketOpen: true });
    const base = { job, source: "web" as const, phoneState: phone, nowMs: Date.now() };
    // Ticket opens on EURUSD with a clickable symbol selector.
    const ticketTargets: TargetBox[] = [
      target("n_1_symbol", { label: "EURUSD", text: "EURUSD", kind: "button", clickable: true }),
      target("d_2_lbl", { label: "Volume", kind: "display", clickable: false, x: 0.1, y: 0.3, w: 0.3, h: 0.03 }),
      target("n_3_edit", { label: "0.01", text: "0.01", kind: "input", clickable: true, x: 0.55, y: 0.29, w: 0.3, h: 0.06 }),
    ];
    const s0: TradeRunState = { ...newTradeRunState(), stage: "ticket", side: "Buy" };
    const openPicker = planTradeStep({ ...base, targets: ticketTargets, state: s0 });
    expect(openPicker.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_1_symbol" });
    if (openPicker.plan.kind === "propose") expect(openPicker.plan.after).toMatchObject({ stage: "symbolPicker", symbolTried: true });

    // Symbol list with a search box: type the symbol, then tap XAUUSD.
    const pickerTargets: TargetBox[] = [
      target("n_1_search", { label: "Search", kind: "input", clickable: true }),
      target("n_2_eurusd", { label: "EURUSD", kind: "button", clickable: true }),
    ];
    const pickerState: TradeRunState = { ...openPicker.state, stage: "symbolPicker", symbolTried: true };
    const typed = planTradeStep({ ...base, targets: pickerTargets, state: pickerState });
    expect(typed.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_1_search", text: "XAUUSD" });
    const withResult = [...pickerTargets, target("n_3_xauusd", { label: "XAUUSD", text: "XAUUSD", kind: "button", clickable: true })];
    const typedState: TradeRunState = { ...typed.state, symbolTyped: "XAUUSD" };
    const picked = planTradeStep({ ...base, targets: withResult, state: typedState });
    expect(picked.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_3_xauusd" });
    if (picked.plan.kind === "propose") expect(picked.plan.after).toMatchObject({ stage: "ticket", symbolPicked: true });

    // The list does not show XAUUSD and the search box was already used: stop, do not retry.
    const missing = planTradeStep({ ...base, targets: pickerTargets, state: typedState });
    expect(missing.plan.kind).toBe("pick_control");
    if (missing.plan.kind === "pick_control") {
      expect(missing.plan.failMessage).toContain("Could not find XAUUSD in MetaTrader's symbol list");
      expect(missing.plan.failMessage).toContain("Screen showed:");
    }

    // Back on the ticket with the wrong symbol after one try: stop with a plain reason.
    const stillWrong = planTradeStep({ ...base, targets: ticketTargets, state: { ...openPicker.state, symbolTried: true } });
    expect(stillWrong.plan.kind).toBe("pick_control");
    if (stillWrong.plan.kind === "pick_control") {
      expect(stillWrong.plan.failMessage).toContain("still shows EURUSD instead of XAUUSD");
      expect(stillWrong.plan.failMessage).toContain("stopped instead of retrying");
    }
  });

  it("uses wider confirm wording (OK, Yes, Submit, Accept) and skips confirm when no dialog appears", () => {
    const job = tradeJob();
    const phone = mt5Phone({ mt5TicketOpen: true });
    for (const label of ["OK", "Yes", "Submit", "Accept", "Confirm"]) {
      const targets: TargetBox[] = [
        target("dlg_ok", { label, kind: "button", clickable: true }),
        target("dlg_cancel", { label: "Cancel", kind: "button", clickable: true }),
      ];
      const step = planTradeStep({
        state: { ...newTradeRunState(), stage: "confirm", side: "Buy" },
        job,
        targets,
        source: "web",
        phoneState: phone,
        nowMs: Date.now(),
      });
      expect(step.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "dlg_ok" });
    }
    // One-click mode: no dialog, no new position yet -> plain failure, not a tap.
    const noDialog = planTradeStep({
      state: { ...newTradeRunState(), stage: "confirm", side: "Buy", openBefore: 0 },
      job,
      targets: targetsForMt5(mt5Phone({ mt5TicketOpen: true })).targets,
      source: "web",
      phoneState: phone,
      nowMs: Date.now(),
    });
    expect(noDialog.plan).toMatchObject({ kind: "done", goalDone: false });
    if (noDialog.plan.kind === "done") expect(noDialog.plan.reason).toContain("Could not confirm the Buy order");
  });

  it("selects Buy/Sell from direction and alternates for Both", () => {
    const phone = mt5Phone({ mt5Positions: [] });
    const targets = targetsForMt5(phone).targets;
    for (const [direction, runs, expected] of [
      ["buy", 1, "Buy"],
      ["sell", 1, "Sell"],
      ["both", 1, "Buy"],
      ["both", 2, "Sell"],
    ] as const) {
      const job = tradeJob({ runs }, { direction });
      const first = planTradeStep({ state: newTradeRunState(), job, targets, source: "web", phoneState: phone, nowMs: Date.now() });
      const ticket = mt5Phone({ mt5TicketOpen: true, mt5Volume: "0.01", mt5Sl: "2.00", mt5Tp: "3.00" });
      const step = planTradeStep({
        state: { ...first.state, stage: "ticket", filled: { volume: true, stopLoss: true, takeProfit: true } },
        job,
        targets: targetsForMt5(ticket).targets,
        source: "web",
        phoneState: ticket,
        nowMs: Date.now(),
      });
      expect(step.plan).toMatchObject({ kind: "propose", targetId: expected === "Buy" ? "mt5_buy" : "mt5_sell" });
    }
  });

  it("skips when a trade is already open, at max open trades, or during cooldown", () => {
    const oneOpen = mt5Phone({ mt5Positions: [{ symbol: "XAUUSD", side: "Buy", lot: 0.01, sl: 2, tp: 3 }] });
    const targets = targetsForMt5(oneOpen).targets;
    const skipOpen = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob({}, { onlyOpenWhenNone: true }),
      targets,
      source: "web",
      phoneState: oneOpen,
      nowMs: Date.now(),
    });
    expect(skipOpen.plan).toMatchObject({ kind: "done", goalDone: false });
    if (skipOpen.plan.kind === "done") expect(skipOpen.plan.reason).toContain("Skipped: a XAUUSD trade is already open");

    const skipMax = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob({}, { onlyOpenWhenNone: false, maxOpenTrades: 1 }),
      targets,
      source: "web",
      phoneState: oneOpen,
      nowMs: Date.now(),
    });
    expect(skipMax.plan).toMatchObject({ kind: "done", goalDone: false });
    if (skipMax.plan.kind === "done") expect(skipMax.plan.reason).toContain("reached the max of 1");

    const flat = mt5Phone({ mt5Positions: [] });
    const cooldown = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob({ lastTradeAt: new Date(Date.now() - 10_000).toISOString() }, { cooldownSeconds: 60 }),
      targets: targetsForMt5(flat).targets,
      source: "web",
      phoneState: flat,
      nowMs: Date.now(),
    });
    expect(cooldown.plan).toMatchObject({ kind: "done", goalDone: false });
    if (cooldown.plan.kind === "done") expect(cooldown.plan.reason).toContain("Skipped: cooldown — wait");
  });

  it("fails plainly when a different symbol opened instead of the configured one", () => {
    const phone = mt5Phone({
      mt5Positions: [{ symbol: "XAUUSD", side: "Sell", lot: 0.01, sl: 1, tp: 2 }],
      mt5LastOrder: "Opened Sell 0.01 XAUUSD, SL 1.00, TP 2.00",
    });
    const targets = [
      ...targetsForMt5(phone).targets,
      target("mt5_result", { label: "Last order", kind: "display", clickable: false, text: "Opened Sell 0.01 XAUUSD, SL 1.00, TP 2.00" }),
    ];
    const plan = planTradeStep({
      state: { ...newTradeRunState(), stage: "result", side: "Sell", openBefore: 0, observed: "0 open positions for EURUSD (screen: XAUUSD Sell 0.01 SL 1.00 TP 2.00)" },
      job: tradeJob({}, { symbol: "EURUSD", direction: "sell", stopLoss: 1, takeProfit: 2 }),
      targets,
      source: "web",
      phoneState: phone,
      nowMs: Date.now(),
    });
    expect(plan.plan).toMatchObject({ kind: "done", goalDone: false });
    if (plan.plan.kind === "done") {
      expect(plan.plan.reason).toContain("Could not confirm the Sell order: no new EURUSD position appeared.");
      expect(plan.plan.reason).toContain("Screen showed:");
    }
  });

  it("refuses a real/live account with a plain reason and never taps", () => {
    const targets = [
      target("d_account", { label: "Account", kind: "display", clickable: false, text: "Real account 12345678" }),
      target("mt5_new_order", { label: "New Order", kind: "button", clickable: true }),
    ];
    const plan = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob(),
      targets,
      source: "android",
      packageName: "com.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(plan.plan).toMatchObject({ kind: "done", goalDone: false });
    if (plan.plan.kind === "done") {
      expect(plan.plan.reason).toContain("Refused: this MetaTrader account looks like a real/live account");
      expect(plan.plan.reason).toContain("demo account");
      expect(plan.plan.reason).toContain("Screen showed:");
    }
  });

  it("handles the real Android MT5 tree: Trade tab, New Order, OK dialog, entry price", () => {
    const android = { source: "android" as const, packageName: "com.metaquotes.metatrader5" };
    const nav = [
      target("n_trade", { label: "Trade, tab, 1 of 4", kind: "nav", clickable: true }),
      target("n_quotes", { label: "Quotes, tab, 2 of 4", kind: "nav", clickable: true }),
      target("n_history", { label: "History, tab, 3 of 4", kind: "nav", clickable: true }),
      target("n_chart", { label: "Chart, tab, 4 of 4", kind: "nav", clickable: true }),
      target("d_account", { label: "Account", kind: "display", clickable: false, text: "Demo account" }),
    ];
    const first = planTradeStep({ state: newTradeRunState(), job: tradeJob(), targets: nav, nowMs: Date.now(), ...android });
    expect(first.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_trade" });
    expect(first.plan.kind === "propose" && first.plan.reason).toBe("Open the Trade tab");

    const tradeTab = [
      ...nav,
      target("d_positions", { label: "Positions", kind: "display", clickable: false, text: "Open positions: 0" }),
      target("d_entry", { label: "Price", kind: "display", clickable: false, text: "Entry 2650.50" }),
      target("n_new_order", { label: "New order", kind: "button", clickable: true }),
    ];
    const second = planTradeStep({
      state: { ...first.state, triedTradeTab: true },
      job: tradeJob(),
      targets: tradeTab,
      nowMs: Date.now(),
      ...android,
    });
    expect(second.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_new_order" });
    expect(second.state.entry).toBe(2650.5);

    const confirm = planTradeStep({
      state: { ...second.state, stage: "confirm", side: "Buy" },
      job: tradeJob(),
      targets: [
        target("n_ok", { label: "OK", kind: "button", clickable: true }),
        target("d_positions", { label: "Positions", kind: "display", clickable: false, text: "Open positions: 0" }),
      ],
      nowMs: Date.now(),
      ...android,
    });
    expect(confirm.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_ok" });
  });

  it("closes an open position through its row/Close button and confirmation OK", () => {
    const phone = mt5Phone({ mt5Positions: [{ symbol: "XAUUSD", side: "Buy", lot: 0.01, sl: 2, tp: 3 }] });
    const row = target("n_row", { label: "XAUUSD Buy 0.01 SL 2.00 TP 3.00", kind: "row", clickable: true });
    const close = target("n_close", { label: "Close position", kind: "button", clickable: true });
    const positions = target("mt5_positions", { label: "Positions", kind: "display", clickable: false, text: "Open positions: 1 · XAUUSD Buy 0.01 SL 2.00 TP 3.00" });
    const job = tradeJob({}, { closeOpenPositions: true, onlyOpenWhenNone: true });
    const step1 = planTradeStep({
      state: newTradeRunState(),
      job,
      targets: [positions, row, close],
      source: "web",
      phoneState: phone,
      nowMs: Date.now(),
    });
    expect(step1.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_close" });
    const step2 = planTradeStep({
      state: { ...step1.state, stage: "closeConfirm", closing: true },
      job,
      targets: [positions, target("n_ok", { label: "OK", kind: "button", clickable: true })],
      source: "web",
      phoneState: phone,
      nowMs: Date.now(),
    });
    expect(step2.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_ok" });
    const closedPhone = mt5Phone({ mt5Positions: [] });
    const step3 = planTradeStep({
      state: { ...step2.state, stage: "result", closing: true, openBefore: 1 },
      job,
      targets: [target("mt5_positions", { label: "Positions", kind: "display", clickable: false, text: "Open positions: 0" })],
      source: "web",
      phoneState: closedPhone,
      nowMs: Date.now(),
    });
    expect(step3.plan).toMatchObject({ kind: "done", goalDone: true });
    if (step3.plan.kind === "done") expect(step3.plan.reason).toContain("Closed the XAUUSD position");
  });

  it("pauses with a plain reason when a daily cap is reached", () => {
    const now = Date.now();
    const day = new Date(now);
    const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    const phone = mt5Phone({ mt5Positions: [] });
    const cap = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob({ tradeDay: today, tradesToday: 1 }, { maxTradesPerDay: 1 }),
      targets: targetsForMt5(phone).targets,
      source: "web",
      phoneState: phone,
      nowMs: now,
    });
    expect(cap.plan).toMatchObject({ kind: "done", goalDone: false });
    if (cap.plan.kind === "done") expect(cap.plan.reason).toContain("Paused: daily trade cap reached (1/1 trades today)");
    const loss = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob({ tradeDay: today, dailyLossToday: 5 }, { maxDailyLoss: 5 }),
      targets: targetsForMt5(phone).targets,
      source: "web",
      phoneState: phone,
      nowMs: now,
    });
    expect(loss.plan).toMatchObject({ kind: "done", goalDone: false });
    if (loss.plan.kind === "done") expect(loss.plan.reason).toContain("Paused: daily loss cap reached ($5.00 of $5.00)");
  });

  it("reports plainly what control was missing and what was on screen", () => {
    const phone = mt5Phone();
    const noNewOrder = targetsForMt5(phone).targets.filter((t) => t.targetId !== "mt5_new_order");
    const plan = planTradeStep({
      state: newTradeRunState(),
      job: tradeJob(),
      targets: noNewOrder,
      source: "web",
      phoneState: phone,
      nowMs: Date.now(),
    });
    expect(plan.plan.kind).toBe("pick_control");
    if (plan.plan.kind === "pick_control") {
      expect(plan.plan.failMessage).toContain("New Order button is not on the MetaTrader 5 screen");
      expect(plan.plan.failMessage).toContain("Screen showed:");
      expect(plan.plan.failMessage).toContain("Positions");
    }
    const ticket = mt5Phone({ mt5TicketOpen: true, mt5Volume: "0.01", mt5Sl: "2.00", mt5Tp: "3.00" });
    const noTp = targetsForMt5(ticket).targets.filter((t) => t.targetId !== "mt5_take_profit");
    const fieldPlan = planTradeStep({
      state: { ...newTradeRunState(), stage: "ticket", side: "Buy", filled: { volume: true, stopLoss: true } },
      job: tradeJob(),
      targets: noTp,
      source: "web",
      phoneState: ticket,
      nowMs: Date.now(),
    });
    expect(fieldPlan.plan.kind).toBe("pick_control");
    if (fieldPlan.plan.kind === "pick_control") {
      expect(fieldPlan.plan.failMessage).toContain("Take Profit field in the order ticket");
      expect(fieldPlan.plan.failMessage).toContain("Screen showed:");
    }
  });
});

describe("conversational trade overrides", () => {
  it("reads lot size, direction, stop loss, take profit, pause and resume", () => {
    const lot = parseTradeMessage("use 0.02 lots now", TRADE);
    expect(lot.understood).toBe(true);
    expect(lot.updates).toEqual({ lotSize: 0.02 });
    expect(lot.changes[0]).toContain("Lot size set to 0.02");

    const sell = parseTradeMessage("only sell today", TRADE);
    expect(sell.updates).toEqual({ direction: "sell" });
    expect(sell.changes[0]).toContain("Direction set to Sell only");

    const both = parseTradeMessage("use both directions", { ...TRADE, direction: "sell" });
    expect(both.updates).toEqual({ direction: "both" });

    const levels = parseTradeMessage("stop loss to 2.5 and take profit 4", TRADE);
    expect(levels.updates).toEqual({ stopLoss: 2.5, takeProfit: 4 });

    const pause = parseTradeMessage("pause trading please", TRADE);
    expect(pause.pause).toBe(true);
    expect(pause.understood).toBe(true);
    const resume = parseTradeMessage("resume", { ...TRADE });
    expect(resume.resume).toBe(true);

    const guidance = parseTradeMessage("skip while spread is wide", TRADE);
    expect(guidance.understood).toBe(false);
    expect(guidance.updates).toEqual({});
  });
});

describe("trade jobs in the real engine", () => {
  it("opens an order through the normal pipeline, records a thread message, then skips while open and follows a message override", async () => {
    const dir = tempDir();
    const { engine, emitter } = makeEngine(dir);
    engine.saveJob(tradeJob());
    engine.tickJobs();
    let job = await waitForJobRuns(engine, "job-trade", 1);
    expect(job.lastResult).toBe("Saw 0 open positions. Opened Buy 0.01 XAUUSD, SL 2.00, TP 3.00.");
    expect(executedPhoneTargets(emitter.events)).toEqual([
      "app_mt5",
      "mt5_new_order",
      "mt5_volume",
      "mt5_stop_loss",
      "mt5_take_profit",
      "mt5_buy",
      "mt5_confirm",
    ]);
    expect(job.thread).toHaveLength(1);
    expect(job.thread?.[0]).toMatchObject({
      sender: "agent",
      role: "analyst",
      run: 1,
      text: "Saw 0 open positions. Opened Buy 0.01 XAUUSD, SL 2.00, TP 3.00.",
    });
    expect(job.thread?.[0]?.ts).toBeTruthy();
    expect(job.lastTradeAt).toBeTruthy();

    // Second run: a XAUUSD trade is open, so it skips and posts a plain reason.
    engine.tickJobs(Date.parse(job.nextRunAt ?? "") + 10);
    job = await waitForJobRuns(engine, "job-trade", 2);
    expect(job.lastResult).toContain("Skipped: a XAUUSD trade is already open");
    expect(job.thread).toHaveLength(2);
    expect(job.thread?.[1]).toMatchObject({ sender: "agent", run: 2 });
    expect(job.thread?.[1]?.text).toContain("Skipped: a XAUUSD trade is already open");

    // Operator message applies safe structured overrides and replies in the thread.
    const afterMessage = engine.postJobMessage("job-trade", "use 0.02 lots now, only sell");
    expect(afterMessage?.trade?.lotSize).toBe(0.02);
    expect(afterMessage?.trade?.direction).toBe("sell");
    expect(afterMessage?.thread?.length).toBe(4);
    expect(afterMessage?.thread?.[2]).toMatchObject({ sender: "user", text: "use 0.02 lots now, only sell" });
    expect(afterMessage?.thread?.[3]?.text).toContain("Lot size set to 0.02");
    expect(afterMessage?.thread?.[3]?.text).toContain("Direction set to Sell only");

    // Edit the running job: state is preserved, new settings apply on the next run.
    const edited = engine.saveJob({
      ...(afterMessage as Job),
      name: "Gold sell 0.02",
      trade: { ...(afterMessage as Job).trade!, onlyOpenWhenNone: false, maxOpenTrades: 2 },
    });
    expect(edited.name).toBe("Gold sell 0.02");
    expect(edited.status).toBe("running");
    expect(edited.runs).toBe(2);
    expect(edited.thread).toHaveLength(4);
    expect(edited.lastResult).toContain("Skipped: a XAUUSD trade is already open");

    engine.tickJobs(Date.parse(edited.nextRunAt ?? "") + 10);
    job = await waitForJobRuns(engine, "job-trade", 3);
    expect(job.journal).toHaveLength(3);
    expect(job.journal?.[1]).toMatchObject({ run: 2, action: "Skip", ok: false });
    expect(job.lastResult).toContain("Saw 1 open position · XAUUSD Buy 0.01");
    expect(job.lastResult).toContain("Opened Sell 0.02 XAUUSD, SL 2.00, TP 3.00.");
    expect(job.thread?.at(-1)).toMatchObject({ sender: "agent", run: 3 });
    engine.stopJob("job-trade");
  });

  it("records a structured trade journal and pauses at the daily trade cap", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    engine.saveJob(tradeJob({}, { onlyOpenWhenNone: false, maxOpenTrades: 5, maxTradesPerDay: 1 }));
    engine.tickJobs();
    let job = await waitForJobRuns(engine, "job-trade", 1);
    expect(job.journal).toHaveLength(1);
    expect(job.journal?.[0]).toMatchObject({ run: 1, action: "Open Buy", lot: 0.01, sl: 2, tp: 3, ok: true });
    expect(job.journal?.[0]?.result).toContain("Opened Buy 0.01 XAUUSD");
    expect(job.tradesToday).toBe(1);

    engine.tickJobs(Date.parse(job.nextRunAt ?? "") + 10);
    await waitFor(() => engine.jobs.find((item) => item.id === "job-trade")?.status === "paused", 3000, "job paused by cap");
    job = engine.jobs.find((item) => item.id === "job-trade")!;
    expect(job.runs).toBe(1);
    expect(job.lastResult).toContain("Paused: daily trade cap reached (1/1 trades today)");
    expect(job.journal?.at(-1)).toMatchObject({ action: "Paused", ok: false });
    expect(job.thread?.at(-1)?.text).toContain("Paused: daily trade cap reached");
    engine.stopJob("job-trade");
  });

  it("pauses before a run when the daily loss cap is already reached", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    const now = Date.now();
    const d = new Date(now);
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    engine.saveJob(tradeJob({ tradeDay: today, dailyLossToday: 5, tradesToday: 0 }, { maxDailyLoss: 5 }));
    engine.tickJobs();
    await waitFor(() => engine.jobs.find((item) => item.id === "job-trade")?.status === "paused", 3000, "job paused by loss cap");
    const job = engine.jobs.find((item) => item.id === "job-trade")!;
    expect(job.lastResult).toContain("Paused: daily loss cap reached ($5.00 of $5.00)");
    expect(job.runs ?? 0).toBe(0);
    engine.stopJob("job-trade");
  });

  it("fails with a plain message and does not retry guesses when a needed control is missing", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir, { missingNewOrder: true });
    engine.saveJob(tradeJob());
    engine.tickJobs();
    const job = await waitForJobRuns(engine, "job-trade", 1);
    expect(job.lastResult).toContain("Could not open an order: the New Order button is not on the MetaTrader 5 screen.");
    expect(job.lastResult).toContain("Screen showed:");
    expect(job.lastResult).toContain("Positions");
    expect(job.thread?.[0]).toMatchObject({ sender: "agent", run: 1 });
    const count = engine.jobs.find((item) => item.id === "job-trade")?.thread?.length ?? 0;
    expect(count).toBe(1);
    engine.stopJob("job-trade");
  });

  it("pauses and resumes from a message and persists thread, trade settings and overrides across restart", async () => {
    const dir = tempDir();
    const first = makeEngine(dir);
    first.engine.saveJob(tradeJob());
    first.engine.tickJobs();
    await waitForJobRuns(first.engine, "job-trade", 1);
    const paused = first.engine.postJobMessage("job-trade", "pause");
    expect(paused?.status).toBe("paused");
    expect(paused?.thread?.at(-1)?.text).toContain("Paused the job");
    first.engine.close();
    engines.splice(engines.indexOf(first.engine), 1);

    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.jobs[0].jobType).toBe("trade");
    expect(disk.jobs[0].trade.symbol).toBe("XAUUSD");
    expect(disk.jobs[0].thread.length).toBeGreaterThanOrEqual(3);

    const second = makeEngine(dir);
    const loaded = second.engine.jobs[0]!;
    expect(loaded).toMatchObject({ id: "job-trade", jobType: "trade", status: "paused", runs: 1 });
    expect(loaded.thread?.length).toBe(disk.jobs[0].thread.length);
    const resumed = second.engine.postJobMessage("job-trade", "resume");
    expect(resumed?.status).toBe("running");
    expect(resumed?.thread?.at(-1)?.text).toContain("Resumed the job");
  });
});

describe("trade jobs: HTTP API", () => {
  async function startServer(dir: string): Promise<SwarmServer> {
    const server = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dataDir: dir,
      dryRun: true,
      paused: true,
      logSink: () => {},
      routineTickMs: 60_000,
    });
    servers.push(server);
    await waitFor(() => server.port !== 0, 2000, "server port");
    return server;
  }

  it("accepts a ~390-character goal, returns field errors for invalid jobs, edits with PATCH/PUT and stores messages", async () => {
    const dir = tempDir();
    const server = await startServer(dir);
    const base = `http://127.0.0.1:${server.port}`;
    const send = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // 390-character goal is accepted.
    const longGoal = "Open Settings and check every network screen. ".repeat(9).trim().slice(0, 390);
    expect(longGoal.length).toBe(390);
    const createdLong = await send("POST", "/jobs", {
      id: "job-long",
      name: "Long goal",
      goal: longGoal,
      delaySeconds: 30,
      stopType: "never",
      status: "paused",
    });
    expect(createdLong.status).toBe(200);
    expect((await createdLong.json()).job.goal).toBe(longGoal);

    // Over 2000 characters: 400 with field + clear message.
    const tooLong = await send("POST", "/jobs", {
      id: "job-too-long",
      name: "Too long",
      goal: "a".repeat(2001),
      delaySeconds: 30,
      stopType: "never",
    });
    expect(tooLong.status).toBe(400);
    const tooLongBody = await tooLong.json();
    expect(tooLongBody.error).toBe("invalid_job");
    expect(tooLongBody.fields).toEqual([{ field: "goal", message: expect.stringContaining("2000") }]);
    expect(tooLongBody.message).toContain("goal:");

    // Invalid trade lot: 400 with trade.lotSize field.
    const badTrade = await send("POST", "/jobs", {
      id: "job-bad-trade",
      name: "Bad trade",
      goal: "",
      jobType: "trade",
      trade: { ...TRADE, lotSize: 0 },
      delaySeconds: 30,
      stopType: "never",
    });
    expect(badTrade.status).toBe(400);
    const badTradeBody = await badTrade.json();
    expect(badTradeBody.fields.some((f: { field: string }) => f.field === "trade.lotSize")).toBe(true);

    // Create a trade job with state and thread, then PATCH only its name/trade fields.
    const createdTrade = await send("POST", "/jobs", {
      ...tradeJob({ id: "job-api-trade", status: "paused", runs: 4, lastResult: "old result", lastRunAt: new Date().toISOString() }),
    });
    expect(createdTrade.status).toBe(200);
    const patched = await send("PATCH", "/jobs/job-api-trade", {
      name: "Edited trade",
      trade: { lotSize: 0.03, direction: "sell" },
      delaySeconds: 12,
    });
    expect(patched.status).toBe(200);
    const patchedJob = (await patched.json()).job;
    expect(patchedJob).toMatchObject({
      id: "job-api-trade",
      name: "Edited trade",
      status: "paused",
      runs: 4,
      lastResult: "old result",
      delaySeconds: 12,
      trade: { ...TRADE, lotSize: 0.03, direction: "sell" },
    });

    // PUT replaces the editable fields and keeps run state.
    const put = await send("PUT", "/jobs/job-api-trade", {
      ...tradeJob({ id: "job-api-trade", name: "Put trade", stopType: "when_done" }, { symbol: "XAUUSD", takeProfit: 4 }),
    });
    expect(put.status).toBe(200);
    const putJob = (await put.json()).job;
    expect(putJob).toMatchObject({ name: "Put trade", stopType: "when_done", runs: 4, status: "paused" });
    expect(putJob.trade.takeProfit).toBe(4);

    const missingEdit = await send("PATCH", "/jobs/missing", { name: "Nope" });
    expect(missingEdit.status).toBe(404);

    // Message endpoint stores the operator message and the agent reply in the thread.
    const msg = await send("POST", "/jobs/job-api-trade/messages", { text: "use 0.02 lots now" });
    expect(msg.status).toBe(200);
    const msgJob = (await msg.json()).job;
    expect(msgJob.trade.lotSize).toBe(0.02);
    expect(msgJob.thread.map((m: { sender: string }) => m.sender)).toEqual(["user", "agent"]);
    expect(msgJob.thread[1].text).toContain("Lot size set to 0.02");

    const badMsg = await send("POST", "/jobs/job-api-trade/messages", { text: "   " });
    expect(badMsg.status).toBe(400);
    const missingMsg = await send("POST", "/jobs/missing/messages", { text: "hello" });
    expect(missingMsg.status).toBe(404);

    // Plain health page and JSON health stay separate.
    const statusPage = await fetch(`${base}/status`);
    expect(statusPage.status).toBe(200);
    expect(statusPage.headers.get("content-type")).toContain("text/html");
    const statusHtml = await statusPage.text();
    expect(statusHtml).toContain("SwarmView status");
    expect(statusHtml).toContain("Phone bridge");
    const healthJson = await fetch(`${base}/health`);
    expect(healthJson.headers.get("content-type")).toContain("application/json");
    expect((await healthJson.json()).service).toBe("swarmview-server");

    // Stored with the job on disk.
    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    const diskJob = disk.jobs.find((j: { id: string }) => j.id === "job-api-trade");
    expect(diskJob.trade.lotSize).toBe(0.02);
    expect(diskJob.thread).toHaveLength(2);
  });
});
