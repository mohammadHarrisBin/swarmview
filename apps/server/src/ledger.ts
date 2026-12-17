import type { PaperFill } from "@swarmview/protocol";

export interface LedgerLot {
  side: "BUY" | "SELL";
  price: number;
  sizeUsd: number;
  ts: string;
}

export interface LedgerApplyResult {
  realizedPnl: number;
  opened: boolean;
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * In-memory paper ledger. Trades are paper-only; nothing here ever touches a
 * real exchange. Open lots are FIFO; an opposite-side fill closes the oldest
 * opposing lot and realises PnL, otherwise it opens a new lot.
 */
export class PaperLedger {
  private lots: LedgerLot[] = [];
  private fills: PaperFill[] = [];
  private realizedPnlToday = 0;
  private currentDay = "";

  private rollDay(now: number): void {
    const key = dayKey(now);
    if (this.currentDay !== key) {
      this.currentDay = key;
      this.realizedPnlToday = 0;
    }
  }

  applyFill(input: {
    side: "BUY" | "SELL";
    price: number;
    sizeUsd: number;
    ts: string;
    now?: number;
  }): LedgerApplyResult {
    const now = input.now ?? Date.parse(input.ts);
    this.rollDay(Number.isFinite(now) ? now : Date.now());
    const oppositeIndex = this.lots.findIndex((lot) => lot.side !== input.side);
    if (oppositeIndex === -1) {
      this.lots.push({ side: input.side, price: input.price, sizeUsd: input.sizeUsd, ts: input.ts });
      return { realizedPnl: 0, opened: true };
    }
    const lot = this.lots[oppositeIndex];
    if (!lot) return { realizedPnl: 0, opened: false };
    this.lots.splice(oppositeIndex, 1);
    const quantity = lot.sizeUsd / lot.price;
    const realizedPnl =
      lot.side === "BUY"
        ? (input.price - lot.price) * quantity
        : (lot.price - input.price) * quantity;
    this.realizedPnlToday += realizedPnl;
    return { realizedPnl, opened: false };
  }

  recordFill(fill: PaperFill): void {
    this.fills.push(fill);
  }

  openPositions(): number {
    return this.lots.length;
  }

  realizedDailyLossUsd(now: number = Date.now()): number {
    this.rollDay(now);
    return Math.max(0, -this.realizedPnlToday);
  }

  realizedPnl(now: number = Date.now()): number {
    this.rollDay(now);
    return this.realizedPnlToday;
  }

  getFills(): PaperFill[] {
    return [...this.fills];
  }
}
