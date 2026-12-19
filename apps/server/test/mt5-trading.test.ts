import { describe, expect, it } from "vitest";
import type { Job, TargetBox, TradeConfig } from "@swarmview/protocol";
import {
  computeTradePriceLevels,
  contractSizeForSymbol,
  detectMt5Error,
  newTradeRunState,
  planTradeStep,
  readLiveQuote,
  textHasSymbol,
  type TradeRunState,
} from "../src/tradeJob";

function t(targetId: string, overrides: Partial<TargetBox> = {}): TargetBox {
  return {
    targetId,
    label: targetId,
    kind: "button",
    clickable: true,
    x: 0.1,
    y: 0.2,
    w: 0.3,
    h: 0.06,
    ...overrides,
  };
}

function makeJob(tradeOverrides: Partial<TradeConfig> = {}): Job {
  return {
    id: "job-mt5-real",
    name: "Gold Demo",
    goal: "Trade XAUUSD on MetaTrader 5",
    jobType: "trade",
    status: "running",
    stopType: "when_done",
    delaySeconds: 30,
    runs: 1,
    trade: {
      app: "MetaTrader 5",
      symbol: "XAUUSD",
      direction: "buy",
      lotSize: 0.01,
      stopLoss: 2,
      takeProfit: 3,
      maxOpenTrades: 1,
      cooldownSeconds: 0,
      onlyOpenWhenNone: true,
      ...tradeOverrides,
    },
  };
}

/** Real Nothing Phone MT5 Android Order Ticket node layout captured from live run. */
function realMt5TicketTargets(opts: {
  symbol?: string;
  volumeText?: string;
  slText?: string;
  tpText?: string;
  bid?: string;
  ask?: string;
} = {}): TargetBox[] {
  const nodes: TargetBox[] = [
    t("n_0_order_type", { label: "Market Execution", text: "Market Execution", kind: "button", y: 0.14 }),
    t("n_1_button_sell", { label: "SELL\nBY MARKET", text: "SELL\nBY MARKET", kind: "button", x: 0.04, y: 0.86, w: 0.44 }),
    t("n_2_button_buy", { label: "BUY\nBY MARKET", text: "BUY\nBY MARKET", kind: "button", x: 0.52, y: 0.86, w: 0.44 }),
    t("n_3_actionbar_back", { label: "Navigate up", kind: "nav", x: 0.01, y: 0.04, w: 0.12 }),
    t("d_5_button_back_large", { label: "-0.5", text: "-0.5", kind: "display", clickable: false, x: 0.04, y: 0.22 }),
    t("d_6_button_back_medium", { label: "-0.1", text: "-0.1", kind: "display", clickable: false, x: 0.16, y: 0.22 }),
    t("d_7_button_back_small", { label: "-0.01", text: "-0.01", kind: "display", clickable: false, x: 0.28, y: 0.22 }),
    t("n_8_amount_edit", { label: "volume", text: opts.volumeText ?? "0.01", kind: "input", x: 0.38, y: 0.22, w: 0.24 }),
    t("n_9_button_forward_small", { label: "+0.01", text: "+0.01", kind: "button", x: 0.64, y: 0.22 }),
    t("d_12_left_title", { label: opts.symbol ?? "XAUUSD", text: opts.symbol ?? "XAUUSD", kind: "display", clickable: false, x: 0.15, y: 0.04 }),
    t("d_13_left_subtitle", { label: opts.symbol && opts.symbol !== "XAUUSD" && !opts.symbol.startsWith("XAU") ? "Euro vs US Dollar" : "Gold vs US Dollar", text: opts.symbol && opts.symbol !== "XAUUSD" && !opts.symbol.startsWith("XAU") ? "Euro vs US Dollar" : "Gold vs US Dollar", kind: "display", clickable: false, x: 0.15, y: 0.08 }),
    t("n_14_order_symbol", { label: "", text: "", kind: "button", x: 0.85, y: 0.04, w: 0.12 }),
    t("n_15_fill_policy", { label: "Fill or Kill", text: "Fill or Kill", kind: "button", x: 0.5, y: 0.55 }),
    t("n_16_price_edit", { label: "SL", text: opts.slText ?? "", kind: "input", x: 0.06, y: 0.36, w: 0.4 }),
    t("n_17_price_edit", { label: "TP", text: opts.tpText ?? "", kind: "input", x: 0.54, y: 0.36, w: 0.4 }),
  ];
  if (opts.bid && opts.ask) {
    nodes.push(
      t("d_18_bid", { label: opts.bid, text: opts.bid, kind: "display", clickable: false, x: 0.15, y: 0.46, w: 0.3 }),
      t("d_19_ask", { label: opts.ask, text: opts.ask, kind: "display", clickable: false, x: 0.55, y: 0.46, w: 0.3 }),
    );
  }
  return nodes;
}

describe("MT5 Android trading flow & real price-based SL/TP", () => {
  it("computes real BUY and SELL price-based SL/TP levels with live quote precision", () => {
    expect(contractSizeForSymbol("XAUUSD")).toBe(100);
    expect(contractSizeForSymbol("XAUUSDm")).toBe(100);
    expect(contractSizeForSymbol("EURUSD")).toBe(100_000);
    expect(contractSizeForSymbol("BTCUSD")).toBe(1);

    const buy = computeTradePriceLevels({
      symbol: "XAUUSD",
      side: "Buy",
      lotSize: 0.01,
      stopLoss: 2,
      takeProfit: 3,
      quote: { bid: 2651.0, ask: 2651.2, precision: 2 },
    });
    expect(buy.ok).toBe(true);
    if (buy.ok) {
      expect(buy.entry).toBe(2651.2);
      expect(buy.slText).toBe("2649.20");
      expect(buy.tpText).toBe("2654.20");
    }

    const sell = computeTradePriceLevels({
      symbol: "XAUUSD",
      side: "Sell",
      lotSize: 0.01,
      stopLoss: 2,
      takeProfit: 3,
      quote: { bid: 2651.0, ask: 2651.2, precision: 2 },
    });
    expect(sell.ok).toBe(true);
    if (sell.ok) {
      expect(sell.entry).toBe(2651.0);
      expect(sell.slText).toBe("2653.00");
      expect(sell.tpText).toBe("2648.00");
    }

    // 5-decimal FX precision check
    const fx = computeTradePriceLevels({
      symbol: "EURUSD",
      side: "Buy",
      lotSize: 0.01,
      stopLoss: 2,
      takeProfit: 3,
      quote: { bid: 1.08420, ask: 1.08425, precision: 5 },
    });
    expect(fx.ok).toBe(true);
    if (fx.ok) {
      expect(fx.slText).toBe("1.08225");
      expect(fx.tpText).toBe("1.08725");
    }
  });

  it("refuses impossible SL/TP levels (negative price) instead of typing garbage", () => {
    const bad = computeTradePriceLevels({
      symbol: "XAUUSD",
      side: "Buy",
      lotSize: 0.01,
      stopLoss: 5000,
      takeProfit: 3,
      quote: { bid: 2651.0, ask: 2651.2, precision: 2 },
    });
    expect(bad.ok).toBe(false);
  });

  it("runs clean real Android MT5 BUY flow: skips already-matching 0.01 volume, fills price-based SL/TP, taps BUY BY MARKET", () => {
    const targets = realMt5TicketTargets({ volumeText: "0.01", bid: "2651.00", ask: "2651.20" });
    const job = makeJob({ direction: "buy", lotSize: 0.01, stopLoss: 2, takeProfit: 3 });
    const android = { source: "android" as const, packageName: "net.metaquotes.metatrader5", nowMs: Date.now() };

    // Volume is already "0.01" -> skipped! Goes straight to Stop Loss = 2649.20
    const step1 = planTradeStep({ state: newTradeRunState(), job, targets, ...android });
    expect(step1.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_16_price_edit", text: "2649.20" });

    // Next step: Take Profit = 2654.20
    const s2: TradeRunState = { ...step1.state, filled: { ...step1.state.filled, stopLoss: true } };
    const step2 = planTradeStep({ state: s2, job, targets: realMt5TicketTargets({ volumeText: "0.01", slText: "2649.20", bid: "2651.00", ask: "2651.20" }), ...android });
    expect(step2.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_17_price_edit", text: "2654.20" });

    // Next step: taps BUY BY MARKET (n_2_button_buy)
    const s3: TradeRunState = { ...step2.state, filled: { ...step2.state.filled, takeProfit: true } };
    const step3 = planTradeStep({ state: s3, job, targets: realMt5TicketTargets({ volumeText: "0.01", slText: "2649.20", tpText: "2654.20", bid: "2651.00", ask: "2651.20" }), ...android });
    expect(step3.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_2_button_buy" });
  });

  it("NEVER types literal 2 or 3 when live Bid/Ask cannot be read on Android MT5 (halts safely)", () => {
    const targets = realMt5TicketTargets({ volumeText: "0.01" }); // NO bid/ask nodes!
    const job = makeJob({ direction: "buy", lotSize: 0.01, stopLoss: 2, takeProfit: 3 });
    const res = planTradeStep({
      state: newTradeRunState(),
      job,
      targets,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(res.plan.kind).toBe("done");
    if (res.plan.kind === "done") {
      expect(res.plan.goalDone).toBe(false);
      expect(res.plan.reason.toLowerCase()).toContain("live bid/ask");
      expect(res.plan.reason.toLowerCase()).toContain("refusing to type literal 2/3");
    }
  });

  it("skips SL and TP fields completely when configured as 0 (never types 0.00)", () => {
    const targets = realMt5TicketTargets({ volumeText: "0.01" });
    const job = makeJob({ direction: "sell", lotSize: 0.01, stopLoss: 0, takeProfit: 0 });
    const res = planTradeStep({
      state: newTradeRunState(),
      job,
      targets,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(res.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_1_button_sell" });
  });

  it("matches broker symbol suffixes (XAUUSDm, XAUUSD., GOLD) and carries live quote from Quotes screen to Ticket", () => {
    expect(textHasSymbol("XAUUSDm", "XAUUSD")).toBe(true);
    expect(textHasSymbol("XAUUSD.", "XAUUSD")).toBe(true);
    expect(textHasSymbol("XAUUSDc", "XAUUSD")).toBe(true);
    expect(textHasSymbol("GOLD", "XAUUSD")).toBe(true);

    const quotesScreen: TargetBox[] = [
      t("n_0_bottom_bar_quotes", { label: "Quotes", kind: "nav" }),
      t("n_1_bottom_bar_trade", { label: "Trade", kind: "nav" }),
      t("n_2_row_xau", { label: "XAUUSDm 2651.00 2651.20", text: "XAUUSDm 2651.00 2651.20", kind: "row" }),
    ];
    const quote = readLiveQuote(quotesScreen, "XAUUSD");
    expect(quote).toEqual({ bid: 2651.0, ask: 2651.2, precision: 2 });

    // Carryover: ticket itself has no Bid/Ask nodes, but state.liveQuote was captured on Quotes
    const ticketNoQuote = realMt5TicketTargets({ symbol: "XAUUSDm", volumeText: "0.01" });
    const res = planTradeStep({
      state: { ...newTradeRunState(), liveQuote: quote },
      job: makeJob({ direction: "buy", lotSize: 0.01, stopLoss: 2, takeProfit: 3 }),
      targets: ticketNoQuote,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(res.plan).toMatchObject({ kind: "propose", action: "TEXT_INPUT", targetId: "n_16_price_edit", text: "2649.20" });
  });

  it("uses n_14_order_symbol when ticket shows another symbol, and detects MT5 rejection errors cleanly", () => {
    const wrongSymTicket = realMt5TicketTargets({ symbol: "EURUSD", volumeText: "0.01", bid: "1.08420", ask: "1.08425" });
    const res = planTradeStep({
      state: newTradeRunState(),
      job: makeJob({ symbol: "XAUUSD" }),
      targets: wrongSymTicket,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(res.plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_14_order_symbol" });

    const errTargets: TargetBox[] = [
      t("d_0_err", { label: "Invalid stops", text: "Invalid stops", kind: "display", clickable: false }),
    ];
    expect(detectMt5Error(errTargets)).toBe("Invalid stops");
    const afterErr = planTradeStep({
      state: { ...newTradeRunState(), stage: "result", side: "Buy", openBefore: 0 },
      job: makeJob(),
      targets: errTargets,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(afterErr.plan).toMatchObject({ kind: "done", goalDone: false });
    if (afterErr.plan.kind === "done") {
      expect(afterErr.plan.reason).toContain("Invalid stops");
    }
  });
});

describe("Regression: MT5 Charts tab vs Order Ticket, analysis price for SL/TP", () => {
  /** Live Charts tab from run-20261218-142453Z-885d (canvas Bid/Ask, chart volume_edit). */
  const chartsTab: TargetBox[] = [
    t("n_0_bottom_bar_quotes", { label: "Quotes", text: "Quotes", kind: "nav", y: 0.96 }),
    t("d_1_bottom_bar_chart", { label: "Charts", text: "Charts", kind: "nav", clickable: false, y: 0.96 }),
    t("n_2_bottom_bar_trade", { label: "Trade", text: "Trade", kind: "nav", y: 0.96 }),
    t("n_3_bottom_bar_history", { label: "History", text: "History", kind: "nav", y: 0.96 }),
    t("n_4_bottom_bar_chat", { label: "Messages", text: "Messages", kind: "nav", y: 0.96 }),
    t("n_5_chart_info", { label: "XAUUSD, M1", text: "XAUUSD, M1", kind: "button", y: 0.05 }),
    t("d_6_textview", { label: "SELL", text: "SELL", kind: "display", clickable: false, y: 0.1 }),
    t("d_7_textview", { label: "BUY", text: "BUY", kind: "display", clickable: false, y: 0.1 }),
    t("n_8_menu_cross", { label: "Crosshair", text: "Crosshair", kind: "button", y: 0.05 }),
    t("n_9_menu_indicators", { label: "Indicators", text: "Indicators", kind: "button", y: 0.05 }),
    t("n_10_chart_period", { label: "Time frames", text: "Time frames", kind: "button", y: 0.05 }),
    t("n_11_menu_chart_new_limit_ord", { label: "Pending Order", text: "Pending Order", kind: "button", y: 0.05 }),
    t("n_12_menu_chart_one_click_ord", { label: "One click trading", text: "One click trading", kind: "button", y: 0.05 }),
    t("n_13_volume_edit", { label: "0.01", text: "0.01", kind: "input", y: 0.1 }),
  ];
  const planInput = (targets: TargetBox[], state: Partial<TradeRunState> = {}) => ({
    state: { ...newTradeRunState(), ...state },
    job: makeJob(),
    targets,
    source: "android" as const,
    packageName: "net.metaquotes.metatrader5",
    nowMs: Date.now(),
  });

  it("does not mistake the Charts tab (SELL/BUY + Crosshair/Indicators) for the Order Ticket", async () => {
    const { isMt5ChartScreen, isOnOrderTicket } = await import("../src/tradeJob");
    expect(isMt5ChartScreen(chartsTab)).toBe(true);
    expect(isOnOrderTicket(planInput(chartsTab))).toBe(false);
    expect(isOnOrderTicket(planInput(realMt5TicketTargets()))).toBe(true);
    expect(isMt5ChartScreen(realMt5TicketTargets())).toBe(false);

    for (const stage of ["observe", "ticket"] as const) {
      const res = planTradeStep(planInput(chartsTab, { stage }));
      expect(res.state.stage).not.toBe("ticket");
      expect(res.plan.kind).toBe("propose");
      if (res.plan.kind === "propose") {
        expect(res.plan.targetId).toBe("n_2_bottom_bar_trade");
        expect(res.plan.action).toBe("TAP");
      }
      if (res.plan.kind === "done") expect(res.plan.reason).not.toContain("Bid/Ask");
    }
  });

  it("after the Trade tab, opens the real Order Ticket with New Order", () => {
    const tradeTab: TargetBox[] = [
      t("n_0_bottom_bar_quotes", { label: "Quotes", kind: "nav" }),
      t("n_1_bottom_bar_chart", { label: "Charts", kind: "nav" }),
      t("d_2_bottom_bar_trade", { label: "Trade", kind: "nav", clickable: false }),
      t("n_3_bottom_bar_history", { label: "History", kind: "nav" }),
      t("n_9_menu_new_order", { label: "New Order", kind: "button" }),
    ];
    const res = planTradeStep(planInput(tradeTab, { triedTradeTab: true }));
    expect(res.plan.kind).toBe("propose");
    if (res.plan.kind === "propose") expect(res.plan.targetId).toBe("n_9_menu_new_order");
  });

  it("uses the live price from market analysis as the SL/TP quote on a canvas-only MT5 ticket", () => {
    const ticket = realMt5TicketTargets();
    expect(readLiveQuote(ticket, "XAUUSD")).toBeUndefined();

    // Without any quote: still refuses to type literal 2/3.
    const blocked = planTradeStep(planInput(ticket, { stage: "ticket", side: "Buy" }));
    expect(blocked.plan.kind).toBe("done");
    if (blocked.plan.kind === "done") expect(blocked.plan.reason).toContain("live Bid/Ask price is not readable");

    // With the analysis price seeded as liveQuote (3657.10, 2 decimals): SL = 3657.10 - 2.00.
    const seeded = planTradeStep(
      planInput(ticket, {
        stage: "ticket",
        side: "Buy",
        liveQuote: { bid: 3657.1, ask: 3657.1, precision: 2 },
        liveQuoteFromAnalysis: true,
      }),
    );
    expect(seeded.plan.kind).toBe("propose");
    if (seeded.plan.kind === "propose") {
      expect(seeded.plan.action).toBe("TEXT_INPUT");
      expect(seeded.plan.targetId).toBe("n_16_price_edit");
      expect(seeded.plan.text).toBe("3655.10");
    }
  });
});
