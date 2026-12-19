import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatSession, Routine } from "@swarmview/protocol";
import { computeNextRunAt, routineView } from "../src/automation";
import { deleteChatSession, loadChats, saveChats, upsertChatSession, MAX_CHAT_SESSIONS } from "../src/chats";
import { SwarmEngine } from "../src/engine";
import { createSwarmServer } from "../src/server";
import { makeEmitter, silentLogger, waitFor } from "./helpers";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-chat-test-"));
  dirs.push(dir);
  return dir;
}

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEngine(dataDir: string): SwarmEngine {
  return new SwarmEngine({
    emit: makeEmitter().emit,
    log: silentLogger,
    dataDir,
    dryRun: true,
    llm: { baseUrl: null, apiKey: null, model: null, timeoutMs: 1000 },
    timings: { stepMs: 2, cycleGapMs: 5, tickMs: 30, targetWaitMs: 100, refreshWaitMs: 200, preDispatchMs: 1, postDispatchMs: 1 },
  });
}

const session: ChatSession = {
  id: "s-test-1",
  title: "Open Settings",
  createdAt: "2026-12-18T00:00:00.000Z",
  agentId: "risk",
  lastSeq: 2,
  messages: [
    { id: "u-1", sender: "user", text: "Open Settings and turn on Wi-Fi", ts: "2026-12-18T00:00:01.000Z" },
    { id: "ev-1", sender: "agent", role: "risk", text: "No bridge connected", action: "VETO", targetId: "app_settings", ts: "2026-12-18T00:00:02.000Z" },
  ],
};

describe("chat session persistence", () => {
  it("round-trips sessions and drops corrupt entries", () => {
    const dir = tempDir();
    saveChats(dir, { sessions: [session] });
    expect(loadChats(dir)).toEqual({ sessions: [session] });

    writeFileSync(join(dir, "chats.json"), "not json", "utf8");
    expect(loadChats(dir)).toEqual({ sessions: [] });

    writeFileSync(join(dir, "chats.json"), JSON.stringify({ sessions: [{ id: "" }, session] }), "utf8");
    expect(loadChats(dir)).toEqual({ sessions: [session] });
  });

  it("upserts by id, keeps the newest first and enforces limits", () => {
    let state = { sessions: [] as ChatSession[] };
    state = upsertChatSession(state, session);
    const updated = { ...session, title: "Renamed" };
    state = upsertChatSession(state, updated);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]?.title).toBe("Renamed");

    for (let i = 0; i < MAX_CHAT_SESSIONS + 5; i += 1) {
      state = upsertChatSession(state, { ...session, id: `s-${i}`, title: `Chat ${i}` });
    }
    expect(state.sessions).toHaveLength(MAX_CHAT_SESSIONS);

    state = deleteChatSession(state, "s-0");
    expect(state.sessions.some((item) => item.id === "s-0")).toBe(false);
  });
});

describe("routine schedules", () => {
  const base: Routine = { id: "rt-1", name: "Every 15", goal: "Open Settings and turn on Wi-Fi", trigger: "interval", intervalMinutes: 15 };

  it("computes interval next runs from lastRunAt or now", () => {
    const now = Date.UTC(2026, 11, 18, 10, 0, 0);
    expect(computeNextRunAt(base, now)).toBe(now + 15 * 60_000);
    expect(computeNextRunAt({ ...base, lastRunAt: new Date(now - 16 * 60_000).toISOString() }, now)).toBe(now - 60_000);
    expect(computeNextRunAt({ ...base, trigger: "manual" }, now)).toBeNull();
    expect(computeNextRunAt({ ...base, trigger: "on_start" }, now)).toBeNull();
  });

  it("computes daily next runs in local time and does not fire twice in one day", () => {
    const now = new Date(2026, 11, 18, 7, 0, 0).getTime();
    const daily: Routine = { id: "rt-d", name: "Daily", goal: "Open Notes app", trigger: "daily", dailyAt: "08:30" };
    const today = new Date(2026, 11, 18, 8, 30, 0).getTime();
    expect(computeNextRunAt(daily, now)).toBe(today);
    // Already ran today at 08:30 -> next occurrence is tomorrow.
    const afterRun = new Date(2026, 11, 18, 8, 31, 0).getTime();
    expect(computeNextRunAt({ ...daily, lastRunAt: new Date(today).toISOString() }, afterRun)).toBe(
      new Date(2026, 11, 19, 8, 30, 0).getTime(),
    );
    // Next morning before 08:30 -> today's 08:30 is still ahead.
    const nextMorning = new Date(2026, 11, 19, 6, 0, 0).getTime();
    expect(computeNextRunAt({ ...daily, lastRunAt: new Date(today).toISOString() }, nextMorning)).toBe(
      new Date(2026, 11, 19, 8, 30, 0).getTime(),
    );
    // After 08:30 the next day with no run yet -> due (in the past).
    const missed = new Date(2026, 11, 19, 9, 0, 0).getTime();
    expect(computeNextRunAt({ ...daily, lastRunAt: new Date(today).toISOString() }, missed)).toBeLessThan(missed);
    expect(routineView(daily, now).nextRunAt).toBe(new Date(today).toISOString());
  });

  it("fires due interval routines once, updates lastRunAt, and stores nextRunAt", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    const now = Date.UTC(2026, 11, 18, 10, 0, 0);
    engine.saveRoutine({ ...base, lastRunAt: new Date(now - 16 * 60_000).toISOString() });
    expect(engine.tickRoutines(now)).toEqual(["rt-1"]);
    expect(engine.goal).toBe(base.goal);
    expect(engine.tickRoutines(now)).toEqual([]);
    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.routines[0].lastRunAt).toBe(new Date(now).toISOString());
    engine.close();
  });

  it("skips scheduled routines while the kill switch is engaged and fires after release", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    const now = Date.UTC(2026, 11, 18, 10, 0, 0);
    engine.handleCommand({ type: "KILL" });
    engine.saveRoutine({ ...base, goal: "Open Notes app", lastRunAt: new Date(now - 16 * 60_000).toISOString() });
    expect(engine.tickRoutines(now)).toEqual([]);
    expect(engine.tickRoutines(now)).toEqual([]);
    expect(engine.goal).not.toBe("Open Notes app");
    engine.handleCommand({ type: "RESET_KILL" });
    expect(engine.tickRoutines(now)).toEqual(["rt-1"]);
    engine.close();
  });

  it("fires one due routine per tick so two due routines do not overwrite each other", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    const now = Date.UTC(2026, 11, 18, 10, 0, 0);
    const due = new Date(now - 16 * 60_000).toISOString();
    engine.saveRoutine({ ...base, id: "rt-a", goal: "Open Notes app", lastRunAt: due });
    engine.saveRoutine({ ...base, id: "rt-b", goal: "Open Settings and turn on Wi-Fi", lastRunAt: due });
    const first = engine.tickRoutines(now);
    expect(first).toHaveLength(1);
    expect(engine.goal).toBe(first[0] === "rt-a" ? "Open Notes app" : "Open Settings and turn on Wi-Fi");
    const second = engine.tickRoutines(now);
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
    expect(engine.tickRoutines(now)).toEqual([]);
    engine.close();
  });

  it("keeps lastRunAt when a routine is edited without a new timestamp", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    const lastRunAt = "2026-12-18T09:00:00.000Z";
    engine.saveRoutine({ ...base, lastRunAt });
    const edited = engine.saveRoutine({ ...base, name: "Renamed" });
    expect(edited.lastRunAt).toBe(lastRunAt);
    engine.close();
  });

  it("clears routine.agentId when the custom agent it uses is deleted", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.saveAgent({ id: "agent-x", name: "Helper", role: "analyst", description: "Helper", color: "#0EA5E9" });
    engine.saveRoutine({ ...base, agentId: "agent-x" });
    engine.deleteAgent("agent-x");
    expect(engine.routines[0]?.agentId).toBeUndefined();
    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.routines[0].agentId).toBeUndefined();
    engine.close();
  });
});

describe("HTTP: /chats and scheduled /routines", () => {
  it("persists chats through the API and returns nextRunAt for scheduled routines", async () => {
    const dir = tempDir();
    const server = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: true,
      dataDir: dir,
      dryRun: true,
      paused: true,
      goal: "Default goal",
      logSink: () => {},
      routineTickMs: 60_000,
    });
    servers.push(server);
    await waitFor(() => server.port !== 0, 2000, "server port");
    const base = `http://127.0.0.1:${server.port}`;

    // Chats: empty -> save -> list -> invalid -> delete
    expect(await (await fetch(`${base}/chats`)).json()).toEqual({ ok: true, sessions: [] });
    const saved = await fetch(`${base}/chats`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(session) });
    expect(saved.status).toBe(200);
    const listed = (await (await fetch(`${base}/chats`)).json()) as { sessions: ChatSession[] };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).toMatchObject({ id: session.id, agentId: "risk" });
    expect(JSON.parse(readFileSync(join(dir, "chats.json"), "utf8")).sessions).toHaveLength(1);

    const bad = await fetch(`${base}/chats`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "", messages: "nope" }) });
    expect(bad.status).toBe(400);

    const removed = (await (await fetch(`${base}/chats/${encodeURIComponent(session.id)}`, { method: "DELETE" })).json()) as { sessions: ChatSession[] };
    expect(removed.sessions).toEqual([]);

    // Routines: interval routine gets nextRunAt and invalid schedule is rejected.
    const routineBody = { id: "rt-api", name: "Every 30", goal: "Open Notes app", trigger: "interval", intervalMinutes: 30 };
    const routineRes = (await (await fetch(`${base}/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(routineBody) })).json()) as {
      ok: boolean;
      routines: Array<{ nextRunAt?: string | null }>;
    };
    expect(routineRes.ok).toBe(true);
    expect(typeof routineRes.routines[0]?.nextRunAt).toBe("string");

    const invalidRoutine = await fetch(`${base}/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...routineBody, id: "rt-bad", trigger: "daily" }) });
    expect(invalidRoutine.status).toBe(400);
    const invalidRoutineBody = (await invalidRoutine.json()) as { error?: string; message?: string };
    expect(invalidRoutineBody.error).toBe("invalid_routine");
    expect(invalidRoutineBody.message).toContain("dailyAt");

    // Chat validation returns a readable message and rejects empty delete ids.
    const badChat = (await bad.json()) as { error?: string; message?: string };
    expect(badChat.error).toBe("invalid_chat_session");
    expect(typeof badChat.message).toBe("string");
    const emptyDelete = await fetch(`${base}/chats/%20`, { method: "DELETE" });
    expect(emptyDelete.status).toBe(400);

    // Settings: invalid payloads are rejected, valid ones are sanitized.
    const badSettings = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blockedApps: "Wallet", fastMode: "yes" }),
    });
    expect(badSettings.status).toBe(400);
    const badSettingsBody = (await badSettings.json()) as { error?: string; message?: string };
    expect(badSettingsBody.error).toBe("invalid_settings");
    expect(typeof badSettingsBody.message).toBe("string");

    const goodSettings = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ llm: { apiKey: "  ", model: "  model-x  " }, blockedApps: [" Wallet ", "wallet", "", "Bank"], fastMode: false }),
    });
    expect(goodSettings.status).toBe(200);
    const savedSettings = (await goodSettings.json()) as { settings: { llm: { apiKey: string | null; model: string | null }; blockedApps: string[]; fastMode: boolean } };
    expect(savedSettings.settings.llm.apiKey).toBeNull();
    expect(savedSettings.settings.llm.model).toBe("model-x");
    expect(savedSettings.settings.blockedApps).toEqual(["Wallet", "Bank"]);
    expect(savedSettings.settings.fastMode).toBe(false);
  });

  it("fires a due routine on the server timer with no browser connected", async () => {
    const dir = tempDir();
    const server = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: true,
      dataDir: dir,
      dryRun: true,
      paused: true,
      goal: "Default goal",
      logSink: () => {},
      routineTickMs: 40,
      timings: { stepMs: 5, cycleGapMs: 10, tickMs: 30, targetWaitMs: 100, refreshWaitMs: 150, preDispatchMs: 1, postDispatchMs: 1 },
    });
    servers.push(server);
    await waitFor(() => server.port !== 0, 2000, "server port");

    // A routine that was due one minute ago (interval 1 min).
    const due = { id: "rt-due", name: "Due now", goal: "Open Settings and turn on Wi-Fi", trigger: "interval", intervalMinutes: 1, lastRunAt: new Date(Date.now() - 120_000).toISOString() };
    const res = await fetch(`http://127.0.0.1:${server.port}/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(due) });
    expect(res.status).toBe(200);
    await waitFor(() => server.engine.goal === due.goal, 3000, "routine fired on server");
    const stored = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(stored.routines[0].lastRunAt).toBeTruthy();
  });
});
