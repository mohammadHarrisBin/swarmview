import fs from "node:fs";
import path from "node:path";
import {
  AgentEventSchema,
  type AgentEvent,
  type RunSummary,
  type Scenario,
} from "@swarmview/protocol";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const DEFAULT_GOAL = "Open Settings and turn on Wi-Fi";

export function isValidRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId) && !runId.includes("..");
}

export function runsDir(dataDir: string): string {
  return path.join(dataDir, "runs");
}

export function runFilePath(dataDir: string, runId: string): string {
  if (!isValidRunId(runId)) throw new Error(`invalid runId: ${runId}`);
  return path.join(runsDir(dataDir), `${runId}.ndjson`);
}

/** Appends one validated AgentEvent as a single NDJSON line. */
export function appendEvent(dataDir: string, runId: string, event: AgentEvent): void {
  const file = runFilePath(dataDir, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
}

/** Reads a run's recorded events, skipping any corrupt trailing lines. */
export function readRunEvents(dataDir: string, runId: string): AgentEvent[] {
  const file = runFilePath(dataDir, runId);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, "utf8");
  const events: AgentEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = AgentEventSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) events.push(parsed.data);
    } catch {
      // Ignore a partial/corrupt line (e.g. crash mid-write).
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

/** Derives the run summary shown in the replay picker from recorded events. */
export function summarizeRun(runId: string, events: AgentEvent[]): RunSummary {
  let scenario: Scenario = "phone";
  let goal = DEFAULT_GOAL;
  let symbol = "BTCUSDT";
  let paperFills = 0;
  let vetoes = 0;

  for (const event of events) {
    const payload = event.payload ?? {};
    if (typeof payload.scenario === "string" && (payload.scenario === "phone" || payload.scenario === "trading")) {
      scenario = payload.scenario;
    }
    if (payload.control === "SET_GOAL" && typeof payload.goal === "string" && payload.goal.trim()) {
      goal = payload.goal;
      scenario = "phone";
    }
    if (typeof payload.symbol === "string" && payload.symbol.trim()) {
      symbol = payload.symbol.toUpperCase();
    }
    if (event.role === "executor" && event.action === "EXECUTE" && payload.scenario === "trading") {
      paperFills += 1;
    }
    if (event.role === "risk" && event.action === "VETO" && typeof payload.control !== "string") {
      vetoes += 1;
    }
  }

  const first = events[0];
  const last = events[events.length - 1];
  const now = new Date().toISOString();
  return {
    runId,
    startedAt: first?.ts ?? now,
    updatedAt: last?.ts ?? now,
    symbol,
    scenario,
    goal,
    eventCount: events.length,
    paperFills,
    vetoes,
  };
}

/** Lists every recorded run (newest first) from `<dataDir>/runs/*.ndjson`. */
export function listRuns(dataDir: string): RunSummary[] {
  const dir = runsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const summaries: RunSummary[] = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".ndjson")) continue;
    const runId = entry.slice(0, -".ndjson".length);
    if (!isValidRunId(runId)) continue;
    try {
      const events = readRunEvents(dataDir, runId);
      summaries.push(summarizeRun(runId, events));
    } catch {
      // Skip unreadable run files.
    }
  }
  summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return summaries;
}

export function readRun(dataDir: string, runId: string): { summary: RunSummary; events: AgentEvent[] } | null {
  if (!isValidRunId(runId)) return null;
  const file = runFilePath(dataDir, runId);
  if (!fs.existsSync(file)) return null;
  const events = readRunEvents(dataDir, runId);
  return { summary: summarizeRun(runId, events), events };
}

/* -------------------------------------------------------------------------- */
/* Waitlist                                                                   */
/* -------------------------------------------------------------------------- */

export interface WaitlistEntry {
  email: string;
  useCase: string;
  ts: string;
}

export function waitlistFilePath(dataDir: string): string {
  return path.join(dataDir, "waitlist.jsonl");
}

export function readWaitlist(dataDir: string): WaitlistEntry[] {
  const file = waitlistFilePath(dataDir);
  if (!fs.existsSync(file)) return [];
  const entries: WaitlistEntry[] = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<WaitlistEntry>;
      if (typeof parsed.email === "string" && typeof parsed.useCase === "string") {
        entries.push({
          email: parsed.email,
          useCase: parsed.useCase,
          ts: typeof parsed.ts === "string" ? parsed.ts : new Date().toISOString(),
        });
      }
    } catch {
      // Ignore corrupt lines.
    }
  }
  return entries;
}

/**
 * Adds an email to the waitlist. Duplicate emails are idempotent and keep the
 * original position; returns the 1-based position in the list.
 */
export function addToWaitlist(dataDir: string, entry: WaitlistEntry): { position: number; duplicate: boolean } {
  const normalized = entry.email.trim().toLowerCase();
  const existing = readWaitlist(dataDir);
  const index = existing.findIndex((item) => item.email.toLowerCase() === normalized);
  if (index >= 0) return { position: index + 1, duplicate: true };
  const file = waitlistFilePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ...entry, email: normalized })}\n`, "utf8");
  return { position: existing.length + 1, duplicate: false };
}
