import { describe, expect, it } from "vitest";
import {
  AgentEventSchema,
  AnalystDecisionSchema,
  ControlCommandSchema,
  ROLE_COLORS,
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
      scanner: "#00E5FF",
      analyst: "#FFD600",
      risk: "#FF3B5C",
      executor: "#00E676",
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
  });
});
