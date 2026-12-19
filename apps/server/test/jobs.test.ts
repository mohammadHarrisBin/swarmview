import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent, Job, TargetBox } from "@swarmview/protocol";
import { SwarmEngine, type EngineTimings } from "../src/engine";
import { INITIAL_PHONE_STATE, applyPhoneTarget, type PhoneState } from "../src/phone";
import { createSwarmServer, type SwarmServer } from "../src/server";
import { makeEmitter, silentLogger, target, waitFor } from "./helpers";

const dirs: string[] = [];
const engines: SwarmEngine[] = [];
const servers: SwarmServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-jobs-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NO_LLM = { baseUrl: null, apiKey: null, model: null, timeoutMs: 1000 };
const FAST: Partial<EngineTimings> = {
  stepMs: 2,
  cycleGapMs: 5,
  tickMs: 30,
  targetWaitMs: 150,
  registerPollMs: 5,
  refreshWaitMs: 300,
  preDispatchMs: 2,
  postDispatchMs: 2,
};

/** Minimal web simulator surface (launcher → settings → Wi-Fi). */
function targetsFor(state: PhoneState): { screen: string; targets: TargetBox[] } {
  const back = target("nav_back", { label: "Back", kind: "nav", x: 0.4, y: 0.92, w: 0.2, h: 0.06 });
  switch (state.screen) {
    case "launcher":
      return {
        screen: "launcher",
        targets: [target("app_settings", { label: "Settings", kind: "app", clickable: true })],
      };
    case "settings":
      return {
        screen: "settings",
        targets: [
          back,
          target("settings_wifi", { label: "Wi-Fi", kind: "row" }),
          target("settings_bluetooth", { label: "Bluetooth", kind: "row" }),
          target("settings_display", { label: "Display", kind: "row" }),
          target("btn_factory_reset", { label: "Factory reset", kind: "danger" }),
        ],
      };
    case "wifi":
      return {
        screen: "wifi",
        targets: [target("toggle_wifi", { label: "Wi-Fi", kind: "toggle", checked: state.wifi }), back],
      };
    default:
      return { screen: state.screen, targets: [] };
  }
}

function wireWebSurface(engine: SwarmEngine, emitter: ReturnType<typeof makeEmitter>): void {
  let state: PhoneState = INITIAL_PHONE_STATE;
  const register = (next: PhoneState) => {
    state = next;
    const { screen, targets } = targetsFor(next);
    engine.registerTargets("web", { type: "REGISTER_TARGETS", source: "web", screen, targets });
  };
  emitter.onEvent((event: AgentEvent) => {
    const control = event.payload?.control;
    if (control === "SET_GOAL" || (control === "SET_SCENARIO" && event.payload.scenario === "phone")) {
      register(INITIAL_PHONE_STATE);
      return;
    }
    if (event.role !== "executor" || event.action !== "EXECUTE") return;
    if (event.payload.scenario !== "phone" || event.payload.dryRun !== true) return;
    if (!event.targetId) return;
    register(applyPhoneTarget(state, event.targetId, typeof event.payload.text === "string" ? event.payload.text : undefined));
  });
  register(INITIAL_PHONE_STATE);
}

function makeEngine(dir: string, goal = "Open Settings and turn on Wi-Fi"): { engine: SwarmEngine; emitter: ReturnType<typeof makeEmitter> } {
  const emitter = makeEmitter();
  const engine = new SwarmEngine({
    emit: emitter.emit,
    log: silentLogger,
    dataDir: dir,
    llm: NO_LLM,
    goal,
    timings: FAST,
    jobTickMs: 0,
    // Start paused so registering the surface does not auto-run the default goal
    // before the job scheduler starts the first iteration (START unpauses).
    paused: true,
  });
  engines.push(engine);
  wireWebSurface(engine, emitter);
  // Register targets while paused so the default goal does not auto-run, then
  // unpause so the job scheduler can start iterations on tickJobs().
  engine.paused = false;
  return { engine, emitter };
}

function wifiJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-wifi",
    name: "Keep Wi-Fi on",
    goal: "Open Settings and turn on Wi-Fi",
    agentId: "analyst",
    delaySeconds: 5,
    stopType: "never",
    ...overrides,
  };
}

async function waitForJobRuns(engine: SwarmEngine, id: string, runs: number): Promise<Job> {
  await waitFor(
    () => {
      const job = engine.jobs.find((item) => item.id === id);
      if (!job || (job.runs ?? 0) < runs) return false;
      return job.status === "finished" || job.status === "stopped" || Boolean(job.nextRunAt);
    },
    5000,
    `job ${id} reached ${runs} runs`,
  );
  const job = engine.jobs.find((item) => item.id === id);
  if (!job) throw new Error(`job ${id} missing`);
  return job;
}

describe("persistent jobs: stop conditions", () => {
  it("Never keeps looping until stopped", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    engine.saveJob(wifiJob());
    expect(engine.jobs[0]?.status).toBe("running");

    engine.tickJobs();
    let job = await waitForJobRuns(engine, "job-wifi", 1);
    expect(job.runs).toBe(1);
    expect(job.status).toBe("running");
    expect(job.lastResult).toContain("Goal complete");
    expect(job.lastRunAt).toBeTruthy();
    expect(job.nextRunAt).toBeTruthy();

    // Not due yet: still waiting on the 5 s delay.
    const nextAt = Date.parse(job.nextRunAt ?? "");
    engine.tickJobs(nextAt - 1000);
    expect(engine.jobs[0]?.runs).toBe(1);

    // Due: starts the second run even though the first goal completed.
    engine.tickJobs(nextAt + 10);
    job = await waitForJobRuns(engine, "job-wifi", 2);
    expect(job.runs).toBe(2);
    expect(job.status).toBe("running");

    engine.stopJob("job-wifi");
    expect(engine.jobs[0]?.status).toBe("stopped");
    expect(engine.jobs[0]?.nextRunAt).toBeNull();
    engine.tickJobs(Date.now() + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(engine.jobs[0]?.runs).toBe(2);
  });

  it("When done finishes after a successful goal and keeps going after a failed run", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir, "Open Settings and turn on Wi-Fi");
    engine.saveJob(wifiJob({ id: "job-done", stopType: "when_done" }));
    engine.tickJobs();
    const job = await waitForJobRuns(engine, "job-done", 1);
    await waitFor(() => engine.jobs[0]?.status === "finished", 3000, "job finished");
    const final = engine.jobs.find((item) => item.id === "job-done") ?? job;
    expect(final.runs).toBe(1);
    expect(final.status).toBe("finished");
    expect(final.nextRunAt).toBeNull();
    expect(final.lastResult).toContain("Goal complete");
    engine.tickJobs(Date.now() + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(engine.jobs[0]?.runs).toBe(1);
  });

  it("When done repeats after a blocked run that did not complete the goal", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir, "Factory reset the phone");
    engine.saveJob({
      id: "job-blocked",
      name: "Blocked goal",
      goal: "Factory reset the phone",
      delaySeconds: 5,
      stopType: "when_done",
    });
    engine.tickJobs();
    await waitFor(
      () => {
        const job = engine.jobs[0];
        return Boolean(job && job.runs === 1 && job.lastResult?.includes("Factory reset is blocked"));
      },
      5000,
      "blocked run recorded",
    );
    const job = engine.jobs[0]!;
    expect(job.status).toBe("running");
    expect(job.nextRunAt).toBeTruthy();
    engine.stopJob("job-blocked");
  });

  it("After a set duration finishes when the stop time is reached", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    const saved = engine.saveJob(wifiJob({ id: "job-duration", stopType: "duration", durationSeconds: 10 }));
    expect(saved.endsAt).toBeTruthy();
    engine.tickJobs();
    await waitForJobRuns(engine, "job-duration", 1);
    // One run completes, but the stop time has not passed: job keeps running and waits.
    let job = engine.jobs.find((item) => item.id === "job-duration")!;
    expect(job.status).toBe("running");
    expect(job.nextRunAt).toBeTruthy();
    const endsAt = Date.parse(job.endsAt ?? "");
    engine.tickJobs(endsAt + 1000);
    job = engine.jobs.find((item) => item.id === "job-duration")!;
    expect(job.status).toBe("finished");
    expect(job.nextRunAt).toBeNull();
    expect(job.lastResult).toContain("stop time reached");
    engine.tickJobs(endsAt + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(engine.jobs.find((item) => item.id === "job-duration")?.runs).toBe(1);
  });

  it("At a set date/time finishes only when that time is reached", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    const stopAt = new Date(Date.now() + 60_000).toISOString();
    engine.saveJob(wifiJob({ id: "job-until", stopType: "until", stopAt }));
    engine.tickJobs();
    await waitForJobRuns(engine, "job-until", 1);
    let job = engine.jobs.find((item) => item.id === "job-until")!;
    expect(job.status).toBe("running");
    engine.tickJobs(Date.parse(stopAt) + 500);
    job = engine.jobs.find((item) => item.id === "job-until")!;
    expect(job.status).toBe("finished");
    expect(job.nextRunAt).toBeNull();

    // A stop time already in the past finishes immediately without running.
    engine.saveJob(wifiJob({ id: "job-past", stopType: "until", stopAt: new Date(Date.now() - 1000).toISOString() }));
    engine.tickJobs();
    const past = engine.jobs.find((item) => item.id === "job-past")!;
    expect(past.status).toBe("finished");
    expect(past.runs).toBe(0);
  });

  it("kill switch stops all running jobs at once and they stay stopped after reset", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    // saveJob prepends, so create b first and a second to run a first.
    engine.saveJob(wifiJob({ id: "job-b", name: "Second" }));
    engine.saveJob(wifiJob({ id: "job-a" }));
    engine.tickJobs();
    await waitForJobRuns(engine, "job-a", 1);
    engine.handleCommand({ type: "KILL" });
    for (const job of engine.jobs) {
      expect(job.status).toBe("stopped");
      expect(job.nextRunAt).toBeNull();
      expect(job.lastResult).toBe("Stopped by kill switch");
    }
    engine.tickJobs(Date.now() + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(engine.jobs.map((job) => job.runs)).toEqual([1, 0]);
    engine.handleCommand({ type: "RESET_KILL" });
    engine.tickJobs(Date.now() + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(engine.jobs.every((job) => job.status === "stopped")).toBe(true);
  });

  it("engine pause holds job scheduling until the engine resumes", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    engine.saveJob(wifiJob({ id: "job-engine-pause" }));
    engine.handleCommand({ type: "PAUSE" });
    engine.tickJobs();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(engine.jobs[0]?.runs).toBe(0);
    engine.paused = false;
    engine.tickJobs();
    const job = await waitForJobRuns(engine, "job-engine-pause", 1);
    expect(job.runs).toBe(1);
    engine.stopJob("job-engine-pause");
  });

  it("pause holds the loop and start resumes it", async () => {
    const dir = tempDir();
    const { engine } = makeEngine(dir);
    engine.saveJob(wifiJob({ id: "job-pause" }));
    engine.tickJobs();
    await waitForJobRuns(engine, "job-pause", 1);
    engine.pauseJob("job-pause");
    expect(engine.jobs[0]?.status).toBe("paused");
    expect(engine.jobs[0]?.nextRunAt).toBeNull();
    engine.tickJobs(Date.now() + 60_000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(engine.jobs[0]?.runs).toBe(1);
    engine.startJob("job-pause");
    expect(engine.jobs[0]?.status).toBe("running");
    engine.tickJobs();
    const job = await waitForJobRuns(engine, "job-pause", 2);
    expect(job.runs).toBe(2);
    engine.stopJob("job-pause");
  });

  it("persists jobs and resumes a running job after a restart", async () => {
    const dir = tempDir();
    const first = makeEngine(dir);
    first.engine.saveJob(wifiJob({ id: "job-restart", delaySeconds: 30 }));
    first.engine.tickJobs();
    const job = await waitForJobRuns(first.engine, "job-restart", 1);
    const nextRunAt = job.nextRunAt ?? "";
    first.engine.close();
    engines.splice(engines.indexOf(first.engine), 1);

    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.jobs).toHaveLength(1);
    expect(disk.jobs[0].status).toBe("running");
    expect(disk.jobs[0].runs).toBe(1);

    const second = makeEngine(dir);
    expect(second.engine.jobs[0]).toMatchObject({ id: "job-restart", status: "running", runs: 1, lastResult: job.lastResult });
    // Not due yet after restart.
    second.engine.tickJobs(Date.parse(nextRunAt) - 1000);
    expect(second.engine.jobs[0]?.runs).toBe(1);
    // Due: the loop resumes without a browser.
    second.engine.tickJobs(Date.parse(nextRunAt) + 10);
    const resumed = await waitForJobRuns(second.engine, "job-restart", 2);
    expect(resumed.runs).toBe(2);
    second.engine.stopJob("job-restart");
  });

  it("persists a duration job deadline across restart and finishes if it passed", async () => {
    const dir = tempDir();
    const first = makeEngine(dir);
    first.engine.saveJob(wifiJob({ id: "job-deadline", stopType: "duration", durationSeconds: 600 }));
    first.engine.tickJobs();
    await waitForJobRuns(first.engine, "job-deadline", 1);
    const saved = first.engine.jobs[0]!;
    const endsAt = saved.endsAt ?? "";
    first.engine.close();
    engines.splice(engines.indexOf(first.engine), 1);

    // A restart after the stored deadline marks it finished instead of running again.
    const second = makeEngine(dir);
    second.engine.tickJobs(Date.parse(endsAt) + 1000);
    expect(second.engine.jobs[0]?.status).toBe("finished");
    expect(second.engine.jobs[0]?.lastResult).toContain("stop time reached");
  });
});

describe("persistent jobs: HTTP API", () => {
  async function startServer(dir: string): Promise<SwarmServer> {
    const server = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dataDir: dir,
      dryRun: true,
      paused: true,
      logSink: () => {},
      routineTickMs: 60_000,
    });
    servers.push(server);
    await waitFor(() => server.port !== 0, 2000, "server port");
    return server;
  }

  it("creates, lists, pauses, starts, stops and deletes jobs with validation", async () => {
    const dir = tempDir();
    const server = await startServer(dir);
    const base = `http://127.0.0.1:${server.port}`;
    const post = (path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const badDelay = await post("/jobs", { ...wifiJob(), id: "job-bad", status: "paused", delaySeconds: 2 });
    expect(badDelay.status).toBe(400);
    expect((await badDelay.json()).error).toBe("invalid_job");
    const badDuration = await post("/jobs", { ...wifiJob(), id: "job-bad", status: "paused", stopType: "duration" });
    expect(badDuration.status).toBe(400);
    const badUntil = await post("/jobs", { ...wifiJob(), id: "job-bad", status: "paused", stopType: "until" });
    expect(badUntil.status).toBe(400);

    const created = await post("/jobs", { ...wifiJob(), id: "job-api", status: "paused", stopType: "never" });
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    expect(createdBody.job).toMatchObject({ id: "job-api", name: "Keep Wi-Fi on", status: "paused", delaySeconds: 5 });
    expect(createdBody.jobs).toHaveLength(1);

    const listed = await (await fetch(`${base}/jobs`)).json();
    expect(listed.jobs).toHaveLength(1);
    expect(listed.jobs[0].goal).toBe("Open Settings and turn on Wi-Fi");

    const started = await post("/jobs/job-api/start");
    expect(started.status).toBe(200);
    expect((await started.json()).job.status).toBe("running");
    const paused = await post("/jobs/job-api/pause");
    expect((await paused.json()).job.status).toBe("paused");
    const stopped = await post("/jobs/job-api/stop");
    expect((await stopped.json()).job.status).toBe("stopped");

    const missing = await post("/jobs/missing/start");
    expect(missing.status).toBe(404);

    const removed = await fetch(`${base}/jobs/job-api`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect((await removed.json()).jobs).toEqual([]);
    expect((await (await fetch(`${base}/jobs`)).json()).jobs).toEqual([]);
  });

  it("saves jobs to automation.json next to routines", async () => {
    const dir = tempDir();
    const server = await startServer(dir);
    const res = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...wifiJob(), id: "job-disk", status: "paused" }),
    });
    expect(res.status).toBe(200);
    const disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.jobs).toHaveLength(1);
    expect(disk.jobs[0].id).toBe("job-disk");
  });
});
