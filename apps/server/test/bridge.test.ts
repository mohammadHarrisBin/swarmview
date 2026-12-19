import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createSwarmServer, type SwarmServer } from "../src/server";
import type { EngineTimings } from "../src/engine";
import { waitFor } from "./helpers";

const FAST: Partial<EngineTimings> = {
  stepMs: 2,
  cycleGapMs: 5,
  tickMs: 30,
  targetWaitMs: 200,
  registerPollMs: 5,
  refreshWaitMs: 400,
  preDispatchMs: 2,
  postDispatchMs: 2,
};

interface FakeDeviceOptions {
  deviceDryRun: boolean;
}

/**
 * Minimal stand-in for the Kotlin bridge: connects to `/stream?client=android`,
 * speaks the BRIDGE_HELLO / REGISTER_TARGETS / BRIDGE_ACK protocol and records
 * every BRIDGE_EXECUTE the server sends.
 */
async function startServerWithFakeDevice(options: FakeDeviceOptions) {
  const server: SwarmServer = createSwarmServer({
    port: 0,
    host: "127.0.0.1",
    persist: false,
    dryRun: false,
    goal: "Turn on Wi-Fi",
    paused: true,
    timings: FAST,
    logSink: () => {},
  });
  await waitFor(() => server.port !== 0, 2000, "server port");

  const frames: Array<Record<string, unknown>> = [];
  const executes: Array<Record<string, unknown>> = [];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/stream?client=android`);
  let wifiOn = false;

  const registerWifi = () => {
    socket.send(
      JSON.stringify({
        type: "REGISTER_TARGETS",
        source: "android",
        screen: "com.android.settings",
        targets: [
          {
            targetId: "n_0_wifi",
            label: "Wi-Fi",
            text: "Wi-Fi",
            kind: "toggle",
            checked: wifiOn,
            clickable: true,
            x: 0.1,
            y: 0.2,
            w: 0.8,
            h: 0.08,
          },
        ],
      }),
    );
  };

  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    frames.push(frame);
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
            dryRun: options.deviceDryRun,
          },
        }),
      );
      registerWifi();
      return;
    }
    if (frame.type === "BRIDGE_EXECUTE") {
      executes.push(frame);
      // Simulate the tap toggling Wi-Fi, acknowledge, then re-scan and register
      // the fresh screen (the executor waits for a target revision bump).
      wifiOn = true;
      socket.send(
        JSON.stringify({
          type: "BRIDGE_ACK",
          signalId: frame.signalId,
          eventId: frame.eventId,
          seq: frame.seq,
          status: "OK",
        }),
      );
      setTimeout(registerWifi, 20);
    }
  });

  await waitFor(
    () => socket.readyState === WebSocket.OPEN && frames.some((frame) => frame.type === "BRIDGE_STATE"),
    2000,
    "android bridge handshake",
  );
  // The client sends BRIDGE_HELLO and REGISTER_TARGETS asynchronously after HELLO.
  await waitFor(
    () => server.engine.androidDevice?.model === "Fake Pixel" && server.engine.targetCounts.android === 1,
    2000,
    "android device registration",
  );

  return { server, socket, frames, executes };
}

describe("Android bridge protocol", () => {
  let active: Awaited<ReturnType<typeof startServerWithFakeDevice>> | null = null;

  afterEach(async () => {
    if (!active) return;
    const { server, socket } = active;
    active = null;
    socket.removeAllListeners();
    socket.close();
    await server.close();
  });

  it("dispatches BRIDGE_EXECUTE to the device and completes the goal after the device ACKs", async () => {
    active = await startServerWithFakeDevice({ deviceDryRun: false });
    const { server, socket, frames, executes } = active;

    // Snapshot events from the broadcast stream the android client receives.
    const events: Array<Record<string, unknown>> = [];
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      // Broadcast AgentEvents have no `type` field; control frames do.
      if (frame.type === undefined && typeof frame.role === "string" && typeof frame.seq === "number") events.push(frame);
    });

    expect(server.engine.androidDevice?.model).toBe("Fake Pixel");
    expect(server.engine.targetCounts.android).toBe(1);
    const initialState = [...frames].reverse().find((frame) => frame.type === "BRIDGE_STATE");
    expect(initialState).toMatchObject({ killSwitch: false, dryRun: false, paused: true, scenario: "phone" });

    socket.send(JSON.stringify({ type: "START" }));
    await waitFor(() => events.some((event) => event.action === "GOAL_DONE"), 4000, "goal done");

    expect(executes).toHaveLength(1);
    const execute = executes[0]!;
    expect(execute).toMatchObject({
      type: "BRIDGE_EXECUTE",
      role: "executor",
      action: "TAP",
      targetId: "n_0_wifi",
      dryRun: false,
      killSwitch: false,
    });
    expect(execute.x).toBeCloseTo(0.5, 5);
    expect(execute.y).toBeCloseTo(0.24, 5);
    expect(typeof execute.signalId).toBe("string");
    expect(typeof execute.eventId).toBe("string");
    expect(typeof execute.seq).toBe("number");

    // The executor emitted EXECUTE → ACK with bridge=true, and the analyst saw
    // the fresh target after the tap and declared the goal done.
    expect(
      events.some(
        (event) =>
          event.role === "executor" &&
          event.action === "EXECUTE" &&
          (event.payload as Record<string, unknown>).bridge === true &&
          (event.payload as Record<string, unknown>).dryRun === false,
      ),
    ).toBe(true);
    expect(events.some((event) => event.role === "executor" && event.action === "ACK" && event.status === "success")).toBe(true);
    expect(events.some((event) => event.action === "VETO")).toBe(false);
    expect(events.every((event) => (event.payload as Record<string, unknown>).source !== "web")).toBe(true);
  });

  it("drops a silent bridge after the heartbeat timeout and pushes NO PHONE", async () => {
    const server: SwarmServer = createSwarmServer({
      port: 0,
      host: "127.0.0.1",
      persist: false,
      dryRun: true,
      paused: true,
      discoveryPort: null,
      bridgeHeartbeatMs: 60,
      bridgeStaleMs: 280,
      logSink: () => {},
    });
    await waitFor(() => server.port !== 0, 2000, "server port");
    const statusFrames: Array<Record<string, unknown>> = [];
    const stream = new WebSocket(`ws://127.0.0.1:${server.port}/stream`);
    stream.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame.type === "BRIDGE_STATUS") statusFrames.push(frame);
    });
    const device = new WebSocket(`ws://127.0.0.1:${server.port}/stream?client=android`, { autoPong: false });
    device.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame.type === "HELLO") {
        device.send(
          JSON.stringify({
            type: "BRIDGE_HELLO",
            device: {
              model: "Silent Phone",
              androidVersion: "14",
              screenWidth: 1080,
              screenHeight: 2400,
              dryRun: true,
            },
          }),
        );
      }
    });
    try {
      await waitFor(() => statusFrames.some((frame) => frame.androidBridgeConnected === true), 2000, "bridge connected");
      await waitFor(
        () => {
          const connectedAt = statusFrames.findIndex((frame) => frame.androidBridgeConnected === true);
          return connectedAt >= 0 && statusFrames.slice(connectedAt + 1).some((frame) => frame.androidBridgeConnected === false);
        },
        3000,
        "bridge stale timeout",
      );
      expect(server.engine.androidDevice).toBeNull();
    } finally {
      device.removeAllListeners();
      stream.removeAllListeners();
      device.close();
      stream.close();
      await server.close();
    }
  });

  it("vetoes live gestures with NO_BRIDGE when the device reports local dry-run", async () => {
    active = await startServerWithFakeDevice({ deviceDryRun: true });
    const { server, socket, executes } = active;

    const events: Array<Record<string, unknown>> = [];
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      // Broadcast AgentEvents have no `type` field; control frames do.
      if (frame.type === undefined && typeof frame.role === "string" && typeof frame.seq === "number") events.push(frame);
    });

    socket.send(JSON.stringify({ type: "START" }));
    await waitFor(() => events.some((event) => event.action === "VETO"), 4000, "risk veto");
    await waitFor(() => events.some((event) => event.action === "HOLD"), 4000, "blocked hold");

    const veto = events.find((event) => event.action === "VETO");
    expect(veto?.role).toBe("risk");
    expect((veto?.payload as Record<string, unknown>).ruleKinds).toContain("NO_BRIDGE");
    expect(executes).toHaveLength(0);
    expect(events.some((event) => event.role === "executor")).toBe(false);
    void server;
  });
});
