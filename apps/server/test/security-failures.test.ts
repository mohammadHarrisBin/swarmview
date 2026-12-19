import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { AppSettings, CustomAgent } from "@swarmview/protocol";
import { llmFallbackMessage } from "../src/analyst";
import { SwarmEngine, type EngineTimings } from "../src/engine";
import { isMaskedSecret, maskSecret, redactAgent, redactSettings, scrubSecrets } from "../src/redact";
import { getLanAddresses } from "../src/network";
import { createSwarmServer, isOriginAllowed, type SwarmServer } from "../src/server";
import { makeEmitter, silentLogger, waitFor } from "./helpers";

const dirs: string[] = [];
const servers: SwarmServer[] = [];
const closers: Array<() => Promise<void> | void> = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-sec-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

async function startServer(extra: Partial<Parameters<typeof createSwarmServer>[0]> = {}): Promise<SwarmServer> {
  const server = createSwarmServer({
    port: 0,
    host: "127.0.0.1",
    persist: true,
    dataDir: tempDir(),
    dryRun: true,
    paused: true,
    goal: "Open Settings and turn on Wi-Fi",
    logSink: () => {},
    routineTickMs: 60_000,
    ...extra,
  });
  servers.push(server);
  await waitFor(() => server.port !== 0, 2000, "server port");
  return server;
}

describe("secret redaction", () => {
  it("masks keys and marks hasApiKey without leaking the value", () => {
    expect(maskSecret("sk-super-secret-1234")).toBe("••••1234");
    expect(maskSecret("abc")).toBe("••••");
    expect(maskSecret("")).toBeNull();
    expect(maskSecret(null)).toBeNull();
    expect(isMaskedSecret("••••1234")).toBe(true);
    expect(isMaskedSecret("sk-real")).toBe(false);

    const settings: AppSettings = {
      llm: {
        provider: "openai",
        apiKey: "sk-super-secret-1234",
        baseUrl: "https://llm.test/v1",
        model: "model-a",
        roleModels: { analyst: { apiKey: "sk-role-secret-9999", model: "model-b" } },
      },
      blockedApps: ["Wallet"],
      fastMode: true,
    };
    const redacted = redactSettings(settings);
    expect(redacted.llm.apiKey).toBe("••••1234");
    expect(redacted.llm.hasApiKey).toBe(true);
    expect(redacted.llm.roleModels?.analyst?.apiKey).toBe("••••9999");
    expect(redacted.llm.roleModels?.analyst?.hasApiKey).toBe(true);
    expect(JSON.stringify(redacted)).not.toContain("sk-super-secret");
    expect(JSON.stringify(redacted)).not.toContain("sk-role-secret");

    const agent: CustomAgent = { id: "a1", name: "A", role: "analyst", description: "d", color: "#000", apiKey: "sk-agent-secret-7777" };
    const redactedAgent = redactAgent(agent);
    expect(redactedAgent.apiKey).toBe("••••7777");
    expect(redactedAgent.hasApiKey).toBe(true);
    expect(JSON.stringify(redactedAgent)).not.toContain("sk-agent-secret");
  });

  it("scrubs secrets from log and error text", () => {
    const text = 'Authorization: Bearer sk-abcdef123456 apiKey="sk-zzzzzzzz9999" key=sk-known-secret';
    const scrubbed = scrubSecrets(text, "sk-known-secret");
    expect(scrubbed).not.toContain("sk-abcdef123456");
    expect(scrubbed).not.toContain("sk-zzzzzzzz9999");
    expect(scrubbed).not.toContain("sk-known-secret");
    expect(scrubSecrets("plain message")).toBe("plain message");
  });
});

describe("settings and agents API never return real keys", () => {
  it("masks GET /settings, keeps the saved key when a masked placeholder is sent back, and masks /agents", async () => {
    const server = await startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const saved = await post("/settings", {
      llm: { provider: "openai", apiKey: "sk-real-key-1234", baseUrl: "https://llm.test/v1", model: "model-a" },
    });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(savedText).not.toContain("sk-real-key-1234");
    expect(JSON.parse(savedText).settings.llm).toMatchObject({ apiKey: "••••1234", hasApiKey: true });

    const got = await (await fetch(`${base}/settings`)).text();
    expect(got).not.toContain("sk-real-key-1234");
    expect(JSON.parse(got).settings.llm.apiKey).toBe("••••1234");

    // Sending the masked placeholder back must keep the real key on the server.
    const roundTrip = await post("/settings", { llm: { provider: "openai", apiKey: "••••1234", model: "model-b" } });
    expect(roundTrip.status).toBe(200);
    expect(server.engine.settings.llm.apiKey).toBe("sk-real-key-1234");
    expect(server.engine.settings.llm.model).toBe("model-b");

    // Explicit null clears the key.
    await post("/settings", { llm: { provider: "openai", apiKey: null } });
    expect(server.engine.settings.llm.apiKey).toBeNull();

    // Agents: apiKey is masked in responses and masked input keeps the saved key.
    const agent = { id: "ag-1", name: "Helper", role: "analyst", description: "d", color: "#0EA5E9", apiKey: "sk-agent-key-5555" };
    const agentRes = await post("/agents", agent);
    const agentText = await agentRes.text();
    expect(agentText).not.toContain("sk-agent-key-5555");
    expect(JSON.parse(agentText).agent).toMatchObject({ apiKey: "••••5555", hasApiKey: true });

    const listText = await (await fetch(`${base}/agents`)).text();
    expect(listText).not.toContain("sk-agent-key-5555");

    await post("/agents", { ...agent, apiKey: "••••5555", name: "Helper 2" });
    expect(server.engine.customAgents[0]?.apiKey).toBe("sk-agent-key-5555");
    expect(server.engine.customAgents[0]?.name).toBe("Helper 2");
  });
});

describe("origin checks and input limits", () => {
  it("allows localhost origins and rejects unknown browser origins", async () => {
    expect(isOriginAllowed(undefined)).toBe(true);
    expect(isOriginAllowed("http://localhost:5173")).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:5173")).toBe(true);
    expect(isOriginAllowed("http://evil.example")).toBe(false);
    expect(isOriginAllowed("http://192.168.1.5:5173", ["http://192.168.1.5:5173"])).toBe(true);
    // LAN addresses of this computer work on any port, with or without ALLOWED_ORIGINS.
    expect(isOriginAllowed("http://192.168.1.10:5173", [], ["192.168.1.10"])).toBe(true);
    expect(isOriginAllowed("http://192.168.1.10:8080", [], ["192.168.1.10"])).toBe(true);
    expect(isOriginAllowed("http://192.168.1.99:5173", [], ["192.168.1.10"])).toBe(false);
    expect(isOriginAllowed("http://lan.test:5173/", ["http://lan.test:5173"])).toBe(true);

    const server = await startServer({ allowedOrigins: ["http://lan.test:5173"] });
    const base = `http://127.0.0.1:${server.port}`;

    const evil = await fetch(`${base}/health`, { headers: { origin: "http://evil.example" } });
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({ ok: false, error: "origin_not_allowed" });

    const local = await fetch(`${base}/health`, { headers: { origin: "http://localhost:5173" } });
    expect(local.status).toBe(200);
    expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");

    // The web UI on 127.0.0.1:5173 can read /network and pass CORS preflight.
    const network = await fetch(`${base}/network`, { headers: { origin: "http://127.0.0.1:5173" } });
    expect(network.status).toBe(200);
    expect(network.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect((await network.json()).ok).toBe(true);
    const preflight = await fetch(`${base}/settings`, {
      method: "OPTIONS",
      headers: { origin: "http://127.0.0.1:5173", "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("content-type");

    // A browser opened from this computer's LAN address works too.
    const lanAddress = getLanAddresses()[0];
    if (lanAddress) {
      for (const path of ["/health", "/network"]) {
        const lanUi = await fetch(`${base}${path}`, { headers: { origin: `http://${lanAddress}:5173` } });
        expect(lanUi.status, path).toBe(200);
        expect(lanUi.headers.get("access-control-allow-origin")).toBe(`http://${lanAddress}:5173`);
      }
    }

    const lan = await fetch(`${base}/health`, { headers: { origin: "http://lan.test:5173" } });
    expect(lan.status).toBe(200);

    const none = await fetch(`${base}/health`);
    expect(none.status).toBe(200);
    expect(none.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rejects WebSocket upgrades from unknown origins and closes oversized frames", async () => {
    const server = await startServer();
    const url = `ws://127.0.0.1:${server.port}/stream`;

    const rejected = new WebSocket(url, { headers: { origin: "http://evil.example" } });
    const rejectedResult = await new Promise<string>((resolve) => {
      rejected.on("open", () => resolve("open"));
      rejected.on("error", () => resolve("error"));
      rejected.on("unexpected-response", (_req, res) => resolve(`status_${res.statusCode}`));
    });
    expect(rejectedResult).not.toBe("open");
    rejected.terminate();

    const allowed = new WebSocket(url, { headers: { origin: "http://localhost:5173" } });
    await waitFor(() => allowed.readyState === WebSocket.OPEN, 2000, "ws open");
    const closed = new Promise<number>((resolve) => allowed.on("close", (code) => resolve(code)));
    allowed.send(JSON.stringify({ type: "SET_GOAL", value: "x".repeat(300 * 1024) }));
    expect(await closed).toBe(1009);
  });
});

describe("live bridge status over WebSocket", () => {
  it("flips web clients to phone-connected on BRIDGE_HELLO and back to offline on close", async () => {
    const server = await startServer();
    const port = server.port;
    const web = new WebSocket(`ws://127.0.0.1:${port}/stream`);
    const frames: Array<Record<string, any>> = [];
    web.on("message", (data) => {
      try {
        frames.push(JSON.parse(data.toString()));
      } catch {
        // ignore non-JSON frames
      }
    });
    await waitFor(() => web.readyState === WebSocket.OPEN, 2000, "web ws open");
    const lastStatus = () => [...frames].reverse().find((frame) => frame.type === "BRIDGE_STATUS");
    await waitFor(() => lastStatus() !== undefined, 2000, "initial bridge status");
    expect(lastStatus()).toMatchObject({ androidBridgeConnected: false });

    const android = new WebSocket(`ws://127.0.0.1:${port}/stream?client=android`);
    await waitFor(() => android.readyState === WebSocket.OPEN, 2000, "android ws open");
    android.send(
      JSON.stringify({
        type: "BRIDGE_HELLO",
        device: {
          model: "Nothing A059P",
          androidVersion: "16",
          screenWidth: 1080,
          screenHeight: 2400,
          packageName: "com.android.settings",
          dryRun: true,
        },
      }),
    );
    await waitFor(
      () => lastStatus()?.androidBridgeConnected === true && lastStatus()?.androidDevice?.model === "Nothing A059P",
      2000,
      "phone connected status",
    );
    expect(server.engine.androidDevice?.model).toBe("Nothing A059P");

    android.close();
    await waitFor(() => lastStatus()?.androidBridgeConnected === false, 2000, "phone offline status");
    web.close();
  });
});

describe("LLM failure messages", () => {
  it("maps fallback reasons to clear user messages", () => {
    expect(llmFallbackMessage("timeout")).toContain("timed out");
    expect(llmFallbackMessage("http_401")).toContain("rejected the API key");
    expect(llmFallbackMessage("http_404", "bad-model")).toContain('Model "bad-model" was not found');
    expect(llmFallbackMessage("http_500")).toContain("HTTP 500");
    expect(llmFallbackMessage("network_error")).toContain("Could not reach the LLM endpoint");
    expect(llmFallbackMessage("schema_invalid")).toContain("invalid response");
    expect(llmFallbackMessage("weird_reason")).toContain("weird_reason");
  });

  it("emits a clear ERROR event when the model is missing, then continues with the heuristic", async () => {
    // A fake LLM endpoint that always answers 404 (unknown model).
    const llm = http.createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
    });
    await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => llm.close(() => resolve())));
    const llmPort = (llm.address() as { port: number }).port;

    const emitter = makeEmitter();
    const engine = new SwarmEngine({
      emit: emitter.emit,
      log: silentLogger,
      dataDir: tempDir(),
      dryRun: true,
      llm: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: "sk-test-key-0000", model: "missing-model", timeoutMs: 1500 },
      goal: "Open Settings and turn on Wi-Fi",
      timings: FAST,
    });
    closers.push(() => engine.close());
    engine.registerTargets("web", {
      type: "REGISTER_TARGETS",
      source: "web",
      screen: "launcher",
      targets: [{ targetId: "app_settings", label: "Settings", kind: "app", clickable: true, x: 0.2, y: 0.3, w: 0.2, h: 0.1 }],
    });
    engine.handleCommand({ type: "START" });

    await waitFor(
      () => emitter.events.some((event) => event.action === "ERROR" && event.role === "analyst"),
      4000,
      "llm fallback error event",
    );
    const error = emitter.events.find((event) => event.action === "ERROR" && event.role === "analyst");
    expect(error?.payload.message).toContain('Model "missing-model" was not found');
    expect(error?.reasoning).toContain("not found");
    // The run continues with the heuristic and the executor lock is not stuck.
    await waitFor(() => emitter.events.some((event) => event.action === "PROPOSE"), 4000, "heuristic propose");
    expect(engine.lockHolder).toBeNull();
  });
});

describe("bridge disconnect during a live run", () => {
  it("stops the run with a clear ERROR event and releases the executor lock", async () => {
    const server = await startServer({ dryRun: false, paused: true, goal: "Turn on Wi-Fi", timings: FAST });
    const events: Array<Record<string, unknown>> = [];
    // A separate browser-style stream client observes events after the phone drops.
    const observer = new WebSocket(`ws://127.0.0.1:${server.port}/stream`);
    observer.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame.type === undefined && typeof frame.role === "string" && typeof frame.seq === "number") events.push(frame);
    });
    closers.push(() => {
      observer.removeAllListeners();
      observer.terminate();
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/stream?client=android`);
    closers.push(() => {
      socket.removeAllListeners();
      socket.terminate();
    });

    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame.type === "HELLO") {
        socket.send(
          JSON.stringify({
            type: "BRIDGE_HELLO",
            device: {
              model: "Fake Pixel",
              androidVersion: "14",
              screenWidth: 1080,
              screenHeight: 2400,
              packageName: "com.android.settings",
              dryRun: false,
            },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "REGISTER_TARGETS",
            source: "android",
            screen: "com.android.settings",
            targets: [
              { targetId: "n_0_wifi", label: "Wi-Fi", text: "Wi-Fi", kind: "toggle", checked: false, clickable: true, x: 0.1, y: 0.2, w: 0.8, h: 0.08 },
            ],
          }),
        );
      }
      if (frame.type === "BRIDGE_EXECUTE") {
        // Device dies before acknowledging the gesture.
        setTimeout(() => socket.close(), 30);
      }
    });

    await waitFor(() => socket.readyState === WebSocket.OPEN, 2000, "bridge open");
    await waitFor(() => server.engine.targetCounts.android === 1, 2000, "android targets");
    socket.send(JSON.stringify({ type: "START" }));

    await waitFor(
      () => events.some((event) => event.action === "ERROR" && String((event.payload as Record<string, unknown>).message ?? "").includes("bridge disconnected")),
      4000,
      "bridge disconnect error event",
    );
    const error = events.find((event) => event.action === "ERROR");
    expect(error?.role).toBe("executor");
    expect(error?.reasoning).toContain("Reconnect the phone and press Start");

    // The executor lock is released and the run does not keep dispatching.
    await waitFor(() => server.engine.lockHolder === null, 2000, "lock released");
    const executes = events.filter((event) => event.action === "EXECUTE");
    expect(executes).toHaveLength(1);
    expect(events.some((event) => event.action === "GOAL_DONE")).toBe(false);
  });
});

describe("model test/verify with saved endpoint", () => {
  it("uses the saved base URL and key when the request leaves both blank", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const llm = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.endsWith("/models")) res.end(JSON.stringify({ data: [{ id: "cheap-model" }] }));
      else res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
    });
    await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => llm.close(() => resolve())));
    const llmPort = (llm.address() as { port: number }).port;

    const server = await startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    await post("/settings", { llm: { provider: "custom", apiKey: "sk-saved-key-4321", baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: "cheap-model" } });

    const test = (await (await post("/models/test", {})).json()) as { ok: boolean; models?: string[] };
    expect(test.ok).toBe(true);
    expect(test.models).toEqual(["cheap-model"]);

    const verify = (await (await post("/models/verify", { model: "cheap-model" })).json()) as { ok: boolean };
    expect(verify.ok).toBe(true);
    expect(seen.length).toBe(2);
    expect(seen.every((item) => item.auth === "Bearer sk-saved-key-4321")).toBe(true);
    expect(seen[0]?.url).toBe("/v1/models");
    expect(seen[1]?.url).toBe("/v1/chat/completions");
  });
});
