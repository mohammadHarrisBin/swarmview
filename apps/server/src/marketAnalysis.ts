import type { TradeDirection } from "@swarmview/protocol";

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface MarketAnalysisResult {
  symbol: string;
  verdict: "BUY" | "SELL" | "HOLD";
  source: "yahoo" | "binance" | "mt5_quotes" | "unavailable";
  price?: number;
  emaFast?: number;
  emaSlow?: number;
  rsi?: number;
  momentumPct?: number;
  /** M1 Bollinger Bands (20, 2.0). */
  bbLower?: number;
  bbMiddle?: number;
  bbUpper?: number;
  percentB?: number;
  reason: string;
}

export function computeEma(values: number[], period: number): number | undefined {
  if (values.length < period || period <= 0) return undefined;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i]! * k + ema * (1 - k);
  }
  return Number.isFinite(ema) ? ema : undefined;
}

export function computeRsi(values: number[], period = 14): number | undefined {
  if (values.length < period + 1) return undefined;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const delta = values[i]! - values[i - 1]!;
    if (delta > 0) gains += delta;
    else losses -= delta;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const delta = values[i]! - values[i - 1]!;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function fmtPrice(value: number): string {
  if (value >= 100) return value.toFixed(2);
  if (value >= 10) return value.toFixed(3);
  return value.toFixed(5);
}

export interface BollingerBands {
  lower: number;
  middle: number;
  upper: number;
  std: number;
  percentB: number;
}

/** Bollinger Bands over the last period values (population standard deviation). */
export function computeBollingerBands(values: number[], period = 20, mult = 2): BollingerBands | undefined {
  if (period <= 0 || values.length < period) return undefined;
  const window = values.slice(values.length - period);
  const middle = window.reduce((a, b) => a + b, 0) / period;
  const variance = window.reduce((sum, v) => sum + (v - middle) ** 2, 0) / period;
  const std = Math.sqrt(Math.max(0, variance));
  const upper = middle + mult * std;
  const lower = middle - mult * std;
  const price = values[values.length - 1]!;
  const percentB = upper > lower ? (price - lower) / (upper - lower) : 0.5;
  return { lower, middle, upper, std, percentB };
}

/**
 * M1 Bollinger Bands (20, 2.0) mean-reversion analysis.
 * Lower band touch -> BUY, upper band touch -> SELL, inside bands / flat bands -> HOLD.
 * Respects a pinned Buy-only / Sell-only direction.
 */
export function analyzeCandles(
  symbol: string,
  candles: Candle[],
  direction: TradeDirection = "both",
  source: MarketAnalysisResult["source"] = "yahoo",
): MarketAnalysisResult {
  const sym = symbol.trim().toUpperCase();
  const closes = candles.map((c) => c.close).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 20) {
    return {
      symbol: sym,
      verdict: "HOLD",
      source,
      reason: "HOLD — " + sym + " M1 BB(20,2): not enough 1-minute candles (" + closes.length + "/20).",
    };
  }
  const price = closes[closes.length - 1]!;
  const bb = computeBollingerBands(closes, 20, 2);
  if (!bb) {
    return { symbol: sym, verdict: "HOLD", source, price, reason: "HOLD — " + sym + " M1 BB(20,2): bands unavailable." };
  }
  const bands = { bbLower: bb.lower, bbMiddle: bb.middle, bbUpper: bb.upper, percentB: bb.percentB };
  const ctxBuy = "(mid " + fmtPrice(bb.middle) + ", upper " + fmtPrice(bb.upper) + ", %B " + bb.percentB.toFixed(2) + ")";
  const ctxSell = "(mid " + fmtPrice(bb.middle) + ", lower " + fmtPrice(bb.lower) + ", %B " + bb.percentB.toFixed(2) + ")";

  if (bb.std <= 0 || bb.upper <= bb.lower) {
    return {
      symbol: sym,
      verdict: "HOLD",
      source,
      price,
      ...bands,
      reason: "HOLD — " + sym + " M1 BB(20,2) flat bands: price " + fmtPrice(price) + " (mid " + fmtPrice(bb.middle) + "); waiting for volatility.",
    };
  }

  const lowerTouch = price <= bb.lower || bb.percentB <= 0.08;
  const upperTouch = price >= bb.upper || bb.percentB >= 0.92;

  if (lowerTouch && !upperTouch) {
    if (direction === "sell") {
      return {
        symbol: sym,
        verdict: "HOLD",
        source,
        price,
        ...bands,
        reason: "HOLD — " + sym + " M1 BB(20,2) lower band touched: price " + fmtPrice(price) + " " + ctxBuy + "; sell-only job waiting for upper band.",
      };
    }
    return {
      symbol: sym,
      verdict: "BUY",
      source,
      price,
      ...bands,
      reason: "BUY — " + sym + " M1 BB(20,2) lower band: price " + fmtPrice(price) + " <= lower " + fmtPrice(bb.lower) + " " + ctxBuy,
    };
  }

  if (upperTouch && !lowerTouch) {
    if (direction === "buy") {
      return {
        symbol: sym,
        verdict: "HOLD",
        source,
        price,
        ...bands,
        reason: "HOLD — " + sym + " M1 BB(20,2) upper band touched: price " + fmtPrice(price) + " " + ctxSell + "; buy-only job waiting for lower band.",
      };
    }
    return {
      symbol: sym,
      verdict: "SELL",
      source,
      price,
      ...bands,
      reason: "SELL — " + sym + " M1 BB(20,2) upper band: price " + fmtPrice(price) + " >= upper " + fmtPrice(bb.upper) + " " + ctxSell,
    };
  }

  return {
    symbol: sym,
    verdict: "HOLD",
    source,
    price,
    ...bands,
    reason:
      "HOLD — " + sym + " M1 BB(20,2) inside bands: price " + fmtPrice(price) + " (lower " + fmtPrice(bb.lower) +
      " · mid " + fmtPrice(bb.middle) + " · upper " + fmtPrice(bb.upper) + " · %B " + bb.percentB.toFixed(2) + ")",
  };
}

/** Maps an MT5 symbol (including broker suffixes like XAUUSDm, XAUUSD.) to Binance / Yahoo tickers. */
export function mapSymbolTickers(symbol: string): { binance?: string; yahoo?: string } {
  const clean = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  // Strip single-char broker suffix (e.g. XAUUSDm -> XAUUSD, EURUSDc -> EURUSD)
  const base = clean.length >= 7 && /[A-Z]{6}[A-Z0-9]$/.test(clean) ? clean.slice(0, 6) : clean;
  if (base.startsWith("XAU") || base === "GOLD") return { yahoo: "GC=F" };
  if (base.startsWith("XAG") || base === "SILVER") return { yahoo: "SI=F" };
  if (base.startsWith("BTC")) return { binance: "BTCUSDT", yahoo: "BTC-USD" };
  if (base.startsWith("ETH")) return { binance: "ETHUSDT", yahoo: "ETH-USD" };
  if (base.startsWith("SOL")) return { binance: "SOLUSDT", yahoo: "SOL-USD" };
  if (base.startsWith("XRP")) return { binance: "XRPUSDT", yahoo: "XRP-USD" };
  if (base === "US30" || base === "DJ30") return { yahoo: "^DJI" };
  if (base === "NAS100" || base === "USTEC" || base === "NDX") return { yahoo: "^NDX" };
  if (base === "US500" || base === "SPX500" || base === "SPX") return { yahoo: "^GSPC" };
  if (/^[A-Z]{6}$/.test(base)) return { yahoo: `${base}=X` };
  return { yahoo: base };
}

async function fetchWithTimeout(url: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "SwarmView/1.0" },
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function fetchMarketCandles(
  symbol: string,
  signal?: AbortSignal,
  timeoutMs = 4000,
): Promise<{ candles: Candle[]; source: "yahoo" | "binance" } | null> {
  const tickers = mapSymbolTickers(symbol);

  if (tickers.binance) {
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(tickers.binance)}&interval=1m&limit=60`;
      const res = await fetchWithTimeout(url, timeoutMs, signal);
      if (res.ok) {
        const rows = (await res.json()) as unknown[];
        if (Array.isArray(rows) && rows.length >= 20) {
          const candles: Candle[] = rows
            .map((r) => (Array.isArray(r) ? { time: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]) } : null))
            .filter((c): c is Candle => c !== null && Number.isFinite(c.close) && c.close > 0);
          if (candles.length >= 20) return { candles, source: "binance" };
        }
      }
    } catch {
      // Fall through to Yahoo Finance.
    }
  }

  if (tickers.yahoo) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(tickers.yahoo)}?interval=1m&range=1d`;
      const res = await fetchWithTimeout(url, timeoutMs, signal);
      if (res.ok) {
        const json = (await res.json()) as {
          chart?: {
            result?: Array<{
              timestamp?: number[];
              indicators?: { quote?: Array<{ open?: Array<number | null>; high?: Array<number | null>; low?: Array<number | null>; close?: Array<number | null> }> };
            }>;
          };
        };
        const first = json.chart?.result?.[0];
        const ts = first?.timestamp ?? [];
        const q = first?.indicators?.quote?.[0];
        if (q && Array.isArray(q.close) && ts.length >= 20) {
          const candles: Candle[] = [];
          for (let i = 0; i < ts.length; i++) {
            const close = q.close[i];
            if (typeof close !== "number" || !Number.isFinite(close) || close <= 0) continue;
            candles.push({
              time: (ts[i] ?? 0) * 1000,
              open: typeof q.open?.[i] === "number" ? q.open[i]! : close,
              high: typeof q.high?.[i] === "number" ? q.high[i]! : close,
              low: typeof q.low?.[i] === "number" ? q.low[i]! : close,
              close,
            });
          }
          if (candles.length >= 20) return { candles, source: "yahoo" };
        }
      }
    } catch {
      // Fall through to local quote history.
    }
  }

  return null;
}

/**
 * Runs real market analysis for a trade job: fetches live 1m OHLCV candles, computes Bollinger Bands (20, 2.0),
 * falls back to captured MT5 quote ticks if offline, and defaults to HOLD when unavailable or neutral.
 */
export async function analyzeMarket(input: {
  symbol: string;
  direction: TradeDirection;
  signal?: AbortSignal;
  recentPrices?: number[];
}): Promise<MarketAnalysisResult> {
  const sym = input.symbol.trim().toUpperCase();
  const fetched = await fetchMarketCandles(sym, input.signal);
  if (fetched) {
    return analyzeCandles(sym, fetched.candles, input.direction, fetched.source);
  }

  const ticks = (input.recentPrices ?? []).filter((v) => Number.isFinite(v) && v > 0);
  if (ticks.length >= 20) {
    const candles: Candle[] = ticks.map((price, idx) => ({
      time: idx,
      open: price,
      high: price,
      low: price,
      close: price,
    }));
    return analyzeCandles(sym, candles, input.direction, "mt5_quotes");
  }

  return {
    symbol: sym,
    verdict: "HOLD",
    source: "unavailable",
    reason: `HOLD — live market candles unavailable for ${sym} (offline or unsupported ticker); refusing to trade blind.`,
  };
}
