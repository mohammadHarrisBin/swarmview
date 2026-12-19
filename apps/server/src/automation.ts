import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CustomAgentSchema, JobSchema, RoutineSchema, type CustomAgent, type Job, type Routine, type RoutineView } from "@swarmview/protocol";

export interface AutomationState {
  routines: Routine[];
  customAgents: CustomAgent[];
  jobs?: Job[];
}

const EMPTY: AutomationState = { routines: [], customAgents: [] };

function fileFor(dataDir: string): string {
  return join(dataDir, "automation.json");
}

/** Loads the saved routines and custom agents; corrupt or missing data yields empty lists. */
export function loadAutomation(dataDir: string): AutomationState {
  const file = fileFor(dataDir);
  if (!existsSync(file)) return { ...EMPTY };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { routines?: unknown; customAgents?: unknown; jobs?: unknown };
    const routines = Array.isArray(raw.routines)
      ? raw.routines.flatMap((item) => {
          const parsed = RoutineSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    const customAgents = Array.isArray(raw.customAgents)
      ? raw.customAgents.flatMap((item) => {
          const parsed = CustomAgentSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    const jobs = Array.isArray(raw.jobs)
      ? raw.jobs.flatMap((item) => {
          const parsed = JobSchema.safeParse(item);
          return parsed.success ? [{ ...parsed.data, status: parsed.data.status ?? "paused" }] : [];
        })
      : [];
    return { routines, customAgents, ...(jobs.length > 0 ? { jobs } : {}) };
  } catch {
    return { ...EMPTY };
  }
}

export function saveAutomation(dataDir: string, state: AutomationState): void {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  writeFileSync(fileFor(dataDir), JSON.stringify(state, null, 2), "utf8");
}

export const MAIN_MT5_TRADING_JOB_ID = "job-main-mt5-trading";

/** Ready-to-use general-purpose MT5 trading job (starts paused, analysis-driven BUY/SELL/HOLD). */
export function buildMainMt5TradingJob(nowIso: string = new Date().toISOString()): Job {
  return {
    id: MAIN_MT5_TRADING_JOB_ID,
    name: "Main MT5 Trading",
    goal: "Analyze live market conditions and trade XAUUSD on MetaTrader 5 (Demo)",
    jobType: "trade",
    agentId: "analyst",
    delaySeconds: 15,
    stopType: "never",
    status: "paused",
    runs: 0,
    createdAt: nowIso,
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
      maxTradesPerDay: 10,
      maxDailyLoss: 20,
    },
  };
}

/** Idempotently seeds "Main MT5 Trading" into automation.json without removing any existing jobs. */
export function ensureMainMt5TradingJob(dataDir: string): { seeded: boolean; job: Job } {
  const current = loadAutomation(dataDir);
  const jobs = current.jobs ?? [];
  const existing = jobs.find(
    (j) => j.id === MAIN_MT5_TRADING_JOB_ID || j.name.trim().toLowerCase() === "main mt5 trading",
  );
  if (existing) return { seeded: false, job: existing };
  const job = buildMainMt5TradingJob();
  saveAutomation(dataDir, { ...current, jobs: [job, ...jobs] });
  return { seeded: true, job };
}

/* -------------------------------------------------------------------------- */
/* Schedule computation                                                        */
/* -------------------------------------------------------------------------- */

/** Next run time (ms) for an interval/daily routine, or null for manual/on_start. */
export function computeNextRunAt(routine: Routine, nowMs: number = Date.now()): number | null {
  if (routine.trigger === "interval" && routine.intervalMinutes !== undefined) {
    const stepMs = routine.intervalMinutes * 60_000;
    const last = routine.lastRunAt ? Date.parse(routine.lastRunAt) : NaN;
    const base = Number.isFinite(last) ? last : nowMs;
    return base + stepMs;
  }
  if (routine.trigger === "daily" && routine.dailyAt) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(routine.dailyAt);
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const lastRaw = routine.lastRunAt ? Date.parse(routine.lastRunAt) : NaN;
    if (Number.isFinite(lastRaw)) {
      // First occurrence of HH:MM strictly after the last recorded run.
      // If that time is already in the past, the routine is due now.
      const candidate = new Date(lastRaw);
      candidate.setHours(hours, minutes, 0, 0);
      if (candidate.getTime() <= lastRaw) candidate.setDate(candidate.getDate() + 1);
      return candidate.getTime();
    }
    // Never run before: today's HH:MM (past = due now, future = scheduled).
    const candidate = new Date(nowMs);
    candidate.setHours(hours, minutes, 0, 0);
    return candidate.getTime();
  }
  return null;
}

/** Routine plus ISO nextRunAt for API responses and the UI. */
export function routineView(routine: Routine, nowMs: number = Date.now()): RoutineView {
  const next = computeNextRunAt(routine, nowMs);
  return { ...routine, nextRunAt: next === null ? null : new Date(next).toISOString() };
}
