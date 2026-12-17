import { describe, expect, it } from "vitest";
import { SingleLock } from "../src/lock";

describe("SingleLock", () => {
  it("only ever allows the executor to acquire", () => {
    const lock = new SingleLock();
    for (const role of ["scanner", "analyst", "risk"] as const) {
      const result = lock.acquire(role, { now: 1000 });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("not_executor");
    }
    expect(lock.isHeld(1000)).toBe(false);
    expect(lock.holder(1000)).toBeNull();
  });

  it("grants one exclusive lease at a time", () => {
    const lock = new SingleLock();
    const first = lock.acquire("executor", { signalId: "a", ttlMs: 5000, now: 1000 });
    expect(first.ok).toBe(true);
    expect(first.token).toBe(1);
    expect(lock.holder(1000)).toBe("executor");
    expect(lock.isHeldBy("executor", 1000)).toBe(true);

    const second = lock.acquire("executor", { signalId: "b", ttlMs: 5000, now: 1500 });
    expect(second).toEqual({ ok: false, reason: "lock_held" });
    expect(lock.snapshot(1500).signalId).toBe("a");
  });

  it("releases only for the executor with a matching token", () => {
    const lock = new SingleLock();
    const first = lock.acquire("executor", { ttlMs: 5000, now: 1000 });
    expect(first.token).toBeDefined();
    const token = first.token ?? 0;

    expect(lock.release("analyst", token, 1100)).toBe(false);
    expect(lock.release("executor", token + 1, 1100)).toBe(false);
    expect(lock.isHeld(1100)).toBe(true);
    expect(lock.release("executor", token, 1200)).toBe(true);
    expect(lock.isHeld(1200)).toBe(false);
  });

  it("expires a lease after its TTL and hands out a fresh token", () => {
    const lock = new SingleLock();
    const first = lock.acquire("executor", { ttlMs: 1000, now: 1000 });
    expect(lock.isHeld(1999)).toBe(true);
    expect(lock.isHeld(2000)).toBe(false);
    const second = lock.acquire("executor", { ttlMs: 1000, now: 2000 });
    expect(second.ok).toBe(true);
    expect(second.token).toBe((first.token ?? 0) + 1);
    // Stale release with the old token fails.
    expect(lock.release("executor", first.token, 2100)).toBe(false);
  });

  it("rejects invalid TTLs and snapshots its state", () => {
    const lock = new SingleLock();
    expect(lock.acquire("executor", { ttlMs: 0 })).toEqual({ ok: false, reason: "invalid_ttl" });
    expect(lock.acquire("executor", { ttlMs: Number.NaN })).toEqual({ ok: false, reason: "invalid_ttl" });

    const acquired = lock.acquire("executor", { signalId: "s", ttlMs: 500, now: 1000 });
    expect(acquired.ok).toBe(true);
    expect(lock.snapshot(1200)).toEqual({
      holder: "executor",
      acquiredAt: new Date(1000).toISOString(),
      ttlMs: 500,
      signalId: "s",
    });
  });
});
