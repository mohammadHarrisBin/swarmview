import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Job, TargetBox } from "@swarmview/protocol";
import { analyzeCandles, mapSymbolTickers, type Candle } from "../src/marketAnalysis";
import {
  newTradeRunState,
  parseTradeMessage,
  planTradeStep,
  readOpenPositions,
} from "../src/tradeJob";
import {
  MAIN_MT5_TRADING_JOB_ID,
  ensureMainMt5TradingJob,
  loadAutomation,
} from "../src/automation";

function makeCandles(closes: number[]): Candle[] {
  return closes.map((close, idx) => ({
    time: idx * 300_000,
    open: close,
    high: close * 1.0005,
    low: close * 0.9995,
    close,
  }));
}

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

describe("MT5 market analysis, anti-spam guards & Main MT5 Trading job", () => {
  it("M1 BB(20,2): BUY on the lower band and SELL on the upper band, with exact numbers in the reason", () => {
    const base = Array.from({ length: 24 }, (_, i) => 3658 + (i % 2 === 0 ? 0.6 : -0.6));
    const lower = analyzeCandles("XAUUSD", makeCandles([...base, 3650]), "both", "yahoo");
    expect(lower.verdict).toBe("BUY");
    expect(lower.reason).toMatch(/^BUY — XAUUSD M1 BB\(20,2\) lower band: price 3650\.00 <= lower /);
    expect(lower.reason).toContain("mid ");
    expect(lower.reason).toContain("upper ");
    expect(lower.reason).toContain("%B ");
    expect(lower.bbLower!).toBeGreaterThan(3650);
    expect(lower.bbUpper!).toBeGreaterThan(lower.bbMiddle!);
    expect(lower.percentB!).toBeLessThanOrEqual(0.08);

    const upper = analyzeCandles("XAUUSD", makeCandles([...base, 3666]), "both", "yahoo");
    expect(upper.verdict).toBe("SELL");
    expect(upper.reason).toMatch(/^SELL — XAUUSD M1 BB\(20,2\) upper band: price 3666\.00 >= upper /);
    expect(upper.percentB!).toBeGreaterThanOrEqual(0.92);

    expect(mapSymbolTickers("XAUUSDm").yahoo).toBe("GC=F");
    expect(mapSymbolTickers("BTCUSD").binance).toBe("BTCUSDT");
    expect(mapSymbolTickers("EURUSD").yahoo).toBe("EURUSD=X");
  });

  it("M1 BB(20,2): HOLD inside the bands and HOLD on flat bands", () => {
    const inside = Array.from({ length: 25 }, (_, i) => 3658 + (i % 2 === 0 ? 0.6 : -0.6));
    const res = analyzeCandles("XAUUSD", makeCandles(inside), "both", "yahoo");
    expect(res.verdict).toBe("HOLD");
    expect(res.reason).toMatch(/^HOLD — XAUUSD M1 BB\(20,2\) inside bands: price /);
    expect(res.reason).toContain("lower ");
    expect(res.percentB!).toBeGreaterThan(0.08);
    expect(res.percentB!).toBeLessThan(0.92);

    const flat = analyzeCandles("XAUUSD", makeCandles(Array.from({ length: 25 }, () => 3657.1)), "both", "yahoo");
    expect(flat.verdict).toBe("HOLD");
    expect(flat.reason).toContain("flat bands");

    const few = analyzeCandles("XAUUSD", makeCandles([3657, 3658]), "both", "yahoo");
    expect(few.verdict).toBe("HOLD");
    expect(few.reason).toContain("not enough");
  });

  it("M1 BB(20,2): pinned direction HOLDs when the band touch is on the wrong side", () => {
    const base = Array.from({ length: 24 }, (_, i) => 3658 + (i % 2 === 0 ? 0.6 : -0.6));
    const sellOnly = analyzeCandles("XAUUSD", makeCandles([...base, 3650]), "sell", "yahoo");
    expect(sellOnly.verdict).toBe("HOLD");
    expect(sellOnly.reason.toLowerCase()).toContain("sell-only");
    const buyOnly = analyzeCandles("XAUUSD", makeCandles([...base, 3666]), "buy", "yahoo");
    expect(buyOnly.verdict).toBe("HOLD");
    expect(buyOnly.reason.toLowerCase()).toContain("buy-only");
    expect(analyzeCandles("XAUUSD", makeCandles([...base, 3650]), "buy", "yahoo").verdict).toBe("BUY");
    expect(analyzeCandles("XAUUSD", makeCandles([...base, 3666]), "sell", "yahoo").verdict).toBe("SELL");
  });

  it("detects real MT5 Android open positions (including broker suffixes) and skips duplicate trades", () => {
    const tradeTabWithOpen: TargetBox[] = [
      t("n_0_bottom_bar_trade", { label: "Trade", kind: "nav" }),
      t("n_9_menu_new_order", { label: "New Order", kind: "button" }),
      t("d_5_trades", { label: "XAUUSDm, buy 0.01 · 2651.20 -> 2652.10", text: "XAUUSDm, buy 0.01 · 2651.20 -> 2652.10", kind: "display", clickable: false }),
    ];
    const open = readOpenPositions(tradeTabWithOpen, "XAUUSD");
    expect(open.count).toBe(1);

    // Order ticket BUY BY MARKET / SELL BY MARKET buttons must NOT count as open positions
    const ticketOnly: TargetBox[] = [
      t("n_1_button_sell", { label: "SELL BY MARKET", text: "SELL BY MARKET", kind: "button" }),
      t("n_2_button_buy", { label: "BUY BY MARKET", text: "BUY BY MARKET", kind: "button" }),
      t("d_12_left_title", { label: "XAUUSD", text: "XAUUSD", kind: "display", clickable: false }),
    ];
    expect(readOpenPositions(ticketOnly, "XAUUSD").count).toBe(0);

    const job: Job = {
      id: "job-open-guard",
      name: "Main MT5 Trading",
      goal: "Trade XAUUSD",
      jobType: "trade",
      status: "running",
      stopType: "never",
      delaySeconds: 45,
      trade: {
        app: "MetaTrader 5",
        symbol: "XAUUSD",
        direction: "both",
        lotSize: 0.01,
        stopLoss: 2,
        takeProfit: 3,
        maxOpenTrades: 1,
        cooldownSeconds: 180,
        onlyOpenWhenNone: true,
      },
    };
    const res = planTradeStep({
      state: newTradeRunState(),
      job,
      targets: tradeTabWithOpen,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: Date.now(),
    });
    expect(res.plan.kind).toBe("done");
    if (res.plan.kind === "done") {
      expect(res.plan.goalDone).toBe(false);
      expect(res.plan.reason.toLowerCase()).toContain("already open");
    }
  });

  it("enforces cooldown strictly after lastTradeAt and blocks second entry in the same cycle", () => {
    const now = Date.now();
    const tradeTabEmpty: TargetBox[] = [
      t("n_0_bottom_bar_trade", { label: "Trade", kind: "nav" }),
      t("n_9_menu_new_order", { label: "New Order", kind: "button" }),
    ];
    const job: Job = {
      id: "job-cd-guard",
      name: "Main MT5 Trading",
      goal: "Trade XAUUSD",
      jobType: "trade",
      status: "running",
      stopType: "never",
      delaySeconds: 45,
      lastTradeAt: new Date(now - 30_000).toISOString(),
      trade: {
        app: "MetaTrader 5",
        symbol: "XAUUSD",
        direction: "both",
        lotSize: 0.01,
        stopLoss: 2,
        takeProfit: 3,
        maxOpenTrades: 1,
        cooldownSeconds: 180,
        onlyOpenWhenNone: true,
      },
    };
    const cdRes = planTradeStep({
      state: newTradeRunState(),
      job,
      targets: tradeTabEmpty,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: now,
    });
    expect(cdRes.plan.kind).toBe("done");
    if (cdRes.plan.kind === "done") {
      expect(cdRes.plan.reason.toLowerCase()).toContain("cooldown");
    }

    // Single entry per cycle guard
    const ticket: TargetBox[] = [
      t("n_1_button_sell", { label: "SELL BY MARKET", kind: "button" }),
      t("n_2_button_buy", { label: "BUY BY MARKET", kind: "button" }),
      t("n_8_amount_edit", { label: "volume", text: "0.01", kind: "input" }),
    ];
    const dupRes = planTradeStep({
      state: { ...newTradeRunState(), stage: "ticket", side: "Buy", filled: { volume: true, stopLoss: true, takeProfit: true }, orderSubmitted: true },
      job: { ...job, trade: { ...job.trade!, stopLoss: 0, takeProfit: 0 } },
      targets: ticket,
      source: "android",
      packageName: "net.metaquotes.metatrader5",
      nowMs: now,
    });
    expect(dupRes.plan.kind).toBe("done");
    if (dupRes.plan.kind === "done") {
      expect(dupRes.plan.reason.toLowerCase()).toContain("already submitted");
    }
  });

  it("seeds Main MT5 Trading idempotently (paused) and supports symbol & cooldown chat overrides", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarmview-main-mt5-"));
    try {
      const first = ensureMainMt5TradingJob(tmpDir);
      expect(first.seeded).toBe(true);
      expect(first.job.id).toBe(MAIN_MT5_TRADING_JOB_ID);
      expect(first.job.name).toBe("Main MT5 Trading");
      expect(first.job.status).toBe("paused");
      expect(first.job.trade?.cooldownSeconds).toBe(180);
      expect(first.job.trade?.onlyOpenWhenNone).toBe(true);

      // Second call is idempotent
      const second = ensureMainMt5TradingJob(tmpDir);
      expect(second.seeded).toBe(false);
      expect(loadAutomation(tmpDir).jobs?.length).toBe(1);

      // Chat overrides: switch symbol, lot size, SL, TP, cooldown
      const parsed = parseTradeMessage(
        "switch to BTCUSD, use 0.02 lots, SL 5, TP 10, cooldown 5 min",
        first.job.trade!,
      );
      expect(parsed.understood).toBe(true);
      expect(parsed.updates.symbol).toBe("BTCUSD");
      expect(parsed.updates.lotSize).toBe(0.02);
      expect(parsed.updates.stopLoss).toBe(5);
      expect(parsed.updates.takeProfit).toBe(10);
      expect(parsed.updates.cooldownSeconds).toBe(300);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
