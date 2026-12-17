import { describe, expect, it } from "vitest";
import { PaperLedger } from "../src/ledger";

const DAY = Date.UTC(2026, 0, 15, 12, 0, 0);

describe("PaperLedger", () => {
  it("opens lots on the first fill and counts open positions", () => {
    const ledger = new PaperLedger();
    const result = ledger.applyFill({ side: "BUY", price: 100, sizeUsd: 100, ts: new Date(DAY).toISOString(), now: DAY });
    expect(result).toEqual({ realizedPnl: 0, opened: true });
    expect(ledger.openPositions()).toBe(1);

    ledger.applyFill({ side: "BUY", price: 110, sizeUsd: 50, ts: new Date(DAY).toISOString(), now: DAY });
    expect(ledger.openPositions()).toBe(2);
  });

  it("closes the oldest opposing lot and realises PnL (FIFO)", () => {
    const ledger = new PaperLedger();
    const ts = new Date(DAY).toISOString();
    ledger.applyFill({ side: "BUY", price: 100, sizeUsd: 100, ts, now: DAY });
    ledger.applyFill({ side: "BUY", price: 200, sizeUsd: 100, ts, now: DAY });
    expect(ledger.openPositions()).toBe(2);

    // Sell at 120 closes the first lot (bought at 100): 1 unit * 20 = +20.
    const closed = ledger.applyFill({ side: "SELL", price: 120, sizeUsd: 120, ts, now: DAY });
    expect(closed.opened).toBe(false);
    expect(closed.realizedPnl).toBeCloseTo(20, 6);
    expect(ledger.openPositions()).toBe(1);
    expect(ledger.realizedPnl(DAY)).toBeCloseTo(20, 6);
    expect(ledger.realizedDailyLossUsd(DAY)).toBe(0);
  });

  it("realises losses on short lots and reports daily loss", () => {
    const ledger = new PaperLedger();
    const ts = new Date(DAY).toISOString();
    ledger.applyFill({ side: "SELL", price: 100, sizeUsd: 100, ts, now: DAY });
    // Buy back at 110: qty = 1, loss = (100 - 110) * 1 = -10.
    const closed = ledger.applyFill({ side: "BUY", price: 110, sizeUsd: 110, ts, now: DAY });
    expect(closed.realizedPnl).toBeCloseTo(-10, 6);
    expect(ledger.realizedDailyLossUsd(DAY)).toBeCloseTo(10, 6);
  });

  it("resets realised PnL on a new UTC day", () => {
    const ledger = new PaperLedger();
    const ts = new Date(DAY).toISOString();
    ledger.applyFill({ side: "SELL", price: 100, sizeUsd: 100, ts, now: DAY });
    ledger.applyFill({ side: "BUY", price: 110, sizeUsd: 110, ts, now: DAY });
    expect(ledger.realizedDailyLossUsd(DAY)).toBeCloseTo(10, 6);
    expect(ledger.realizedDailyLossUsd(DAY + 86_400_000)).toBe(0);
  });

  it("records fills in order", () => {
    const ledger = new PaperLedger();
    ledger.recordFill({
      id: "fill-1",
      runId: "run-1",
      signalId: "s-1",
      eventId: "e-1",
      seq: 1,
      ts: new Date(DAY).toISOString(),
      side: "BUY",
      price: 100,
      sizeUsd: 25,
      source: "human",
    });
    expect(ledger.getFills()).toHaveLength(1);
    expect(ledger.getFills()[0]?.id).toBe("fill-1");
  });
});
