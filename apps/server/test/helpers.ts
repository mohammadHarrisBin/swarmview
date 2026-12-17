import {
  AgentEventSchema,
  ROLE_AGENT_IDS,
  ROLE_COLORS,
  type AgentEvent,
  type AgentEventInput,
  type TargetBox,
} from "@swarmview/protocol";
import { makeLogger, type LogEntry, type ScopedLogger } from "../src/log";

export const silentLogger: ScopedLogger = makeLogger("test", () => {});

export function captureLogger(): { log: ScopedLogger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    log: makeLogger("test", (entry) => {
      entries.push(entry);
    }),
  };
}

export function makeEmitter(initial: { runId?: string; lockHolder?: () => AgentEvent["lockHolder"] } = {}) {
  const events: AgentEvent[] = [];
  let seq = 0;
  const listeners: Array<(event: AgentEvent) => void> = [];
  const emit = (input: AgentEventInput): AgentEvent => {
    seq += 1;
    const role = input.role;
    const event = AgentEventSchema.parse({
      id: `evt-${seq}`,
      runId: initial.runId ?? "run-test",
      ts: new Date(2026, 0, 1).toISOString(),
      seq,
      agentId: input.agentId ?? ROLE_AGENT_IDS[role],
      role,
      color: ROLE_COLORS[role],
      status: input.status,
      action: input.action,
      x: input.x,
      y: input.y,
      payload: input.payload ?? {},
      lockHolder: initial.lockHolder ? initial.lockHolder() : null,
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.box !== undefined ? { box: input.box } : {}),
      ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
    });
    events.push(event);
    for (const listener of listeners) listener(event);
    return event;
  };
  return {
    emit,
    events,
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.push(listener);
    },
  };
}

export function target(
  targetId: string,
  overrides: Partial<TargetBox> = {},
): TargetBox {
  return {
    targetId,
    x: 0.1,
    y: 0.1,
    w: 0.8,
    h: 0.08,
    ...overrides,
  };
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out: ${label}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
