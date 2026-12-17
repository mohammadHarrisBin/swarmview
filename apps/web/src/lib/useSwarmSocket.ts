import { useCallback, useEffect, useRef, useState } from "react";
import {
  AgentEventSchema,
  type AgentEvent,
  type ControlCommand,
  type HealthResponse,
  type RegisterTargetsMessage,
  type TargetBox,
  type TargetSource,
} from "@swarmview/protocol";
import { fetchHealth, getWsUrl } from "./api";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline";

export interface ControlNotice {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

interface Anchor {
  seq: number;
  ts: number;
}

const MAX_EVENTS = 900;

function applyEventToHealth(prev: HealthResponse, event: AgentEvent): HealthResponse {
  const control = event.payload?.control;
  let next: HealthResponse = { ...prev, seq: event.seq, lockHolder: event.lockHolder };
  if (control === "KILL") next = { ...next, killSwitch: true, paused: true };
  else if (control === "RESET_KILL") next = { ...next, killSwitch: false };
  else if (control === "START") next = { ...next, paused: false };
  else if (control === "PAUSE") next = { ...next, paused: true };
  else if (control === "SET_DRY_RUN" && typeof event.payload.dryRun === "boolean") {
    next = { ...next, dryRun: event.payload.dryRun, DRY_RUN: event.payload.dryRun };
  } else if (control === "SET_GOAL" && typeof event.payload.goal === "string") {
    next = { ...next, goal: event.payload.goal, goalDone: false };
  } else if (control === "SET_SCENARIO" && (event.payload.scenario === "phone" || event.payload.scenario === "trading")) {
    next = { ...next, scenario: event.payload.scenario, goalDone: false };
  }
  if (event.action === "GOAL_DONE") next = { ...next, goalDone: true };
  return next;
}

export function useSwarmSocket() {
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [lastControl, setLastControl] = useState<ControlNotice | null>(null);
  const [freezeAnchor, setFreezeAnchor] = useState<Anchor | null>(null);
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const eventsRef = useRef<AgentEvent[]>([]);
  const freezeRef = useRef<Anchor | null>(null);
  const seqRef = useRef(0);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const hasConnectedRef = useRef(false);

  const setFreeze = useCallback((anchor: Anchor | null) => {
    freezeRef.current = anchor;
    setFreezeAnchor(anchor);
  }, []);

  const refreshHealth = useCallback(async (): Promise<HealthResponse | null> => {
    try {
      const next = await fetchHealth();
      if (unmountedRef.current) return null;
      setHealth(next);
      seqRef.current = Math.max(seqRef.current, next.seq);
      if (!next.killSwitch && freezeRef.current) setFreeze(null);
      return next;
    } catch {
      return null;
    }
  }, [setFreeze]);

  const sendRaw = useCallback((payload: unknown): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const sendCommand = useCallback(
    (command: ControlCommand): boolean => {
      const sent = sendRaw(command);
      if (!sent) return false;

      // Optimistic local state so KILL freezes the stage immediately. The
      // server's control event and the next /health poll are authoritative.
      if (command.type === "KILL") {
        setHealth((prev) => (prev ? { ...prev, killSwitch: true, paused: true } : prev));
        setFreeze(freezeRef.current ?? { seq: seqRef.current, ts: Date.now() });
      } else if (command.type === "RESET_KILL") {
        setHealth((prev) => (prev ? { ...prev, killSwitch: false } : prev));
        setFreeze(null);
      } else if (command.type === "START") {
        setHealth((prev) => (prev ? { ...prev, paused: false } : prev));
        setFreeze(null);
      } else if (command.type === "PAUSE") {
        setHealth((prev) => (prev ? { ...prev, paused: true } : prev));
      } else if (command.type === "SET_DRY_RUN") {
        setHealth((prev) => (prev ? { ...prev, dryRun: command.value, DRY_RUN: command.value } : prev));
      } else if (command.type === "SET_GOAL") {
        setHealth((prev) => (prev ? { ...prev, goal: command.value, goalDone: false } : prev));
      } else if (command.type === "SET_SCENARIO") {
        setHealth((prev) => (prev ? { ...prev, scenario: command.value, goalDone: false } : prev));
      }
      window.setTimeout(() => void refreshHealth(), 180);
      return true;
    },
    [refreshHealth, sendRaw, setFreeze],
  );

  const sendRegisterTargets = useCallback(
    (targets: TargetBox[], source?: TargetSource, screen?: string): boolean => {
      const message: RegisterTargetsMessage = {
        type: "REGISTER_TARGETS",
        targets,
        ...(source ? { source } : {}),
        ...(screen ? { screen } : {}),
      };
      return sendRaw(message);
    },
    [sendRaw],
  );

  const sendManualTrade = useCallback(
    (side: "BUY" | "SELL", sizeUsd: number): boolean => sendRaw({ type: "MANUAL_TRADE", side, sizeUsd }),
    [sendRaw],
  );

  useEffect(() => {
    unmountedRef.current = false;

    const connect = () => {
      if (unmountedRef.current) return;
      setConnection(hasConnectedRef.current ? "reconnecting" : "connecting");
      let ws: WebSocket;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (unmountedRef.current) {
          ws.close();
          return;
        }
        reconnectAttemptsRef.current = 0;
        hasConnectedRef.current = true;
        setConnection("connected");
        void refreshHealth();
      };

      ws.onmessage = (message) => {
        let json: unknown;
        try {
          json = JSON.parse(String(message.data));
        } catch (error) {
          console.error("[swarmview] non-JSON WS frame", error);
          return;
        }
        const parsed = AgentEventSchema.safeParse(json);
        if (!parsed.success) {
          const type = json && typeof json === "object" && "type" in json ? (json as { type?: unknown }).type : undefined;
          if (type === "ERROR") console.error("[swarmview] server rejected a message", json);
          return;
        }
        const event = parsed.data;
        seqRef.current = Math.max(seqRef.current, event.seq);

        eventsRef.current = [...eventsRef.current, event].slice(-MAX_EVENTS);
        setEvents(eventsRef.current);
        setLastEventAt(Date.now());
        setHealth((prev) => (prev ? applyEventToHealth(prev, event) : prev));

        const control = event.payload?.control;
        if (typeof control === "string") {
          setLastControl({ seq: event.seq, type: control, payload: event.payload });
          if (control === "KILL") {
            if (!freezeRef.current) setFreeze({ seq: event.seq - 1, ts: Date.now() });
          } else if (control === "RESET_KILL" || control === "START") {
            setFreeze(null);
          }
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!unmountedRef.current) scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose always follows; reconnection is handled there.
      };
    };

    const scheduleReconnect = () => {
      if (unmountedRef.current) return;
      setConnection(hasConnectedRef.current ? "reconnecting" : "offline");
      reconnectAttemptsRef.current += 1;
      const delay = Math.min(700 * reconnectAttemptsRef.current, 4000);
      reconnectTimerRef.current = window.setTimeout(connect, delay);
    };

    connect();
    void refreshHealth();
    const healthTimer = window.setInterval(() => void refreshHealth(), 3000);

    return () => {
      unmountedRef.current = true;
      window.clearInterval(healthTimer);
      if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  }, [refreshHealth, setFreeze]);

  // Display events: everything up to the freeze anchor (live KILL freeze).
  const freezeSeq = freezeAnchor?.seq ?? null;
  const displayEvents = freezeSeq === null ? events : events.filter((event) => event.seq <= freezeSeq);

  return {
    connection,
    health,
    events,
    displayEvents,
    lastEventAt,
    lastControl,
    freezeSeq,
    sendCommand,
    sendRaw,
    sendRegisterTargets,
    sendManualTrade,
    refreshHealth,
  };
}

export type SwarmSocket = ReturnType<typeof useSwarmSocket>;
