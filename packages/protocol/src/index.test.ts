import { describe, expect, it } from "vitest";
import {
  AgentEventSchema,
  AnalystDecisionSchema,
  BridgeExecuteMessageSchema,
  ChatSessionSchema,
  ControlCommandSchema,
  ROLE_COLORS,
  RoutineSchema,
  SaveRoutineMessageSchema,
  TargetBoxSchema,
} from "./index";

const baseEvent = {
  id: "evt-1",
  runId: "run-1",
  ts: "2026-12-17T10:00:00.000Z",
  seq: 1,
  agentId: "scanner-1",
  role: "scanner" as const,
  color: ROLE_COLORS.scanner,
  status: "reading" as const,
  action: "READ" as const,
  targetId: "app_settings",
  x: 0.5,
  y: 0.5,
  payload: {},
  lockHolder: null,
};

describe("protocol", () => {
  it("pins the four role colors", () => {
    expect(ROLE_COLORS).toEqual({
      scanner: "#0EA5E9",
      analyst: "#F59E0B",
      risk: "#F43F5E",
      executor: "#10B981",
    });
  });

  it("accepts a valid AgentEvent and rejects a mismatched role color", () => {
    expect(AgentEventSchema.safeParse(baseEvent).success).toBe(true);
    expect(AgentEventSchema.safeParse({ ...baseEvent, color: "#FFD600" }).success).toBe(false);
  });

  it("rejects coordinates outside 0..1", () => {
    expect(AgentEventSchema.safeParse({ ...baseEvent, x: 1.2 }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...baseEvent, y: -0.01 }).success).toBe(false);
  });

  it("validates control commands and target registrations", () => {
    expect(ControlCommandSchema.safeParse({ type: "KILL" }).success).toBe(true);
    expect(ControlCommandSchema.safeParse({ type: "SET_DRY_RUN", value: false }).success).toBe(true);
    expect(ControlCommandSchema.safeParse({ type: "SET_DRY_RUN" }).success).toBe(false);
    expect(ControlCommandSchema.safeParse({ type: "NOPE" }).success).toBe(false);
    expect(
      TargetBoxSchema.safeParse({
        targetId: "btn_buy",
        label: "Buy",
        x: 0.1,
        y: 0.2,
        w: 0.3,
        h: 0.05,
        kind: "button",
      }).success,
    ).toBe(true);
  });

  it("enforces the analyst structured output contract", () => {
    const good = {
      action: "BUY",
      sizeUsd: 25,
      confidence: 0.8,
      targetId: "btn_buy",
      reason: "Momentum breakout with clean risk",
    };
    expect(AnalystDecisionSchema.safeParse(good).success).toBe(true);
    expect(AnalystDecisionSchema.safeParse({ ...good, confidence: 1.2 }).success).toBe(false);
    expect(AnalystDecisionSchema.safeParse({ ...good, reason: "one two three four five six seven eight nine ten eleven twelve thirteen" }).success).toBe(false);
    expect(AnalystDecisionSchema.safeParse({ ...good, extra: true }).success).toBe(false);
    expect(AnalystDecisionSchema.safeParse({ ...good, action: "SCROLL", direction: "left" }).success).toBe(true);
    expect(AnalystDecisionSchema.safeParse({ ...good, action: "SCROLL", direction: "diagonal" }).success).toBe(false);
  });

  it("accepts an optional swipe direction on BRIDGE_EXECUTE", () => {
    const exec = {
      type: "BRIDGE_EXECUTE",
      signalId: "sig-1",
      eventId: "evt-1",
      seq: 3,
      role: "executor",
      action: "SCROLL",
      targetId: "system_scroll",
      x: 0.5,
      y: 0.5,
      dryRun: false,
      killSwitch: false,
    };
    expect(BridgeExecuteMessageSchema.safeParse(exec).success).toBe(true);
    expect(BridgeExecuteMessageSchema.safeParse({ ...exec, direction: "right" }).success).toBe(true);
    expect(BridgeExecuteMessageSchema.safeParse({ ...exec, direction: "sideways" }).success).toBe(false);
  });

  it("validates routine schedules and rejects incomplete interval/daily triggers", () => {
    const base = { id: "rt-1", name: "Morning", goal: "Open Settings and turn on Wi-Fi" };
    expect(RoutineSchema.safeParse({ ...base, trigger: "interval", intervalMinutes: 15 }).success).toBe(true);
    expect(RoutineSchema.safeParse({ ...base, trigger: "daily", dailyAt: "07:30" }).success).toBe(true);
    expect(RoutineSchema.safeParse({ ...base, trigger: "interval" }).success).toBe(false);
    expect(RoutineSchema.safeParse({ ...base, trigger: "daily" }).success).toBe(false);
    expect(RoutineSchema.safeParse({ ...base, trigger: "daily", dailyAt: "25:00" }).success).toBe(false);
    expect(RoutineSchema.safeParse({ ...base, trigger: "interval", intervalMinutes: 0 }).success).toBe(false);
    expect(RoutineSchema.safeParse({ ...base, trigger: "interval", intervalMinutes: 2000 }).success).toBe(false);
    expect(SaveRoutineMessageSchema.safeParse({ type: "SAVE_ROUTINE", routine: { ...base, trigger: "daily" } }).success).toBe(false);
  });

  it("validates chat sessions and messages", () => {
    const good = {
      id: "s-1",
      title: "Wi-Fi task",
      createdAt: "2026-12-18T00:00:00.000Z",
      agentId: "risk",
      lastSeq: 4,
      messages: [
        { id: "u-1", sender: "user", text: "Open Settings", ts: "2026-12-18T00:00:01.000Z" },
        { id: "ev-1", sender: "agent", role: "risk", text: "Vetoed", action: "VETO", targetId: "app_settings", ts: "2026-12-18T00:00:02.000Z" },
      ],
    };
    expect(ChatSessionSchema.safeParse(good).success).toBe(true);
    expect(ChatSessionSchema.safeParse({ ...good, messages: [{ id: "x", sender: "bot", text: "hi", ts: "t" }] }).success).toBe(false);
    expect(ChatSessionSchema.safeParse({ ...good, messages: [{ id: "x", sender: "agent", role: "pirate", text: "hi", ts: "t" }] }).success).toBe(false);
    expect(ChatSessionSchema.safeParse({ ...good, lastSeq: -1 }).success).toBe(false);
  });
});
