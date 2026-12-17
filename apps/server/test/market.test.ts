import { describe, expect, it, vi } from "vitest";
import { MarketFeed } from "../src/market";

describe("MarketFeed", () => {
  it("walks locally when forced simulated", async () => {
    const feed = new MarketFeed({ forceSimulated: true, random: () => 1, seedPrice: 1000 });
    const quote = await feed.nextQuote();
    expect(quote).toMatchObject({
      symbol: "BTCUSDT",
      feed: "simulated",
      simulated: true,
      tick: 1,
      deltaPct: 0,
      signal: null,
    });
    expect(quote.price).toBeCloseTo(1001.3, 2);
    expect(quote.history).toEqual([quote.price]);
    expect(feed.currentPrice()).toBe(quote.price);
    expect(feed.currentQuote()).toBe(quote);
    expect(feed.status()).toMatchObject({ simulated: true, feed: "simulated", symbol: "BTCUSDT", failures: 0 });
  });

  it("emits momentum signals past the threshold and respects the cooldown", async () => {
    let now = 0;
    const feed = new MarketFeed({
      forceSimulated: true,
      random: () => 1,
      seedPrice: 1000,
      now: () => now,
      deltaWindow: 4,
      signalThresholdPct: 0.06,
      signalCooldownMs: 5000,
    });
    const first = await feed.nextQuote();
    expect(first.signal).toBeNull();
    const second = await feed.nextQuote();
    expect(second.signal).toMatchObject({ direction: "BUY" });
    expect(second.signal?.deltaPct).toBeGreaterThan(0.1);

    // Still inside the cooldown window.
    now = 1000;
    const third = await feed.nextQuote();
    expect(third.signal).toBeNull();

    // Past the cooldown: the 4-tick window still shows upward momentum.
    now = 6000;
    const fourth = await feed.nextQuote();
    expect(fourth.signal).toMatchObject({ direction: "BUY" });
  });

  it("uses the real Binance price when the fetch succeeds", async () => {
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ symbol: "BTCUSDT", price: "50000.50" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const feed = new MarketFeed({ forceSimulated: false, fetcher: fetcher as unknown as typeof fetch });
    const quote = await feed.nextQuote();
    expect(quote.price).toBe(50_000.5);
    expect(quote).toMatchObject({ feed: "binance", simulated: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const calls = (fetcher as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(String(calls[0]?.[0])).toContain("symbol=BTCUSDT");
  });

  it("falls back to the local walk on HTTP errors, bad payloads and network failures", async () => {
    const failingFetch = vi.fn(async () => new Response("rate limited", { status: 429 }));
    const feed = new MarketFeed({
      forceSimulated: false,
      fetcher: failingFetch as unknown as typeof fetch,
      random: () => 0.5,
      seedPrice: 1000,
    });
    const quote = await feed.nextQuote();
    expect(quote).toMatchObject({ feed: "simulated-fallback", simulated: true });
    expect(quote.price).toBe(1000);
    expect(feed.status().failures).toBe(1);

    const badPayload = vi.fn(async () => new Response(JSON.stringify({ price: "not-a-number" }), { status: 200 }));
    const badFeed = new MarketFeed({ fetcher: badPayload as unknown as typeof fetch, random: () => 0.5 });
    const badQuote = await badFeed.nextQuote();
    expect(badQuote.simulated).toBe(true);

    const throwing = vi.fn(async () => {
      throw new Error("offline");
    });
    const offlineFeed = new MarketFeed({ fetcher: throwing as unknown as typeof fetch });
    const offlineQuote = await offlineFeed.nextQuote();
    expect(offlineQuote.feed).toBe("simulated-fallback");
  });

  it("bounds history and resets it on demand", async () => {
    const feed = new MarketFeed({ forceSimulated: true, random: () => 0.5, historyLimit: 3 });
    for (let i = 0; i < 5; i += 1) await feed.nextQuote();
    const quote = feed.currentQuote();
    expect(quote?.history).toHaveLength(3);
    expect(quote?.tick).toBe(5);
    feed.resetHistory();
    const next = await feed.nextQuote();
    expect(next.history).toHaveLength(1);
    expect(next.tick).toBe(6);
  });
});
