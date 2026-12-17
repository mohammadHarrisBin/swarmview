import { describe, expect, it } from "vitest";
import type { AgentEvent, BridgeAckMessage, BridgeExecuteMessage } from "@swarmview/protocol";
import { Executor, type BridgeTransport, type ExecutorDeps } from "../src/executor";
import { PaperLedger } from "../src/ledger";
import { SingleLock } from "../src/lock";
import { makeEmitter, silentLogger } from "./helpers";

function makeBridge(overrides: Partial<BridgeTransport> = {}) {
  const sent: BridgeExecuteMessage[] = [];
  const bridge: BridgeTransport = {
    isConnected: () => true,
    deviceDryRun: () => false,
    sendExecute: (message) => {
      sent.push(message);
      return true;
    },
    waitForAck: async (signalId, _signal, _timeoutMs): Promise<BridgeAckMessage | null> => ({
      type: "BRIDGE_ACK",
      signalId,
      eventId: "evt",
      seq: 1,
      status: "OK",
    }),
    ...overrides,
  };
  return { bridge, sent };
}

function setup(options: { bridge?: BridgeTransport; now?: () => number; preDispatchMs?: number; cooldownMs?: number } = {}) {
  const lock = new SingleLock();
  const ledger = new PaperLedger();
  const emitter = makeEmitter({ lockHolder: () => (lock.holder() as AgentEvent["lockHolder"]) });
  const deps: ExecutorDeps = {
    lock,
    ledger,
    emit: emitter.emit,
    log: silentLogger,
    bridge: options.bridge ?? makeBridge().bridge,
    now: options.now,
    preDispatchMs: options.preDispatchMs ?? 2,
    postDispatchMs: 1,
    ackTimeoutMs: 50,
    cooldownMs: options.cooldownMs ?? 1200,
    lockTtlMs: 5000,
  };
  const executor = new Executor(deps);
  const actions = () => emitter.events.map((event) => `${event.role}:${event.action}`);
  return { executor, lock, ledger, emitter, actions };
}

const PHONE_BOX = { x: 0.1, y: 0.2, w: 0.2, h: 0.1 };
const okSignal = () => new AbortController().signal;

describe("Executor: phone dry-run", () => {
  it("follows LOCK → EXECUTE → UNLOCK and releases the lock", async () => {
    const { executor, lock, emitter, actions } = setup();
    const result = await executor.executePhone({
      signalId: "p-1",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      label: "Settings",
      dryRun: true,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("executed");
    expect(actions()).toEqual(["executor:LOCK", "executor:EXECUTE", "executor:UNLOCK"]);
    expect(lock.holder()).toBeNull();

    const [lockEvent, executeEvent, unlockEvent] = emitter.events as [AgentEvent, AgentEvent, AgentEvent];
    expect(lockEvent.payload).toMatchObject({ scenario: "phone", dryRun: true });
    expect(lockEvent.lockHolder).toBe("executor");
    expect(lockEvent.reasoning).toContain("DRY_RUN");
    expect(executeEvent).toMatchObject({ x: 0.2, y: 0.25, targetId: "app_settings", status: "success" });
    expect(executeEvent.payload).toMatchObject({
      scenario: "phone",
      action: "TAP",
      dryRun: true,
      simulated: true,
      targetId: "app_settings",
      label: "Settings",
    });
    expect(executeEvent.reasoning).toContain("Simulated tap");
    expect(unlockEvent.lockHolder).toBeNull();
    expect(unlockEvent.payload).toMatchObject({ lock: "released", scenario: "phone" });
  });

  it("carries action + text through a DRY_RUN TEXT_INPUT", async () => {
    const { executor, emitter } = setup();
    const result = await executor.executePhone({
      signalId: "p-text",
      action: "TEXT_INPUT",
      targetId: "search_box",
      box: { x: 0.1, y: 0.1, w: 0.8, h: 0.06 },
      text: "coffee",
      dryRun: true,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("executed");
    const executeEvent = emitter.events.find((event) => event.action === "EXECUTE");
    expect(executeEvent?.payload).toMatchObject({ action: "TEXT_INPUT", text: "coffee", dryRun: true });
    expect(executeEvent?.reasoning).toContain("Simulated text input");
  });

  it("blocks duplicate signalIds", async () => {
    const { executor, emitter } = setup();
    const request = {
      signalId: "p-dup",
      action: "TAP" as const,
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: true,
      signal: okSignal(),
      isKilled: () => false,
    };
    expect(await executor.executePhone(request)).toBe("executed");
    expect(executor.hasProcessed("p-dup")).toBe(true);
    const before = emitter.events.length;
    expect(await executor.executePhone(request)).toBe("failed");
    const fail = emitter.events[before];
    expect(fail).toMatchObject({ action: "FAIL", status: "error" });
    expect(fail?.payload.reason).toBe("duplicate_signal");
  });

  it("aborts before dispatch when the kill switch flips during the pre-dispatch window", async () => {
    const { executor, lock, ledger, emitter } = setup({ preDispatchMs: 200 });
    let killed = false;
    const controller = new AbortController();
    const pending = executor.executePhone({
      signalId: "p-kill",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: true,
      signal: controller.signal,
      isKilled: () => killed,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    killed = true;
    controller.abort();
    expect(await pending).toBe("aborted");
    expect(emitter.events.some((event) => event.action === "EXECUTE")).toBe(false);
    const unlock = emitter.events.find((event) => event.action === "UNLOCK");
    expect(unlock?.payload).toMatchObject({ aborted: true, reason: "kill_switch" });
    expect(lock.holder()).toBeNull();
    expect(ledger.getFills()).toHaveLength(0);
  });

  it("fails without dispatching if the single lock is held by someone else", async () => {
    const { executor, lock, emitter } = setup();
    const held = lock.acquire("executor", { signalId: "other", ttlMs: 5000, now: Date.now() });
    expect(held.ok).toBe(true);
    const result = await executor.executePhone({
      signalId: "p-lock",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: true,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("failed");
    expect(emitter.events.map((event) => event.action)).toEqual(["FAIL"]);
    expect(emitter.events[0]?.payload).toMatchObject({ reason: "lock_held", holder: "executor" });
    expect(lock.holder()).toBe("executor");
  });
});

describe("Executor: phone live via bridge", () => {
  it("refuses live dispatch without a connected bridge", async () => {
    const { bridge, sent } = makeBridge({ isConnected: () => false });
    const { executor, lock, emitter } = setup({ bridge });
    const result = await executor.executePhone({
      signalId: "p-live",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("failed");
    expect(sent).toHaveLength(0);
    expect(emitter.events.some((event) => event.action === "EXECUTE")).toBe(false);
    expect(emitter.events.some((event) => event.action === "FAIL" && event.payload.reason === "bridge_disconnected")).toBe(true);
    expect(lock.holder()).toBeNull();
  });

  it("refuses live dispatch when the device has its local dry-run switch on", async () => {
    const { bridge, sent } = makeBridge({ deviceDryRun: () => true });
    const { executor, emitter } = setup({ bridge });
    const result = await executor.executePhone({
      signalId: "p-device-dry",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("failed");
    expect(sent).toHaveLength(0);
    expect(emitter.events.some((event) => event.action === "FAIL" && event.payload.reason === "device_dry_run")).toBe(true);
  });

  it("sends BRIDGE_EXECUTE with role executor and reports the device ACK", async () => {
    const { bridge, sent } = makeBridge();
    const { executor, lock, ledger, emitter, actions } = setup({ bridge });
    const result = await executor.executePhone({
      signalId: "p-ack",
      action: "TEXT_INPUT",
      targetId: "search_box",
      box: PHONE_BOX,
      text: "hello",
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("executed");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "BRIDGE_EXECUTE",
      signalId: "p-ack",
      role: "executor",
      action: "TEXT_INPUT",
      targetId: "search_box",
      x: 0.2,
      y: 0.25,
      text: "hello",
      dryRun: false,
      killSwitch: false,
    });
    expect(actions()).toEqual(["executor:LOCK", "executor:EXECUTE", "executor:ACK", "executor:UNLOCK"]);
    expect(emitter.events[1]?.payload).toMatchObject({ bridge: true, awaitingAck: true, dryRun: false });
    expect(lock.holder()).toBeNull();
    expect(ledger.openPositions()).toBe(0);
  });

  it("reports device rejection and ACK timeout as failures with the lock released", async () => {
    const rejecting = makeBridge({
      waitForAck: async (signalId) => ({
        type: "BRIDGE_ACK",
        signalId,
        eventId: "evt",
        seq: 1,
        status: "FAIL",
        reason: "node_gone",
      }),
    });
    const rejected = setup({ bridge: rejecting.bridge });
    const rejectedResult = await rejected.executor.executePhone({
      signalId: "p-reject",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(rejectedResult).toBe("failed");
    expect(
      rejected.emitter.events.some(
        (event) => event.action === "FAIL" && event.payload.reason === "node_gone",
      ),
    ).toBe(true);
    expect(rejected.lock.holder()).toBeNull();

    const timingOut = makeBridge({ waitForAck: async () => null });
    const timedOut = setup({ bridge: timingOut.bridge });
    const timedOutResult = await timedOut.executor.executePhone({
      signalId: "p-timeout",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(timedOutResult).toBe("failed");
    expect(
      timedOut.emitter.events.some(
        (event) => event.action === "FAIL" && event.payload.reason === "ack_timeout",
      ),
    ).toBe(true);
    expect(timedOut.lock.holder()).toBeNull();
  });

  it("reports a closed bridge socket as a send failure", async () => {
    const { bridge } = makeBridge({ sendExecute: () => false });
    const { executor, lock, emitter } = setup({ bridge });
    const result = await executor.executePhone({
      signalId: "p-send-fail",
      action: "TAP",
      targetId: "app_settings",
      box: PHONE_BOX,
      dryRun: false,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("failed");
    expect(emitter.events.some((event) => event.action === "FAIL" && event.payload.reason === "bridge_send_failed")).toBe(true);
    expect(lock.holder()).toBeNull();
  });
});

describe("Executor: paper trading", () => {
  it("fills a paper order into the ledger and records the fill", async () => {
    let now = 1_000_000;
    const { executor, lock, ledger, emitter, actions } = setup({ now: () => now });
    const result = await executor.executeTrade({
      signalId: "t-1",
      side: "BUY",
      price: 100,
      sizeUsd: 50,
      source: "human",
      origin: "manual",
      dryRun: true,
      feed: "simulated",
      simulated: true,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("executed");
    expect(actions()).toEqual(["executor:LOCK", "executor:EXECUTE", "executor:UNLOCK"]);
    expect(ledger.openPositions()).toBe(1);
    expect(ledger.getFills()).toHaveLength(1);
    expect(ledger.getFills()[0]).toMatchObject({
      signalId: "t-1",
      side: "BUY",
      price: 100,
      sizeUsd: 50,
      source: "human",
    });
    const execute = emitter.events.find((event) => event.action === "EXECUTE") as AgentEvent;
    expect(execute.payload).toMatchObject({
      scenario: "trading",
      side: "BUY",
      price: 100,
      sizeUsd: 50,
      source: "human",
      origin: "manual",
      paper: true,
      live: false,
      dryRun: true,
      pnlRealized: 0,
      opened: true,
    });
    expect(execute.reasoning).toMatch(/^Paper BUY \$50\.00/);
    expect(emitter.events[0]?.reasoning).toContain("PAPER");
    expect(lock.holder()).toBeNull();
  });

  it("rejects a second fill inside the executor cooldown, then allows it after", async () => {
    let now = 1_000_000;
    const { executor, ledger, emitter } = setup({ now: () => now });
    const fill = (signalId: string, side: "BUY" | "SELL", price: number) =>
      executor.executeTrade({
        signalId,
        side,
        price,
        sizeUsd: 50,
        source: "analyst",
        dryRun: true,
        signal: okSignal(),
        isKilled: () => false,
      });
    expect(await fill("t-a", "BUY", 100)).toBe("executed");
    expect(await fill("t-b", "SELL", 110)).toBe("failed");
    const fail = emitter.events.find((event) => event.action === "FAIL");
    expect(fail?.payload.reason).toBe("cooldown");
    expect(ledger.openPositions()).toBe(1);
    expect(ledger.getFills()).toHaveLength(1);

    now += 2000;
    expect(await fill("t-c", "SELL", 110)).toBe("executed");
    expect(ledger.openPositions()).toBe(0);
    expect(ledger.realizedPnl(now)).toBeCloseTo(5, 6); // qty 0.5 * +10
    const fills = emitter.events.filter((event) => event.action === "EXECUTE");
    expect(fills[1]?.payload).toMatchObject({ pnlRealized: 5, opened: false });
  });

  it("rejects invalid orders at dispatch without touching the ledger", async () => {
    const { executor, ledger, emitter } = setup();
    const result = await executor.executeTrade({
      signalId: "t-bad",
      side: "BUY",
      price: 0,
      sizeUsd: 10,
      source: "human",
      dryRun: true,
      signal: okSignal(),
      isKilled: () => false,
    });
    expect(result).toBe("failed");
    expect(ledger.getFills()).toHaveLength(0);
    expect(emitter.events.some((event) => event.action === "FAIL" && event.payload.reason === "invalid_order")).toBe(true);
  });
});
