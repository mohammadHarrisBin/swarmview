export interface MarketSignal {
  direction: "BUY" | "SELL";
  deltaPct: number;
  magnitude: number;
}

export interface Quote {
  symbol: string;
  price: number;
  deltaPct: number;
  history: number[];
  /** "binance" for real spot ticks, "simulated" for the local walk / fallback. */
  feed: string;
  simulated: boolean;
  tick: number;
  signal: MarketSignal | null;
}

export interface MarketFeedOptions {
  symbol?: string;
  /** SIMULATED_FEED=true forces the deterministic-friendly local walk (tests, offline demos). */
  forceSimulated?: boolean;
  fetcher?: typeof fetch;
  now?: () => number;
  random?: () => number;
  timeoutMs?: number;
  historyLimit?: number;
  deltaWindow?: number;
  signalThresholdPct?: number;
  signalCooldownMs?: number;
  seedPrice?: number;
}

/**
 * BTCUSDT spot price feed. Tries the public Binance ticker endpoint each tick
 * and transparently falls back to a local simulated walk when offline or
 * rate-limited. Every quote is flagged `simulated` so the UI never pretends a
 * simulated price is real.
 */
export class MarketFeed {
  readonly symbol: string;
  private readonly forceSimulated: boolean;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly historyLimit: number;
  private readonly deltaWindow: number;
  private readonly signalThresholdPct: number;
  private readonly signalCooldownMs: number;
  private readonly seedPrice: number;

  private history: number[] = [];
  private tickCount = 0;
  private lastPrice: number | null = null;
  private lastSimulated = true;
  private lastFeed = "simulated";
  private lastSignalAt = -Infinity;
  private failures = 0;
  private lastQuote: Quote | null = null;

  constructor(options: MarketFeedOptions = {}) {
    this.symbol = (options.symbol ?? "BTCUSDT").toUpperCase();
    this.forceSimulated = options.forceSimulated ?? false;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.timeoutMs = options.timeoutMs ?? 1500;
    this.historyLimit = options.historyLimit ?? 80;
    this.deltaWindow = options.deltaWindow ?? 4;
    this.signalThresholdPct = options.signalThresholdPct ?? 0.06;
    this.signalCooldownMs = options.signalCooldownMs ?? 5000;
    this.seedPrice = options.seedPrice ?? 96_000;
  }

  get tick(): number {
    return this.tickCount;
  }

  currentPrice(): number | null {
    return this.lastPrice;
  }

  currentQuote(): Quote | null {
    return this.lastQuote;
  }

  resetHistory(): void {
    this.history = [];
    this.lastSignalAt = -Infinity;
  }

  private async fetchRealPrice(): Promise<number | null> {
    try {
      const url = `https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(this.symbol)}`;
      const response = await this.fetcher(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        this.failures += 1;
        return null;
      }
      const json = (await response.json()) as { symbol?: unknown; price?: unknown };
      const price = typeof json.price === "string" ? Number(json.price) : typeof json.price === "number" ? json.price : NaN;
      if (!Number.isFinite(price) || price <= 0) {
        this.failures += 1;
        return null;
      }
      this.failures = 0;
      return price;
    } catch {
      this.failures += 1;
      return null;
    }
  }

  private simulateStep(): number {
    const base = this.lastPrice ?? this.seedPrice;
    // Small symmetric walk; the delta window + threshold turn it into signals.
    const shock = (this.random() - 0.5) * 0.0026;
    const price = base * (1 + shock);
    return Math.round(price * 100) / 100;
  }

  /** Produce the next tick: real spot price when possible, simulated otherwise. */
  async nextQuote(): Promise<Quote> {
    let price: number | null = null;
    let simulated = true;
    let feed = "simulated";

    if (!this.forceSimulated) {
      price = await this.fetchRealPrice();
      if (price !== null) {
        simulated = false;
        feed = "binance";
      } else {
        feed = "simulated-fallback";
      }
    }
    if (price === null) {
      price = this.simulateStep();
    }

    this.tickCount += 1;
    this.lastPrice = price;
    this.lastSimulated = simulated;
    this.lastFeed = feed;
    this.history.push(price);
    if (this.history.length > this.historyLimit) this.history.splice(0, this.history.length - this.historyLimit);

    const baseIndex = Math.max(0, this.history.length - 1 - this.deltaWindow);
    const base = this.history[baseIndex] ?? price;
    const deltaPct = base > 0 ? ((price - base) / base) * 100 : 0;
    const magnitude = Math.abs(deltaPct);

    const nowMs = this.now();
    let signal: MarketSignal | null = null;
    if (magnitude >= this.signalThresholdPct && nowMs - this.lastSignalAt >= this.signalCooldownMs) {
      signal = { direction: deltaPct >= 0 ? "BUY" : "SELL", deltaPct, magnitude };
      this.lastSignalAt = nowMs;
    }

    const quote: Quote = {
      symbol: this.symbol,
      price,
      deltaPct: Math.round(deltaPct * 1000) / 1000,
      history: [...this.history],
      feed,
      simulated,
      tick: this.tickCount,
      signal,
    };
    this.lastQuote = quote;
    return quote;
  }

  status(): { symbol: string; simulated: boolean; feed: string; price: number | null; failures: number } {
    return {
      symbol: this.symbol,
      simulated: this.lastSimulated,
      feed: this.lastFeed,
      price: this.lastPrice,
      failures: this.failures,
    };
  }
}
