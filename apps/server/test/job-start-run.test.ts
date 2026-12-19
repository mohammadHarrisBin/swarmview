import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createSwarmServer, type SwarmServer } from "../src/server";
import { waitFor } from "./helpers";

const NO_LLM = { apiKey: "", baseUrl: "", model: "", timeoutMs: 2000 };
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "swarmview-job-startrun-"));
const FAST_TIMINGS = { stepMs: 5, cycleGapMs: 15, tickMs: 50, targetWaitMs: 60, executeHoldMs: 10, bridgeTimeoutMs: 500 };

let active: SwarmServer | null = null;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  if (active) await active.close();
  active = null;
});

async function boot() {
  active = createSwarmServer({
    port: 0,
    host: "127.0.0.1",
    persist: false,
    dryRun: true,
    paused: true,
    discoveryPort: null,
    dataDir: TMP_DATA,
    llm: NO_LLM,
    timings: FAST_TIMINGS,
    logSink: () => {},
  });
  await waitFor(() => active!.port !== 0, 2000, "server port");
  return "http://127.0.0.1:" + active.port;
}

async function connectPhone(base: string) {
  const device = new WebSocket(base.replace("http", "ws") + "/stream?client=android");
  sockets.push(device);
  device.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (frame.type === "HELLO") {
      device.send(JSON.stringify({
        type: "BRIDGE_HELLO",
        device: {
          model: "Nothing Phone", androidVersion: "15", screenWidth: 1080, screenHeight: 2400,
          packageName: "com.android.settings", dryRun: true, deviceDryRun: true, localStop: false, overlayReady: true,
        },
      }));
      device.send(JSON.stringify({
        type: "REGISTER_TARGETS",
        source: "android",
        screen: "com.android.settings",
        targets: [{ targetId: "n_0_wifi", label: "Wi-Fi", kind: "nav", clickable: true, x: 0.1, y: 0.2, w: 0.8, h: 0.08 }],
      }));
    }
  });
  await waitFor(() => active!.engine.targetCounts.android === 1, 3000, "phone registered");
}

async function health(base: string) {
  return (await (await fetch(base + "/health")).json()) as { paused: boolean; goal: string; killSwitch: boolean };
}

const wifiJob = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: "Wi-Fi job",
  goal: "Open Wi-Fi settings",
  delaySeconds: 30,
  stopType: "never",
  ...extra,
});

describe("jobs start immediately without typing a goal or pressing Run", () => {
  it("starting a paused job on a freshly booted paused server unpauses and runs it", async () => {
    const base = await boot();
    await connectPhone(base);
    expect((await health(base)).paused).toBe(true);

    const created = await fetch(base + "/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(wifiJob("job-start-later", { status: "paused" })),
    });
    expect(created.status).toBe(200);
    expect((await health(base)).paused).toBe(true);

    const started = await fetch(base + "/jobs/job-start-later/start", { method: "POST" });
    expect(started.status).toBe(200);
    await waitFor(() => active!.engine.jobs.find((j) => j.id === "job-start-later")!.runs! >= 1, 3000, "job iteration started");
    const h = await health(base);
    expect(h.paused).toBe(false);
    expect(h.goal).toBe("Open Wi-Fi settings");
  });

  it("creating a running job on a paused server starts it right away", async () => {
    const base = await boot();
    await connectPhone(base);
    const created = await fetch(base + "/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(wifiJob("job-create-run", { status: "running" })),
    });
    expect(created.status).toBe(200);
    await waitFor(() => (active!.engine.jobs.find((j) => j.id === "job-create-run")?.runs ?? 0) >= 1, 3000, "created job ran");
    expect((await health(base)).paused).toBe(false);
  });

  it("creates a Trade job with blank name and goal by auto-generating both", async () => {
    const base = await boot();
    const res = await fetch(base + "/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "job-blank-trade",
        name: "",
        goal: "",
        jobType: "trade",
        status: "paused",
        delaySeconds: 45,
        stopType: "never",
        trade: {
          app: "MetaTrader 5", symbol: "eurusd", direction: "both", lotSize: 0.01, stopLoss: 2, takeProfit: 3,
          maxOpenTrades: 1, cooldownSeconds: 180, onlyOpenWhenNone: true,
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job: { name: string; goal: string; status?: string } };
    expect(body.job.name).toBe("MT5 EURUSD Trade");
    expect(body.job.goal).toBe("Trade EURUSD on MetaTrader 5");
    expect(body.job.status).toBe("paused");
  });

  it("refuses to start a job while the kill switch is engaged and says why", async () => {
    const base = await boot();
    await fetch(base + "/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(wifiJob("job-killed", { status: "paused" })),
    });
    active!.engine.handleCommand({ type: "KILL" });
    const res = await fetch(base + "/jobs/job-killed/start", { method: "POST" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message.toLowerCase()).toContain("kill switch");
    expect(active!.engine.jobs.find((j) => j.id === "job-killed")?.status).toBe("paused");
  });
});
