import type { AgentRole, LockState } from "@swarmview/protocol";

export interface LockAcquireOptions {
  signalId?: string;
  ttlMs?: number;
  now?: number;
}

export interface LockAcquireResult {
  ok: boolean;
  reason?: "not_executor" | "lock_held" | "invalid_ttl";
  token?: number;
}

const DEFAULT_TTL_MS = 5000;
const LOCK_OWNER: AgentRole = "executor";

/**
 * The single action/tap lock. Only `executor` may ever hold it (AGENTS.md rule 3).
 * The lock is in-process and lease-based: if a holder crashes without releasing,
 * the lease expires and the lock becomes available again.
 */
export class SingleLock {
  private currentHolder: AgentRole | null = null;
  private acquiredAtMs: number | null = null;
  private ttlMs: number | null = null;
  private signalId: string | null = null;
  private tokenCounter = 0;
  private currentToken: number | null = null;

  private sweep(now: number): void {
    if (this.currentHolder !== null && this.acquiredAtMs !== null && this.ttlMs !== null) {
      if (now - this.acquiredAtMs >= this.ttlMs) {
        this.clear();
      }
    }
  }

  private clear(): void {
    this.currentHolder = null;
    this.acquiredAtMs = null;
    this.ttlMs = null;
    this.signalId = null;
    this.currentToken = null;
  }

  acquire(holder: AgentRole, options: LockAcquireOptions = {}): LockAcquireResult {
    if (holder !== LOCK_OWNER) return { ok: false, reason: "not_executor" };
    const now = options.now ?? Date.now();
    this.sweep(now);
    if (this.currentHolder !== null) return { ok: false, reason: "lock_held" };
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return { ok: false, reason: "invalid_ttl" };
    this.tokenCounter += 1;
    this.currentHolder = holder;
    this.acquiredAtMs = now;
    this.ttlMs = Math.trunc(ttlMs);
    this.signalId = options.signalId ?? null;
    this.currentToken = this.tokenCounter;
    return { ok: true, token: this.currentToken };
  }

  /** Release only succeeds for the current holder (and matching token, when given). */
  release(holder: AgentRole, token?: number, now: number = Date.now()): boolean {
    this.sweep(now);
    if (this.currentHolder === null || this.currentHolder !== holder) return false;
    if (token !== undefined && this.currentToken !== token) return false;
    this.clear();
    return true;
  }

  /** True when `holder` currently owns a live lease. */
  isHeldBy(holder: AgentRole, now: number = Date.now()): boolean {
    this.sweep(now);
    return this.currentHolder === holder;
  }

  isHeld(now: number = Date.now()): boolean {
    this.sweep(now);
    return this.currentHolder !== null;
  }

  holder(now: number = Date.now()): AgentRole | null {
    this.sweep(now);
    return this.currentHolder;
  }

  snapshot(now: number = Date.now()): LockState {
    this.sweep(now);
    return {
      holder: this.currentHolder,
      acquiredAt: this.acquiredAtMs === null ? null : new Date(this.acquiredAtMs).toISOString(),
      ttlMs: this.ttlMs,
      signalId: this.signalId,
    };
  }
}
