import type { BridgeAction, Job, TargetBox, TargetSource, TradeConfig, TradeDirection } from "@swarmview/protocol";
import type { PhoneState } from "./phone";

/* -------------------------------------------------------------------------- */
/* Trade job step planner                                                      */
/* -------------------------------------------------------------------------- */

export type TradeStage = "observe" | "ticket" | "symbolPicker" | "confirm" | "result" | "closePosition" | "closeConfirm";

export type TradeNeed = "newOrder" | "symbolSelector" | "symbolPick" | "volume" | "stopLoss" | "takeProfit" | "buy" | "sell" | "confirm" | "tradeTab" | "closePosition" | "closeConfirm";

/** State changes the engine applies after a proposed trade action executes. */
export interface TradeAfter {
  stage?: TradeStage;
  filled?: "volume" | "stopLoss" | "takeProfit";
  actionLabel?: string;
  triedTradeTab?: boolean;
  closing?: boolean;
  symbolPicked?: boolean;
  symbolTyped?: string;
  symbolTried?: boolean;
  orderSubmitted?: boolean;
}

export interface LiveQuote {
  bid: number;
  ask: number;
  precision: number;
}

export interface TradeRunState {
  stage: TradeStage;
  /** Plain summary of what the job saw before acting (open positions). */
  observed?: string;
  openBefore?: number;
  side?: "Buy" | "Sell";
  effective?: TradeConfig;
  filled: { volume?: boolean; stopLoss?: boolean; takeProfit?: boolean };
  resolved: Partial<Record<TradeNeed, string>>;
  actions: string[];
  /** Entry price read from the ticket/position screen when present. */
  entry?: number;
  /** Live Bid/Ask quote captured from MT5 Quotes or Order Ticket. */
  liveQuote?: LiveQuote;
  /** True when liveQuote came from market-analysis candles instead of the MT5 screen. */
  liveQuoteFromAnalysis?: boolean;
  /** Exact price strings calculated for Stop Loss and Take Profit. */
  computedSl?: string;
  computedTp?: string;
  /** True once real market analysis has run for this cycle. */
  analysisDone?: boolean;
  /** Human-readable rationale from market analysis. */
  analysisReason?: string;
  /** True once BUY/SELL was tapped in this cycle (guarantees single entry + strict cooldown). */
  orderSubmitted?: boolean;
  /** True after tapping the Trade tab once, to avoid nav loops. */
  triedTradeTab?: boolean;
  /** True when this run is closing an existing position. */
  closing?: boolean;
  /** True when the ticket is known to show the configured symbol. */
  symbolPicked?: boolean;
  /** True after the symbol selector was opened once (no retry loop). */
  symbolTried?: boolean;
  /** Text already typed into the symbol search box. */
  symbolTyped?: string;
}

export function newTradeRunState(): TradeRunState {
  return { stage: "observe", filled: {}, resolved: {}, actions: [] };
}

export type TradeStep =
  | {
      kind: "propose";
      action: BridgeAction;
      targetId: string;
      text?: string;
      reason: string;
      confidence: number;
      /** Engine applies this after the action is executed. */
      after?: TradeAfter;
    }
  | {
      kind: "pick_control";
      need: TradeNeed;
      title: string;
      expectedAction: "TAP" | "TEXT_INPUT";
      text?: string;
      reason: string;
      failMessage: string;
    }
  | { kind: "done"; goalDone: boolean; reason: string };

export interface TradePlanInput {
  state: TradeRunState;
  job: Job;
  targets: TargetBox[];
  source: TargetSource;
  phoneState?: PhoneState;
  packageName?: string;
  nowMs: number;
  /** Targets already vetoed by risk in this run; the planner will not pick them again. */
  vetoedTargets?: ReadonlySet<string>;
}

function hay(target: TargetBox): string {
  return `${target.targetId} ${target.label ?? ""}`.toLowerCase();
}

/** Reads the account type shown on the MetaTrader screen. Safety guard: real accounts are refused. */
export function detectAccountType(targets: TargetBox[]): "real" | "demo" | "unknown" {
  const text = targets
    .map((target) => `${target.label ?? ""} ${target.text ?? ""} ${target.targetId}`)
    .join(" ")
    .toLowerCase();
  if (/\b(real\s+account|live\s+account|\breal\b)/i.test(text)) return "real";
  if (/\bdemo\b/i.test(text)) return "demo";
  return "unknown";
}

/** Reads an entry/open price from the screen when the app shows one. */
export function localDay(nowMs: number): string {
  const date = new Date(nowMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function readEntryPrice(targets: TargetBox[]): number | undefined {
  for (const target of targets) {
    const text = `${target.label ?? ""} ${target.text ?? ""}`;
    if (/\b(stop|take|sl|tp)\b/i.test(text)) continue;
    const match = /(?:entry|open(?:ing)?\s+price|price|rate)\s*[:=]?\s*(\d+(?:\.\d+)?)/i.exec(text) ?? /\bat\s+(\d+(?:\.\d+)?)/i.exec(text);
    if (match?.[1]) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return undefined;
}

/** Standard MT5 contract size (units per 1.00 lot) for common symbols. */
export function contractSizeForSymbol(symbol: string): number {
  const s = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.startsWith("XAU") || s.startsWith("GOLD")) return 100;
  if (s.startsWith("XAG") || s.startsWith("SILVER")) return 5000;
  if (/^(BTC|ETH|SOL|XRP|LTC|ADA|DOGE|BNB|US30|US500|SPX|NAS|USTEC|NDX|GER|DAX|UK100|JP225)/.test(s)) return 1;
  if (/^(EUR|GBP|AUD|NZD|USD|CAD|CHF|JPY)[A-Z]{3}/.test(s)) return 100_000;
  return 100;
}

function decimalsInPrice(raw: string): number {
  const dot = raw.indexOf(".");
  if (dot === -1) return 2;
  const frac = raw.slice(dot + 1).replace(/[^0-9]/g, "");
  return Math.max(1, Math.min(5, frac.length || 2));
}

function parseQuoteNumber(raw: string): { value: number; precision: number } | null {
  const cleaned = raw.replace(/\s+/g, "").replace(/,/g, "");
  const m = /^(\d+\.\d{1,5})$/.exec(cleaned);
  if (!m?.[1]) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return { value, precision: decimalsInPrice(m[1]) };
}

/**
 * Extracts live Bid & Ask prices from MT5 Android nodes (Order Ticket or Quotes).
 * Ignores volume step buttons (-0.5, -0.01, +0.01, etc.), Balance/Equity rows, and SL/TP inputs.
 */
export function readLiveQuote(targets: TargetBox[], symbol?: string): LiveQuote | undefined {
  let explicitBid: { value: number; precision: number } | undefined;
  let explicitAsk: { value: number; precision: number } | undefined;

  for (const target of targets) {
    if (target.kind === "input") continue;
    const id = target.targetId.toLowerCase();
    const rawText = `${target.label ?? ""} ${target.text ?? ""}`.trim();
    if (/\b(balance|equity|margin|free|stop|take|sl|tp|volume|lot)\b/i.test(rawText)) continue;

    // 1. Explicit "Bid 2651.00" / "Ask 2651.20" text or viewId
    const bidInline = /\bbid\b[^0-9]{0,6}(\d+\.\d{1,5})/i.exec(rawText);
    const askInline = /\bask\b[^0-9]{0,6}(\d+\.\d{1,5})/i.exec(rawText);
    if (bidInline?.[1]) {
      const p = parseQuoteNumber(bidInline[1]);
      if (p) explicitBid = p;
    }
    if (askInline?.[1]) {
      const p = parseQuoteNumber(askInline[1]);
      if (p) explicitAsk = p;
    }
    if (/\bbid\b|_bid\b/.test(id)) {
      const m = /(\d+\.\d{1,5})/.exec(rawText);
      const p = m?.[1] ? parseQuoteNumber(m[1]) : null;
      if (p) explicitBid = p;
    }
    if (/\bask\b|_ask\b/.test(id)) {
      const m = /(\d+\.\d{1,5})/.exec(rawText);
      const p = m?.[1] ? parseQuoteNumber(m[1]) : null;
      if (p) explicitAsk = p;
    }

    // 2. Quotes row containing the symbol + two decimal prices (e.g. "XAUUSDm 2651.00 2651.20")
    if (symbol && textHasSymbol(rawText, symbol)) {
      const nums = [...rawText.matchAll(/(?<![+-])\b(\d+\.\d{1,5})\b/g)]
        .map((m) => (m[1] ? parseQuoteNumber(m[1]) : null))
        .filter((x): x is { value: number; precision: number } => x !== null && x.value > 0.05);
      if (nums.length >= 2) {
        const b = nums[0]!;
        const a = nums[1]!;
        if (a.value >= b.value && (a.value - b.value) / b.value < 0.05) {
          return { bid: b.value, ask: a.value, precision: Math.max(b.precision, a.precision) };
        }
      }
    }
  }

  if (explicitBid && explicitAsk && explicitAsk.value >= explicitBid.value) {
    return {
      bid: explicitBid.value,
      ask: explicitAsk.value,
      precision: Math.max(explicitBid.precision, explicitAsk.precision),
    };
  }

  // 3. Pair of adjacent display price TextViews on the same horizontal row (MT5 Order Ticket Bid | Ask)
  const priceCandidates: Array<{ target: TargetBox; value: number; precision: number; cx: number; cy: number }> = [];
  for (const target of targets) {
    if (target.kind === "input") continue;
    const id = target.targetId.toLowerCase();
    if (/button_back|button_forward|amount_edit|price_edit|bottom_bar|margin|balance|equity/.test(id)) continue;
    const raw = (target.text ?? target.label ?? "").trim();
    if (/^[+-]/.test(raw)) continue;
    const parsed = parseQuoteNumber(raw);
    if (!parsed) continue;
    // Ignore typical lot step numbers (0.01, 0.1, 0.5)
    if (parsed.value <= 0.5 && /^(0\.01|0\.05|0\.10?|0\.20?|0\.50?)$/.test(raw.trim())) continue;
    priceCandidates.push({
      target,
      value: parsed.value,
      precision: parsed.precision,
      cx: target.x + target.w / 2,
      cy: target.y + target.h / 2,
    });
  }
  for (let i = 0; i < priceCandidates.length; i++) {
    for (let j = i + 1; j < priceCandidates.length; j++) {
      const a0 = priceCandidates[i]!;
      const b0 = priceCandidates[j]!;
      if (Math.abs(a0.cy - b0.cy) > 0.08) continue;
      const [left, right] = a0.cx <= b0.cx ? [a0, b0] : [b0, a0];
      if (right.value >= left.value && (right.value - left.value) / left.value < 0.05) {
        return {
          bid: left.value,
          ask: right.value,
          precision: Math.max(left.precision, right.precision),
        };
      }
    }
  }

  // 4. Single explicit entry/price label fallback
  const singleEntry = readEntryPrice(targets);
  if (singleEntry !== undefined) {
    const rawMatch = targets
      .map((t) => `${t.label ?? ""} ${t.text ?? ""}`)
      .map((s) => /(?:entry|open(?:ing)?\s+price|price|rate)\s*[:=]?\s*(\d+\.\d{1,5})/i.exec(s)?.[1])
      .find(Boolean);
    return { bid: singleEntry, ask: singleEntry, precision: rawMatch ? decimalsInPrice(rawMatch) : 2 };
  }
  return undefined;
}

export type ComputedPriceLevels =
  | {
      ok: true;
      entry: number;
      precision: number;
      slPrice?: number;
      tpPrice?: number;
      slText?: string;
      tpText?: string;
      slDistance?: number;
      tpDistance?: number;
    }
  | { ok: false; reason: string };

/**
 * Computes real MT5 Stop Loss & Take Profit price levels from live Bid/Ask and configured $ risk/reward.
 * Never returns literal 2 or 3; fails safely with a plain-English reason if prices fail sanity checks.
 */
export function computeTradePriceLevels(input: {
  symbol: string;
  side: "Buy" | "Sell";
  lotSize: number;
  stopLoss: number;
  takeProfit: number;
  quote: LiveQuote;
}): ComputedPriceLevels {
  const { symbol, side, lotSize, stopLoss, takeProfit, quote } = input;
  const entry = side === "Buy" ? quote.ask : quote.bid;
  const precision = quote.precision;
  if (!Number.isFinite(entry) || entry <= 0) {
    return { ok: false, reason: `Blocked: invalid live ${side === "Buy" ? "Ask" : "Bid"} price (${entry}) for ${symbol}.` };
  }
  const contractSize = contractSizeForSymbol(symbol);
  const perUnitValue = lotSize * contractSize;
  if (!Number.isFinite(perUnitValue) || perUnitValue <= 0) {
    return { ok: false, reason: `Blocked: invalid lot size (${lotSize}) for ${symbol}.` };
  }

  let slDistance: number | undefined;
  let tpDistance: number | undefined;
  let slPrice: number | undefined;
  let tpPrice: number | undefined;

  if (stopLoss > 0) {
    slDistance = stopLoss / perUnitValue;
    slPrice = side === "Buy" ? entry - slDistance : entry + slDistance;
    if (!Number.isFinite(slPrice) || slPrice <= 0) {
      return {
        ok: false,
        reason: `Blocked: calculated Stop Loss (${slPrice}) is not positive for ${symbol} at ${entry.toFixed(precision)}.`,
      };
    }
    if (side === "Buy" ? !(slPrice < entry) : !(slPrice > entry)) {
      return {
        ok: false,
        reason: `Blocked: Stop Loss (${slPrice.toFixed(precision)}) is on the wrong side of ${side} entry ${entry.toFixed(precision)}.`,
      };
    }
  }

  if (takeProfit > 0) {
    tpDistance = takeProfit / perUnitValue;
    tpPrice = side === "Buy" ? entry + tpDistance : entry - tpDistance;
    if (!Number.isFinite(tpPrice) || tpPrice <= 0) {
      return {
        ok: false,
        reason: `Blocked: calculated Take Profit (${tpPrice}) is not positive for ${symbol} at ${entry.toFixed(precision)}.`,
      };
    }
    if (side === "Buy" ? !(tpPrice > entry) : !(tpPrice < entry)) {
      return {
        ok: false,
        reason: `Blocked: Take Profit (${tpPrice.toFixed(precision)}) is on the wrong side of ${side} entry ${entry.toFixed(precision)}.`,
      };
    }
  }

  return {
    ok: true,
    entry,
    precision,
    ...(slPrice !== undefined ? { slPrice, slText: slPrice.toFixed(precision), slDistance } : {}),
    ...(tpPrice !== undefined ? { tpPrice, tpText: tpPrice.toFixed(precision), tpDistance } : {}),
  };
}

/** Detects real MT5 Android order rejection / error banners so we report the true reason instead of guessing. */
export function detectMt5Error(targets: TargetBox[]): string | undefined {
  const errPattern = /\b(invalid stops|invalid s\/l or t\/p|not enough money|market is closed|off quotes|trade is disabled|invalid volume|autotrading disabled|no connection|requote|invalid price)\b/i;
  for (const target of targets) {
    const label = (target.label ?? "").trim();
    const raw = (target.text ?? "").trim();
    const text = label && raw && label !== raw ? `${label} ${raw}` : (raw || label);
    const match = errPattern.exec(text);
    if (match) return text.slice(0, 140);
  }
  return undefined;
}

function nodeText(target: TargetBox): string {
  const label = (target.label ?? "").trim();
  const raw = (target.text ?? "").trim();
  return label && raw && label !== raw ? `${label} ${raw}` : raw || label;
}

/** True on the MT5 Android Charts tab (chart tools / chart order buttons), which is NOT the Order Ticket. */
export function isMt5ChartScreen(targets: TargetBox[]): boolean {
  return targets.some((target) => {
    const id = target.targetId.toLowerCase();
    if (/chart_info|menu_cross|menu_indicators|chart_period|menu_chart_/.test(id)) return true;
    const text = nodeText(target).trim().toLowerCase();
    return /^(crosshair|indicators|time ?frames|pending order)$/.test(text);
  });
}

/** True only on the real MT5 Order Ticket (Market Execution / volume / SL / TP inputs / BUY|SELL BY MARKET). */
export function isOnOrderTicket(input: TradePlanInput): boolean {
  if (isMt5ChartScreen(input.targets)) return false;
  return input.targets.some((target) => {
    const id = target.targetId.toLowerCase();
    if (/order_type|amount_edit|price_edit|button_buy|button_sell|order_symbol|fill_policy/.test(id)) return true;
    const text = nodeText(target).toLowerCase();
    return /market execution|\b(buy|sell)\s+by\s+market\b|instant execution/.test(text);
  });
}

function isClickable(target: TargetBox, input?: TradePlanInput): boolean {
  if (target.clickable === false) return false;
  if (input?.vetoedTargets?.has(target.targetId)) return false;
  return true;
}

export function screenSummary(targets: TargetBox[]): string {
  const labels = targets
    .filter((target) => target.clickable !== false || target.kind === "display")
    .map((target) => (target.label ?? target.text ?? target.targetId).trim().replace(/\s+/g, " "))
    .filter(Boolean);
  const unique = [...new Set(labels)].slice(0, 12);
  return unique.length > 0 ? unique.join(", ") : "no readable controls";
}

function isOnMt5(input: TradePlanInput): boolean {
  if (input.source === "web") return input.phoneState?.screen === "mt5";
  if (input.packageName) {
    const pkg = input.packageName.toLowerCase();
    if (pkg.includes("metatrader") || pkg.includes("metaquotes")) return true;
  }
  const hasBalanceAndEquity =
    input.targets.some((t) => /balance/i.test(hay(t))) &&
    input.targets.some((t) => /equity|margin_free/i.test(hay(t)));
  if (hasBalanceAndEquity) return true;
  return input.targets.some((target) => {
    const h = hay(target);
    return (
      h.includes("metatrader") ||
      h.includes("mt5") ||
      h.includes("xauusd") ||
      h.includes("bottom_bar_quotes") ||
      h.includes("bottom_bar_chart") ||
      h.includes("bottom_bar_trade") ||
      h.includes("bottom_bar_history") ||
      h.includes("menu_new_order") ||
      h.includes("margin_free_title") ||
      h.includes("drawer_item_algo_trading")
    );
  });
}

/** True for a position row like "XAUUSD Buy 0.01" — never an input field. */
function looksLikePositionRow(target: TargetBox): boolean {
  const text = `${target.label ?? ""} ${target.text ?? ""}`;
  return /\b(buy|sell)\b/i.test(text) && /\d/.test(text);
}

function findField(input: TradePlanInput, kind: "volume" | "stopLoss" | "takeProfit"): TargetBox | undefined {
  const resolved = input.state.resolved[kind];
  if (resolved) {
    const found = input.targets.find((target) => target.targetId === resolved && isClickable(target, input));
    if (found) return found;
  }
  const patterns: Record<typeof kind, RegExp> = {
    volume: /volume|lots?|lot\s*size|amount_edit|mt5_vol|\bqty\b/,
    stopLoss: /stop\s*loss|\bsl\b|mt5_sl|stoploss/,
    takeProfit: /take\s*profit|\btp\b|mt5_tp|takeprofit/,
  };
  const isStepOrSummary = (target: TargetBox): boolean =>
    /button_back|button_forward|n_5_trades|margin_free|bottom_bar/.test(target.targetId.toLowerCase());
  const direct = input.targets.find((target) => {
    if (!isClickable(target, input) || isStepOrSummary(target)) return false;
    if (looksLikePositionRow(target)) return false;
    const h = hay(target);
    if (kind === "volume" && /stop|take|profit|loss/.test(h)) return false;
    if (patterns[kind].test(h) && (target.kind === "input" || target.kind === "button" || target.kind === "other" || target.kind === undefined)) {
      return true;
    }
    return false;
  }) ?? input.targets.find((target) => isClickable(target, input) && !isStepOrSummary(target) && target.kind !== "row" && target.kind !== "display" && !looksLikePositionRow(target) && patterns[kind].test(hay(target)));
  if (direct) return direct;

  // Real MT5 Android order tickets have two price_edit fields side-by-side (left = SL, right = TP).
  if (kind === "stopLoss" || kind === "takeProfit") {
    const priceEdits = input.targets
      .filter((t) => isClickable(t, input) && /price_edit/i.test(t.targetId))
      .sort((a, b) => a.x - b.x);
    if (priceEdits.length >= 2) {
      return kind === "stopLoss" ? priceEdits[0] : priceEdits[1];
    }
  }

  // Real MT5 tickets show a separate label ("Volume", "Stop Loss", "Take Profit")
  // next to an input that has no hint. Pick the nearest input field to that label.
  const labelTarget = input.targets.find((target) => {
    if (target.kind === "input") return false;
    const text = `${target.label ?? ""} ${target.text ?? ""}`.toLowerCase();
    if (kind === "volume" && /stop|take|profit|loss/.test(text)) return false;
    return patterns[kind].test(text);
  });
  if (!labelTarget) return undefined;
  const lx = labelTarget.x + labelTarget.w / 2;
  const ly = labelTarget.y + labelTarget.h / 2;
  const fields = input.targets.filter(
    (target) => isClickable(target, input) && (target.kind === "input" || target.kind === "other") && !looksLikePositionRow(target),
  );
  let best: { target: TargetBox; score: number } | undefined;
  for (const field of fields) {
    const fx = field.x + field.w / 2;
    const fy = field.y + field.h / 2;
    const dx = fx - lx;
    const dy = fy - ly;
    // Prefer fields below or to the right of the label, then the closest one.
    const score = Math.abs(dx) + Math.abs(dy) + (dy < -0.02 ? 0.5 : 0) + (dx < -0.05 ? 0.5 : 0);
    if (!best || score < best.score) best = { target: field, score };
  }
  return best?.target;
}

function findButton(input: TradePlanInput, kind: "newOrder" | "buy" | "sell" | "confirm"): TargetBox | undefined {
  const resolved = input.state.resolved[kind];
  if (resolved) {
    const found = input.targets.find((target) => target.targetId === resolved && isClickable(target, input));
    if (found) return found;
  }
  const patterns: Record<typeof kind, RegExp> = {
    newOrder: /new[\s_]*order|open[\s_]*order|place[\s_]*order|order[\s_]*ticket|menu_new_order|mt5_new_order/,
    buy: /\bbuy\b|button_buy|mt5_buy/,
    sell: /\bsell\b|button_sell|mt5_sell/,
    // MT5 confirmation dialogs use different words: OK, Yes, Confirm, Place, Submit, Accept.
    confirm: /\bconfirm\b|\bplace\b|\bok\b|\byes\b|\bsubmit\b|\baccept\b|\bexecute\b|mt5_confirm/,
  };
  return input.targets.find((target) => {
    if (!isClickable(target, input)) return false;
    // A position row ("XAUUSD Buy 0.01") is never the Buy/Sell order button.
    if ((kind === "buy" || kind === "sell") && looksLikePositionRow(target)) return false;
    const h = hay(target);
    if (patterns[kind].test(h)) return true;
    // Fall back to visible text for targets whose label is generic.
    return typeof target.text === "string" && patterns[kind].test(target.text.toLowerCase()) && target.kind !== "display";
  });
}

/* --------------------------- Symbol helpers --------------------------- */

const SYMBOL_NOISE = new Set([
  "VOLUME", "MARKET", "LIMIT", "STOP", "LOSS", "PROFIT", "TICKET", "ORDER", "PRICE", "ACCOUNT",
  "DEMO", "REAL", "INSTANT", "PENDING", "DEVIATION", "COMMENT", "SYMBOL", "MARGIN", "BALANCE",
  "EQUITY", "TOTAL", "SWAP", "COMMISSION", "TYPES", "FILLING", "SEARCH", "CANCEL", "CONFIRM",
  "CLOSE", "TRADE", "QUOTES", "HISTORY", "CHART", "POSITIONS", "SETTINGS", "MESSAGES", "NEW",
]);

const SYMBOL_ROOT = /(USD|JPY|EUR|GBP|AUD|CAD|CHF|NZD|XAU|XAG|XPT|BTC|ETH|US30|US500|NAS|SPX|GER|UK100|OIL)/;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when text names the symbol (allows a broker suffix like XAUUSD.a or XAUUSDm). */
export function textHasSymbol(text: string, symbol: string): boolean {
  const upper = text.toUpperCase();
  const sym = symbol.trim().toUpperCase();
  if (!sym) return false;
  const re = new RegExp(`(^|[^A-Z0-9])${escapeRegex(sym)}([.A-Za-z]{0,3})?([^A-Z0-9]|$)`);
  if (re.test(upper)) return true;
  return sym === "XAUUSD" && /\bGOLD\b/.test(upper);
}

/** Uppercase symbol-like tokens on a screen (e.g. EURUSD), ignoring UI words. */
function symbolTokens(texts: string[]): string[] {
  const out = new Set<string>();
  for (const text of texts) {
    const matches = text.match(/\b[A-Za-z]{2,8}[0-9]{0,2}(?:\.[A-Za-z]{1,3})?\b/g) ?? [];
    for (const raw of matches) {
      const token = raw.toUpperCase();
      const base = token.replace(/\..*$/, "");
      if (base.length < 4 || SYMBOL_NOISE.has(base)) continue;
      if (!SYMBOL_ROOT.test(base)) continue;
      out.add(token);
    }
  }
  return [...out];
}

/** Clickable control that opens the symbol list (the symbol field or a symbol/instrument button). */
function findSymbolSelector(input: TradePlanInput, currentSymbol: string): TargetBox | undefined {
  return input.targets.find((target) => {
    if (!isClickable(target, input)) return false;
    if (/order_symbol|symbol_button/i.test(target.targetId)) return true;
    const text = `${target.label ?? ""} ${target.text ?? ""}`;
    if (textHasSymbol(text, currentSymbol)) return true;
    return target.kind !== "display" && /\bsymbol\b|\binstrument\b|\bmarket\s+watch\b/i.test(text);
  });
}

/** The configured symbol row in the symbol list. */
function findSymbolInList(input: TradePlanInput, symbol: string): TargetBox | undefined {
  return input.targets.find((target) => {
    if (target.kind === "input") return false;
    const text = `${target.label ?? ""} ${target.text ?? ""}`;
    return textHasSymbol(text, symbol) && target.clickable !== false;
  });
}

/** Search box on the symbol list, if the list shows one. */
function findSymbolSearch(input: TradePlanInput): TargetBox | undefined {
  const inputs = input.targets.filter((target) => isClickable(target, input) && target.kind === "input");
  return (
    inputs.find((target) => /search|find|look\s*up|market\s*watch|symbol/i.test(`${hay(target)} ${target.text ?? ""}`.toLowerCase())) ??
    inputs[0]
  );
}

/** Finds the Trade tab in the MetaTrader bottom navigation (Trade / Quotes / History / Chart). */
function findTradeTab(input: TradePlanInput): TargetBox | undefined {
  const navLabels = input.targets.filter((target) => /\b(quotes|history|chart)\b/i.test(`${target.label ?? ""} ${target.text ?? ""}`));
  const trade = input.targets.find((target) => {
    if (!isClickable(target, input)) return false;
    const label = `${target.label ?? ""} ${target.text ?? ""}`.trim();
    return /^trade\b/i.test(label) || /\btrade\s+tab\b/i.test(label) || /trade_tab|bottom_bar_trade/.test(target.targetId);
  });
  if (trade) return trade;
  return navLabels.length >= 2 ? input.targets.find((target) => isClickable(target, input) && /\btrade\b/i.test(`${target.label ?? ""}`)) : undefined;
}

function findCloseButton(input: TradePlanInput): TargetBox | undefined {
  return input.targets.find((target) => {
    if (!isClickable(target, input)) return false;
    const label = `${target.label ?? ""} ${target.text ?? ""}`.toLowerCase();
    return /\bclose\s+(position|trade|order)\b/.test(label) || /^close\b/.test(label.trim()) || /mt5_close/.test(target.targetId);
  });
}

function findPositionRow(input: TradePlanInput, symbol: string): TargetBox | undefined {
  const wanted = symbol.trim().toUpperCase();
  return input.targets.find((target) => {
    if (!isClickable(target, input)) return false;
    if (target.kind === "input" || target.kind === "display") return false;
    const text = `${target.label ?? ""} ${target.text ?? ""}`.toUpperCase();
    return text.includes(wanted) && (/\b(BUY|SELL)\b/.test(text) || /\d+(?:\.\d+)?\s*LOTS?\b/.test(text));
  });
}

/** Counts open trades for the configured symbol from the registered screen targets. */
export function readOpenPositions(targets: TargetBox[], symbol: string): { count: number; summary: string } {
  const wanted = symbol.trim().toUpperCase();
  const labels = targets.map((target) => `${target.targetId} ${target.label ?? ""} ${target.text ?? ""}`.trim());
  for (const text of labels) {
    const match = /open\s+positions?\s*[:\-]?\s*(\d+)(.*)$/i.exec(text);
    if (match) {
      const listed = Number(match[1]);
      const rest = (match[2] ?? "").replace(/^\s*[·:\-]\s*/, "").trim();
      const chunks = rest
        .split("·")
        .map((chunk) => {
          const clean = chunk.replace(/([A-Z]{3,}[A-Z0-9]*\s+(?:Buy|Sell)\s+[\d.]+\s+SL\s+[\d.]+\s+TP\s+[\d.]+).*$/i, "$1").trim();
          return clean;
        })
        .filter(Boolean);
      const summaryRest = chunks.join(" · ");
      const count = chunks.length > 0 ? chunks.filter((chunk) => chunk.toUpperCase().includes(wanted)).length : Number.isFinite(listed) ? listed : 0;
      const summary =
        summaryRest.length > 0
          ? count > 0
            ? `${count} open position${count === 1 ? "" : "s"} · ${summaryRest}`
            : `0 open positions for ${wanted} (screen: ${summaryRest})`
          : `${count} open position${count === 1 ? "" : "s"}`;
      return { count, summary };
    }
  }
  // Generic & real MT5 Android Trade tab rows: e.g. "XAUUSDm, buy 0.01" or "XAUUSD sell 0.01"
  // (can be clickable row/button OR non-clickable display text, or inside n_5_trades).
  // Strictly exclude Order Ticket buttons ("BUY BY MARKET" / "SELL BY MARKET") and inputs.
  let count = 0;
  for (const target of targets) {
    if (target.kind === "input") continue;
    const id = target.targetId.toLowerCase();
    if (/button_buy|button_sell|order_type|price_edit|amount_edit/.test(id)) continue;
    const lbl = (target.label ?? "").trim();
    const raw = (target.text ?? "").trim();
    const text = lbl && raw && lbl !== raw ? `${lbl} ${raw}` : (raw || lbl);
    if (!text) continue;
    if (/\b(buy|sell)\s+by\s+market\b/i.test(text)) continue;
    if (/\bopen\s+positions?\s*[:\-]?\s*0\b/i.test(text)) continue;
    if (!textHasSymbol(text, symbol)) continue;
    const hasSideOrLot =
      /\b(buy|sell)\s+\d+(?:\.\d+)?/i.test(text) ||
      /\b(buy|sell)\b/i.test(text) && /\d+(?:\.\d+)?/.test(text) ||
      /\d+(?:\.\d+)?\s*lots?\b/i.test(text);
    if (!hasSideOrLot) continue;
    // Count multiple position entries if packed into a single container node (like n_5_trades).
    const multi = text.match(/\b(?:buy|sell)\s+\d+(?:\.\d+)?/gi);
    count += multi && multi.length > 1 ? multi.length : 1;
  }
  return {
    count,
    summary: count > 0 ? `${count} open position${count === 1 ? "" : "s"} for ${wanted}` : `0 open positions for ${wanted}`,
  };
}

function chooseSide(config: TradeConfig, runNumber: number): "Buy" | "Sell" {
  if (config.direction === "buy") return "Buy";
  if (config.direction === "sell") return "Sell";
  // Both: alternate so a "Both" job can use either side.
  return runNumber % 2 === 1 ? "Buy" : "Sell";
}

function fmt2(value: number): string {
  return value.toFixed(2);
}

function fmtLot(value: number): string {
  return value.toFixed(2);
}

function pickControlStep(
  need: TradeNeed,
  expectedAction: "TAP" | "TEXT_INPUT",
  title: string,
  reason: string,
  failMessage: string,
  text?: string,
): TradeStep {
  return { kind: "pick_control", need, title, expectedAction, ...(text !== undefined ? { text } : {}), reason, failMessage };
}

/**
 * Plans one step of a Trade job from its structured fields.
 * It never invents steps: it either taps/types a control that exists on the
 * screen, returns a missing-control request (for optional LLM label picking),
 * or ends the run with a plain success/skip/failure message.
 */
export function planTradeStep(input: TradePlanInput): { plan: TradeStep; state: TradeRunState } {
  const job = input.job;
  const config: TradeConfig = input.state.effective ?? job.trade ?? {
    app: "MetaTrader 5",
    symbol: "XAUUSD",
    direction: "both",
    lotSize: 0.01,
    stopLoss: 2,
    takeProfit: 3,
    maxOpenTrades: 1,
    cooldownSeconds: 0,
    onlyOpenWhenNone: true,
  };
  const state: TradeRunState = {
    ...input.state,
    effective: config,
    filled: { ...input.state.filled },
    resolved: { ...input.state.resolved },
    actions: [...input.state.actions],
  };
  // Resume an interrupted flow if the ticket is already open when the run starts.
  const chartScreen = input.source === "android" && isMt5ChartScreen(input.targets);
  if (
    state.stage === "observe" &&
    (input.source !== "android" || isOnOrderTicket(input)) &&
    (findField(input, "volume") || findField(input, "stopLoss") || findField(input, "takeProfit"))
  ) {
    state.stage = "ticket";
  }
  if (chartScreen && state.stage === "ticket") state.stage = "observe";
  const targetSummary = screenSummary(input.targets);

  if (!isOnMt5(input)) {
    if (input.source === "web") {
      const appTarget =
        input.targets.find((target) => isClickable(target, input) && (hay(target).includes("app_mt5") || hay(target).includes("metatrader"))) ??
        undefined;
      if (!appTarget) {
        return {
          plan: { kind: "done", goalDone: false, reason: `Could not find ${config.app} on the phone. Screen showed: ${targetSummary}.` },
          state,
        };
      }
      return {
        plan: {
          kind: "propose",
          action: "TAP",
          targetId: appTarget.targetId,
          reason: `Open ${config.app}`,
          confidence: 0.95,
        },
        state,
      };
    }
    return {
      plan: {
        kind: "propose",
        action: "OPEN_APP",
        targetId: config.app,
        reason: `Open ${config.app}`,
        confidence: 0.95,
      },
      state,
    };
  }

  /* ---------------------- Demo-account safety guard ----------------------- */
  const account = detectAccountType(input.targets);
  if (account === "real") {
    return {
      plan: {
        kind: "done",
        goalDone: false,
        reason: `Refused: this MetaTrader account looks like a real/live account. Trade jobs only run on a demo account. Switch MetaTrader to a demo account, then start the job again. Screen showed: ${targetSummary}.`,
      },
      state,
    };
  }
  const liveQuote = readLiveQuote(input.targets, config.symbol);
  if (liveQuote) {
    state.liveQuote = liveQuote;
    if (state.entry === undefined) state.entry = state.side === "Sell" ? liveQuote.bid : liveQuote.ask;
  } else if (state.entry === undefined) {
    const entry = readEntryPrice(input.targets);
    if (entry !== undefined) state.entry = entry;
  }

  /* ------------------------- Close-position flow -------------------------- */
  if (state.stage === "result" && state.closing) {
    const now = readOpenPositions(input.targets, config.symbol);
    if ((state.openBefore ?? 1) > now.count) {
      return {
        plan: {
          kind: "done",
          goalDone: true,
          reason: `Closed the ${config.symbol} position. Saw ${now.summary}.`,
        },
        state,
      };
    }
    return {
      plan: {
        kind: "done",
        goalDone: false,
        reason: `Could not confirm the position close: the ${config.symbol} position is still open. Saw ${now.summary}. Screen showed: ${targetSummary}.`,
      },
      state,
    };
  }

  if (state.stage === "closePosition" || state.stage === "closeConfirm") {
    const closeTarget =
      state.stage === "closePosition"
        ? findCloseButton(input)
        : (findButton(input, "confirm") ?? findCloseButton(input));
    if (!closeTarget) {
      return {
        plan: pickControlStep(
          state.stage === "closePosition" ? "closePosition" : "closeConfirm",
          "TAP",
          state.stage === "closePosition" ? "Close position button" : "Close confirmation OK button",
          "Close the open position",
          `Could not close the ${config.symbol} position: the ${state.stage === "closePosition" ? "Close button" : "confirmation OK button"} is missing. Screen showed: ${targetSummary}.`,
        ),
        state,
      };
    }
    return {
      plan: {
        kind: "propose",
        action: "TAP",
        targetId: closeTarget.targetId,
        reason: state.stage === "closePosition" ? `Tap Close for ${config.symbol}` : "Confirm the position close",
        confidence: 0.93,
        after: {
          stage: state.stage === "closePosition" ? "closeConfirm" : "result",
          closing: true,
          actionLabel: state.stage === "closePosition" ? "Close position" : "Confirm close",
        },
      },
      state: { ...state, closing: true },
    };
  }

  /* ------------------------- After side / confirm ------------------------- */
  if (state.stage === "result") {
    const mt5Error = detectMt5Error(input.targets);
    if (mt5Error) {
      return {
        plan: {
          kind: "done",
          goalDone: false,
          reason: `MetaTrader 5 rejected the ${state.side ?? "trade"} order: "${mt5Error}".`,
        },
        state,
      };
    }
    const now = readOpenPositions(input.targets, config.symbol);
    const openedText = input.targets
      .map((target) => `${target.label ?? ""} ${target.text ?? ""}`)
      .find(
        (text) =>
          (/order\s+(?:placed|opened)|opened\s+(?:buy|sell)|trade\s+opened|\bdone\b.*#\d+/i.test(text) &&
            textHasSymbol(text, config.symbol)) ||
          (/\b(buy|sell)\s+\d+(?:\.\d+)?\b.*\bat\s+\d+\.\d+/i.test(text) && textHasSymbol(text, config.symbol)),
      );
    const opened = (state.openBefore !== undefined && now.count > state.openBefore) || Boolean(openedText);
    if (opened) {
      const side = state.side ?? "Buy";
      const slDisplay = state.computedSl ?? (config.stopLoss > 0 ? fmt2(config.stopLoss) : "none");
      const tpDisplay = state.computedTp ?? (config.takeProfit > 0 ? fmt2(config.takeProfit) : "none");
      const result = `Saw ${state.observed ?? "0 open positions"}. Opened ${side} ${fmtLot(config.lotSize)} ${config.symbol}, SL ${slDisplay}, TP ${tpDisplay}.`;
      return { plan: { kind: "done", goalDone: true, reason: result }, state: { ...state, observed: state.observed } };
    }
    return {
      plan: {
        kind: "done",
        goalDone: false,
        reason: `Could not confirm the ${state.side ?? "trade"} order: no new ${config.symbol} position appeared. Saw ${now.summary}. Screen showed: ${targetSummary}.`,
      },
      state,
    };
  }

  if (state.stage === "confirm") {
    const confirm = findButton(input, "confirm");
    if (!confirm) {
      // MT5 one-click / no dialog: the side tap was the order; read the result.
      return planTradeStep({ ...input, state: { ...state, stage: "result" } });
    }
    return {
      plan: {
        kind: "propose",
        action: "TAP",
        targetId: confirm.targetId,
        reason: "Confirm the order",
        confidence: 0.94,
        after: { stage: "result", actionLabel: "Confirm" },
      },
      state,
    };
  }

  /* ------------------------------ Symbol picker --------------------------- */
  if (state.stage === "symbolPicker") {
    const pick = findSymbolInList(input, config.symbol);
    if (pick) {
      return {
        plan: {
          kind: "propose",
          action: "TAP",
          targetId: pick.targetId,
          reason: `Pick ${config.symbol}`,
          confidence: 0.94,
          after: { stage: "ticket", symbolPicked: true, actionLabel: `Pick ${config.symbol}` },
        },
        state,
      };
    }
    const search = findSymbolSearch(input);
    if (search && state.symbolTyped !== config.symbol) {
      return {
        plan: {
          kind: "propose",
          action: "TEXT_INPUT",
          targetId: search.targetId,
          text: config.symbol,
          reason: `Search for ${config.symbol}`,
          confidence: 0.93,
          after: { stage: "symbolPicker", symbolTyped: config.symbol, actionLabel: `Search ${config.symbol}` },
        },
        state,
      };
    }
    return {
      plan: pickControlStep(
        "symbolPick",
        "TAP",
        `${config.symbol} in the symbol list`,
        `Pick ${config.symbol}`,
        `Could not find ${config.symbol} in MetaTrader's symbol list. Add ${config.symbol} to Market Watch in ${config.app}, then start the job again. Screen showed: ${targetSummary}.`,
      ),
      state,
    };
  }

  /* ----------------------------- Order ticket ----------------------------- */
  const volumeField = findField(input, "volume");
  const slField = findField(input, "stopLoss");
  const tpField = findField(input, "takeProfit");
  const ticketVisible =
    input.source !== "android" ? Boolean(volumeField || slField || tpField) : isOnOrderTicket(input);
  if (!chartScreen && (state.stage === "ticket" || ticketVisible)) {
    if (state.stage !== "ticket") state.stage = "ticket";
    if (!state.side) state.side = chooseSide(config, job.runs ?? 1);

    // The ticket may open on another symbol. Pick the configured symbol once;
    // if the screen still differs, stop with a plain reason (no retry loop).
    if (!state.symbolPicked) {
      const texts = input.targets.map((target) => `${target.label ?? ""} ${target.text ?? ""}`);
      const hasWanted = texts.some((text) => textHasSymbol(text, config.symbol));
      const other = symbolTokens(texts).find((token) => !textHasSymbol(token, config.symbol));
      if (!hasWanted && other) {
        const selector = findSymbolSelector(input, other);
        if (state.symbolTried || !selector) {
          return {
            plan: pickControlStep(
              "symbolSelector",
              "TAP",
              "Symbol selector on the order ticket",
              `Change the symbol to ${config.symbol}`,
              state.symbolTried
                ? `The order ticket still shows ${other} instead of ${config.symbol}. SwarmView stopped instead of retrying. Set ${config.symbol} in the order ticket by hand in ${config.app}, then start the job again. Screen showed: ${targetSummary}.`
                : `The order ticket is for ${other}, not ${config.symbol}, and no symbol selector is visible. Set ${config.symbol} in the order ticket by hand in ${config.app}, then start the job again. Screen showed: ${targetSummary}.`,
            ),
            state,
          };
        }
        return {
          plan: {
            kind: "propose",
            action: "TAP",
            targetId: selector.targetId,
            reason: `Open the symbol list to change ${other} to ${config.symbol}`,
            confidence: 0.92,
            after: { stage: "symbolPicker", symbolTried: true, actionLabel: "Open symbol list" },
          },
          state,
        };
      }
      // The ticket shows the wanted symbol, or shows no symbol text (MT5 keeps the last one).
      state.symbolPicked = true;
    }
    const fieldAlreadyMatches = (field: TargetBox | undefined, desired: string): boolean => {
      if (input.source !== "android" || !field) return false;
      const raw = (field.text ?? "").trim();
      if (!/^\d+(?:\.\d+)?$/.test(raw)) return false;
      const cur = Number(raw);
      const want = Number(desired);
      return Number.isFinite(cur) && Number.isFinite(want) && Math.abs(cur - want) < 1e-6;
    };

    const fillField = (
      need: "volume" | "stopLoss" | "takeProfit",
      field: TargetBox | undefined,
      value: string,
      label: string,
      reasonOverride?: string,
    ): TradeStep | null => {
      if (state.filled[need]) return null;
      if (fieldAlreadyMatches(field, value)) {
        state.filled[need] = true;
        return null;
      }
      if (field) {
        return {
          kind: "propose",
          action: "TEXT_INPUT",
          targetId: field.targetId,
          text: value,
          reason: reasonOverride ?? `Set ${label} to ${value}`,
          confidence: 0.95,
          after: { filled: need, actionLabel: `${label} ${value}` },
        };
      }
      return pickControlStep(
        need,
        "TEXT_INPUT",
        `${label} field`,
        `Type ${value} into the ${label} field`,
        `Could not find the ${label} field in the order ticket. Screen showed: ${targetSummary}.`,
        value,
      );
    };

    const volumeStep = fillField("volume", volumeField, fmtLot(config.lotSize), "Volume");
    if (volumeStep) return { plan: volumeStep, state };

    const needsSl = config.stopLoss > 0;
    const needsTp = config.takeProfit > 0;
    if (!needsSl) state.filled.stopLoss = true;
    if (!needsTp) state.filled.takeProfit = true;

    let slValue: string | undefined;
    let tpValue: string | undefined;
    let slReason: string | undefined;
    let tpReason: string | undefined;

    if (needsSl || needsTp) {
      const activeQuote = state.liveQuote;
      if (input.source === "android") {
        // Real MT5 requires actual price levels (NEVER literal 2 or 3).
        if (!activeQuote) {
          return {
            plan: {
              kind: "done",
              goalDone: false,
              reason: `Blocked: live Bid/Ask price is not readable on this MT5 screen, so safe price-based SL/TP cannot be calculated for ${config.symbol} (refusing to type literal ${config.stopLoss}/${config.takeProfit}). Open Quotes or ensure live prices are visible, or set SL/TP to 0 to trade without stops. Screen showed: ${targetSummary}.`,
            },
            state,
          };
        }
        const computed = computeTradePriceLevels({
          symbol: config.symbol,
          side: state.side,
          lotSize: config.lotSize,
          stopLoss: config.stopLoss,
          takeProfit: config.takeProfit,
          quote: activeQuote,
        });
        if (!computed.ok) {
          return { plan: { kind: "done", goalDone: false, reason: computed.reason }, state };
        }
        state.entry = computed.entry;
        const sideRef = state.side === "Buy" ? "Ask" : "Bid";
        if (computed.slText !== undefined && computed.slDistance !== undefined) {
          slValue = computed.slText;
          state.computedSl = computed.slText;
          const op = state.side === "Buy" ? "-" : "+";
          slReason = `Set Stop Loss to ${computed.slText} (${sideRef} ${computed.entry.toFixed(computed.precision)} ${op} ${computed.slDistance.toFixed(computed.precision)})`;
        }
        if (computed.tpText !== undefined && computed.tpDistance !== undefined) {
          tpValue = computed.tpText;
          state.computedTp = computed.tpText;
          const op = state.side === "Buy" ? "+" : "-";
          tpReason = `Set Take Profit to ${computed.tpText} (${sideRef} ${computed.entry.toFixed(computed.precision)} ${op} ${computed.tpDistance.toFixed(computed.precision)})`;
        }
      } else if (activeQuote) {
        const computed = computeTradePriceLevels({
          symbol: config.symbol,
          side: state.side,
          lotSize: config.lotSize,
          stopLoss: config.stopLoss,
          takeProfit: config.takeProfit,
          quote: activeQuote,
        });
        if (computed.ok) {
          slValue = computed.slText;
          tpValue = computed.tpText;
          state.computedSl = computed.slText;
          state.computedTp = computed.tpText;
        } else {
          slValue = needsSl ? fmt2(config.stopLoss) : undefined;
          tpValue = needsTp ? fmt2(config.takeProfit) : undefined;
        }
      } else {
        // Web simulator mock ticket accepts relative offsets when no live Bid/Ask is present.
        slValue = needsSl ? fmt2(config.stopLoss) : undefined;
        tpValue = needsTp ? fmt2(config.takeProfit) : undefined;
      }
    }

    if (needsSl && slValue) {
      const slStep = fillField("stopLoss", slField, slValue, "Stop Loss", slReason);
      if (slStep) return { plan: slStep, state };
    }
    if (needsTp && tpValue) {
      const tpStep = fillField("takeProfit", tpField, tpValue, "Take Profit", tpReason);
      if (tpStep) return { plan: tpStep, state };
    }

    if (state.orderSubmitted) {
      return {
        plan: { kind: "done", goalDone: false, reason: `Order already submitted in this cycle for ${config.symbol}; waiting for next interval.` },
        state,
      };
    }
    const side = state.side;
    const button = findButton(input, side === "Buy" ? "buy" : "sell");
    if (!button) {
      const disabledBtn = input.targets.find((t) => {
        if (t.clickable !== false) return false;
        const h = hay(t);
        return side === "Buy" ? /\bbuy\b|button_buy/.test(h) : /\bsell\b|button_sell/.test(h);
      });
      if (disabledBtn) {
        return {
          plan: {
            kind: "done",
            goalDone: false,
            reason: `${side.toUpperCase()} BY MARKET is currently disabled in MT5 (check market hours, margin, or valid volume/stops). Screen showed: ${targetSummary}.`,
          },
          state,
        };
      }
      return {
        plan: pickControlStep(
          side === "Buy" ? "buy" : "sell",
          "TAP",
          `${side} button`,
          `Tap the ${side} button`,
          `Could not find the ${side} button in the order ticket. Screen showed: ${targetSummary}.`,
        ),
        state,
      };
    }
    const analysisNote = state.analysisReason ? ` · ${state.analysisReason}` : "";
    return {
      plan: {
        kind: "propose",
        action: "TAP",
        targetId: button.targetId,
        reason: `Tap ${side} for ${fmtLot(config.lotSize)} ${config.symbol}${analysisNote}`,
        confidence: 0.93,
        after: { stage: "confirm", orderSubmitted: true, actionLabel: `Tap ${side}` },
      },
      state,
    };
  }

  /* ------------------------- MetaTrader main screen ----------------------- */
  if (state.openBefore === undefined) {
    // Daily risk caps pause the job before it opens another trade.
    const tradesToday = job.tradeDay === localDay(input.nowMs) ? (job.tradesToday ?? 0) : 0;
    if (config.maxTradesPerDay !== undefined && tradesToday >= config.maxTradesPerDay) {
      return {
        plan: {
          kind: "done",
          goalDone: false,
          reason: `Paused: daily trade cap reached (${tradesToday}/${config.maxTradesPerDay} trades today). Raise or clear the cap, then resume the job.`,
        },
        state,
      };
    }
    const lossToday = job.tradeDay === localDay(input.nowMs) ? (job.dailyLossToday ?? 0) : 0;
    if (config.maxDailyLoss !== undefined && config.maxDailyLoss > 0 && lossToday >= config.maxDailyLoss) {
      return {
        plan: {
          kind: "done",
          goalDone: false,
          reason: `Paused: daily loss cap reached ($${lossToday.toFixed(2)} of $${config.maxDailyLoss.toFixed(2)}). Review the account, then resume the job.`,
        },
        state,
      };
    }
    const newOrderNow = chartScreen ? undefined : findButton(input, "newOrder");
    const tradeTab = findTradeTab(input);
    if ((chartScreen || !newOrderNow) && tradeTab && !state.triedTradeTab) {
      return {
        plan: {
          kind: "propose",
          action: "TAP",
          targetId: tradeTab.targetId,
          reason: "Open the Trade tab",
          confidence: 0.95,
          after: { stage: "observe", triedTradeTab: true, actionLabel: "Open Trade tab" },
        },
        state,
      };
    }
    const now = readOpenPositions(input.targets, config.symbol);
    state.openBefore = now.count;
    state.observed = now.summary;
    if (config.closeOpenPositions && now.count > 0) {
      const closeBtn = findCloseButton(input);
      const row = findPositionRow(input, config.symbol);
      const target = closeBtn ?? row;
      if (!target) {
        return {
          plan: pickControlStep(
            "closePosition",
            "TAP",
            "Close position button",
            `Close the open ${config.symbol} position`,
            `Could not close the open ${config.symbol} position: no Close button or position row is on the Trade tab. Screen showed: ${targetSummary}.`,
          ),
          state,
        };
      }
      return {
        plan: {
          kind: "propose",
          action: "TAP",
          targetId: target.targetId,
          reason: closeBtn ? `Close the ${config.symbol} position` : `Open the ${config.symbol} position`,
          confidence: 0.93,
          after: { stage: closeBtn ? "closeConfirm" : "closePosition", closing: true, actionLabel: "Close position" },
        },
        state: { ...state, closing: true, openBefore: now.count },
      };
    }
    if (config.onlyOpenWhenNone && now.count > 0) {
      return {
        plan: {
          kind: "done",
          goalDone: false,
          reason: `Skipped: a ${config.symbol} trade is already open (${now.summary}).`,
        },
        state,
      };
    }
    if (now.count >= config.maxOpenTrades) {
      return {
        plan: {
          kind: "done",
          goalDone: false,
          reason: `Skipped: ${now.count} open ${config.symbol} trade${now.count === 1 ? "" : "s"} reached the max of ${config.maxOpenTrades}.`,
        },
        state,
      };
    }
    if (config.cooldownSeconds > 0 && job.lastTradeAt) {
      const elapsed = input.nowMs - Date.parse(job.lastTradeAt);
      const remaining = config.cooldownSeconds * 1000 - elapsed;
      if (Number.isFinite(elapsed) && remaining > 0) {
        return {
          plan: {
            kind: "done",
            goalDone: false,
            reason: `Skipped: cooldown — wait ${Math.ceil(remaining / 1000)}s before the next trade. Saw ${now.summary}.`,
          },
          state,
        };
      }
    }
  }

  const newOrder = chartScreen ? undefined : findButton(input, "newOrder");
  if (!newOrder) {
    return {
      plan: pickControlStep(
        "newOrder",
        "TAP",
        "New Order button",
        "Open the order ticket",
        `Could not open an order: the New Order button is not on the ${config.app} screen. Screen showed: ${targetSummary}.`,
      ),
      state,
    };
  }
  return {
    plan: {
      kind: "propose",
      action: "TAP",
      targetId: newOrder.targetId,
      reason: "Open the order ticket",
      confidence: 0.95,
      after: { stage: "ticket", actionLabel: "Open order ticket" },
    },
    state,
  };
}

/* -------------------------------------------------------------------------- */
/* Conversational trade overrides (safe, structured)                          */
/* -------------------------------------------------------------------------- */

export interface TradeMessageResult {
  updates: Partial<TradeConfig>;
  changes: string[];
  pause?: boolean;
  resume?: boolean;
  understood: boolean;
}

function directionLabel(direction: TradeDirection): string {
  if (direction === "buy") return "Buy only";
  if (direction === "sell") return "Sell only";
  return "Both";
}

/** Reads safe structured overrides from an operator message. */
export function parseTradeMessage(text: string, trade: TradeConfig): TradeMessageResult {
  const updates: Partial<TradeConfig> = {};
  const changes: string[] = [];
  let understood = false;

  const pause = /\b(?:pause|stop\s+trading|stop\s+the\s+job|pause\s+trading|hold\s+trades?|freeze|disable\s+trading|turn\s+off\s+trading|don'?t\s+trade|do\s+not\s+trade)\b/i.test(text);
  const resume = !pause && /\b(?:resume|unpause|continue|start\s+(?:trading|the\s+job)\s+again|start\s+again|resume\s+trading)\b/i.test(text);
  if (pause) understood = true;
  if (resume) understood = true;

  // Lot size: "use 0.02 lots", "0.02 lot", "lot size to 0.02", "lots 0.02".
  const lotMatch =
    /\b(\d*(?:\.\d+)?)\s*lots?\b/i.exec(text) ??
    /\blots?(?:\s*size)?\s*(?:to|=|at|of)?\s*(\d*(?:\.\d+)?)\b/i.exec(text);
  if (lotMatch?.[1]) {
    const value = Number(lotMatch[1]);
    if (Number.isFinite(value) && value > 0) {
      understood = true;
      if (value >= 0.01 && value <= 100) {
        if (Math.abs(value - trade.lotSize) > 10 ** -9) {
          updates.lotSize = value;
          changes.push(`Lot size set to ${value.toFixed(2)} (was ${trade.lotSize.toFixed(2)}).`);
        } else {
          changes.push(`Lot size is already ${value.toFixed(2)} — no change.`);
        }
      } else {
        changes.push(`Lot size ${value} is not allowed (0.01 to 100); kept ${trade.lotSize.toFixed(2)}.`);
      }
    }
  }

  // Direction: "only sell", "sell only", "short only", "only buy", "both".
  const lower = text.toLowerCase();
  let nextDirection: TradeDirection | null = null;
  if (/\b(?:only\s+sell|sell\s+only|sell\s+trades?\s+only|short\s+only|only\s+short)\b/.test(lower)) nextDirection = "sell";
  else if (/\b(?:only\s+buy|buy\s+only|buy\s+trades?\s+only|long\s+only|only\s+long)\b/.test(lower)) nextDirection = "buy";
  else if (/\b(?:buy\s+and\s+sell|both\s+(?:sides|directions?)|both\s+ways|either\s+direction|auto(?:\s+direction)?|analysis\s+mode)\b/.test(lower)) nextDirection = "both";

  // Symbol switch: "switch to EURUSD", "trade BTCUSD", "symbol XAUUSDm", "trade gold".
  const symMatch =
    /\b(?:switch\s+(?:symbol\s+)?to|change\s+(?:symbol\s+)?to|trade\s+symbol|symbol\s*(?:to|=|:)?|trade)\s+([A-Za-z]{3,10}[0-9]{0,2}(?:\.[A-Za-z]{1,3})?)\b/i.exec(text);
  if (symMatch?.[1]) {
    const rawSym = symMatch[1].toUpperCase();
    const mapped = rawSym === "GOLD" ? "XAUUSD" : rawSym === "SILVER" ? "XAGUSD" : rawSym;
    const blockedWords = new Set(["ONLY", "BOTH", "BUY", "SELL", "LOTS", "LOT", "STOP", "LOSS", "TAKE", "PROFIT", "PAUSE", "RESUME", "AGAIN", "THE", "NOW", "WITH", "MORE", "LESS"]);
    if (!blockedWords.has(mapped) && /^[A-Z]{3,10}[0-9]{0,2}(?:\.[A-Z]{1,3})?$/.test(mapped)) {
      understood = true;
      if (mapped !== trade.symbol.toUpperCase()) {
        updates.symbol = mapped;
        changes.push(`Symbol set to ${mapped} (was ${trade.symbol}).`);
      } else {
        changes.push(`Symbol is already ${mapped} — no change.`);
      }
    }
  }

  // Cooldown: "cooldown 180", "cooldown 3 min", "wait 120s".
  const cdMatch = /\bcooldown\s*(?:to|=|at|of)?\s*(\d+)\s*(m|min|mins|minutes|s|sec|secs|seconds)?\b/i.exec(text);
  if (cdMatch?.[1]) {
    const rawVal = Number(cdMatch[1]);
    const unit = (cdMatch[2] ?? "s").toLowerCase();
    const seconds = unit.startsWith("m") ? rawVal * 60 : rawVal;
    if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400) {
      understood = true;
      if (seconds !== trade.cooldownSeconds) {
        updates.cooldownSeconds = seconds;
        changes.push(`Cooldown set to ${seconds}s (was ${trade.cooldownSeconds}s).`);
      } else {
        changes.push(`Cooldown is already ${seconds}s — no change.`);
      }
    }
  }
  if (nextDirection) {
    understood = true;
    if (nextDirection !== trade.direction) {
      updates.direction = nextDirection;
      changes.push(`Direction set to ${directionLabel(nextDirection)} (was ${directionLabel(trade.direction)}).`);
    } else {
      changes.push(`Direction is already ${directionLabel(nextDirection)} — no change.`);
    }
  }

  const slMatch = /\b(?:stop\s*loss|\bsl\b)\s*(?:to|=|at|of)?\s*(\d+(?:\.\d+)?)\b/i.exec(text);
  if (slMatch?.[1]) {
    const value = Number(slMatch[1]);
    if (Number.isFinite(value)) {
      understood = true;
      if (value >= 0 && value <= 100000) {
        if (Math.abs(value - trade.stopLoss) > 10 ** -9) {
          updates.stopLoss = value;
          changes.push(`Stop loss set to ${value.toFixed(2)} (was ${trade.stopLoss.toFixed(2)}).`);
        } else {
          changes.push(`Stop loss is already ${value.toFixed(2)} — no change.`);
        }
      } else {
        changes.push(`Stop loss ${value} is not allowed; kept ${trade.stopLoss.toFixed(2)}.`);
      }
    }
  }

  const tpMatch = /\b(?:take\s*profit|\btp\b)\s*(?:to|=|at|of)?\s*(\d+(?:\.\d+)?)\b/i.exec(text);
  if (tpMatch?.[1]) {
    const value = Number(tpMatch[1]);
    if (Number.isFinite(value)) {
      understood = true;
      if (value >= 0 && value <= 100000) {
        if (Math.abs(value - trade.takeProfit) > 10 ** -9) {
          updates.takeProfit = value;
          changes.push(`Take profit set to ${value.toFixed(2)} (was ${trade.takeProfit.toFixed(2)}).`);
        } else {
          changes.push(`Take profit is already ${value.toFixed(2)} — no change.`);
        }
      } else {
        changes.push(`Take profit ${value} is not allowed; kept ${trade.takeProfit.toFixed(2)}.`);
      }
    }
  }

  return { updates, changes, ...(pause ? { pause: true } : {}), ...(resume ? { resume: true } : {}), understood };
}

/** One-line trade settings summary used on cards and details. */
export function tradeSummary(job: Job): string | null {
  const trade = job.trade;
  if (job.jobType !== "trade" || !trade) return null;
  const side = trade.direction === "buy" ? "Buy" : trade.direction === "sell" ? "Sell" : "Both";
  return `${trade.symbol} · ${side} · ${trade.lotSize.toFixed(2)} lots · SL ${trade.stopLoss.toFixed(2)} · TP ${trade.takeProfit.toFixed(2)}`;
}

/** Text the deterministic planner asks the LLM to map to an existing control. */
export function tradeNeedPrompt(need: TradeNeed): string {
  switch (need) {
    case "newOrder":
      return "the button that opens a new order ticket";
    case "symbolSelector":
      return "the symbol field on the order ticket that opens the symbol list";
    case "symbolPick":
      return "the symbol row in the symbol list";
    case "volume":
      return "the Volume / Lots input field";
    case "stopLoss":
      return "the Stop Loss (SL) input field";
    case "takeProfit":
      return "the Take Profit (TP) input field";
    case "buy":
      return "the Buy button";
    case "sell":
      return "the Sell button";
    case "confirm":
      return "the Confirm / OK / Place Order button";
    case "tradeTab":
      return "the Trade tab in the bottom navigation";
    case "closePosition":
      return "the Close button for the open position";
    case "closeConfirm":
      return "the confirmation OK button for closing the position";
  }
}
