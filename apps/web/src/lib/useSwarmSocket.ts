import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AgentEventSchema,
  BridgeStatusMessageSchema,
  type AgentEvent,
  type BridgeStatusMessage,
  type ControlCommand,
  type HealthResponse,
  type RegisterTargetsMessage,
  type TargetBox,
  type TargetSource,
} from "@swarmview/protocol";
import { fetchHealth, getServerBaseUrl, getWsUrl } from "./api";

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

/** localStorage key that remembers the newest server start time seen for this address. */
function serverStartKey(): string {
  return `swarmview.server.startedAt.${getServerBaseUrl()}`;
}

function readRememberedStart(): string | null {
  try {
    return window.localStorage.getItem(serverStartKey());
  } catch {
    return null;
  }
}

function rememberStart(startedAt: string): void {
  try {
    window.localStorage.setItem(serverStartKey(), startedAt);
  } catch {
    // Storage can be blocked; the warning still works from /health alone.
  }
}

/**
 * Detects a stale or old server process on the configured address:
 * - no startedAt/pid in /health or HELLO means an old build;
 * - a start time older than the newest one remembered for this address means
 *   an older process is still answering (for example a stuck port 8787).
 */
function checkServerFreshness(
  startedAt: string | undefined,
  pid: number | undefined,
  capabilities?: HealthResponse["capabilities"],
  requireCapabilities = false,
): string | null {
  const baseUrl = getServerBaseUrl();
  if (!startedAt || !pid) {
    return `An old server build is answering on ${baseUrl} (missing start time/PID). Stop the old process on port 8787 and start the current SwarmView server.`;
  }
  if (requireCapabilities && (!capabilities || !capabilities.jobs || !capabilities.deviceDryRun)) {
    return `A stale server build is answering on ${baseUrl} (missing /jobs or deviceDryRun capabilities). Stop the old process on port 8787 and restart the server.`;
  }
  const remembered = readRememberedStart();
  if (remembered && remembered > startedAt) {
    return `An older server process is answering on this address (started ${startedAt}). A newer server was already seen here (started ${remembered}). Stop the old process and start the server again.`;
  }
  if (!remembered || startedAt > remembered) rememberStart(startedAt);
  return null;
}

function applyEventToHealth(prev: HealthResponse, event: AgentEvent): HealthResponse {
  const control = event.payload?.control;
  let next: HealthResponse = { ...prev, seq: event.seq, lockHolder: event.lockHolder };
  if (control === "KILL") next = { ...next, killSwitch: true, paused: true };
  else if (control === "RESET_KILL") next = { ...next, killSwitch: false };
  else if (control === "START") next = { ...next, paused: false };
  else if (control === "PAUSE" || control === "STOP" || control === "STEP") next = { ...next, paused: true };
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
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusMessage | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [lastControl, setLastControl] = useState<ControlNotice | null>(null);
  const [freezeAnchor, setFreezeAnchor] = useState<Anchor | null>(null);
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
  const [serverWarning, setServerWarning] = useState<string | null>(null);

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
      setServerWarning(checkServerFreshness(next.startedAt, next.pid, next.capabilities, true));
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
      } else if (command.type === "PAUSE" || command.type === "STOP" || command.type === "STEP") {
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
        // The server greets with HELLO: check it is the same fresh process as /health.
        if (json && typeof json === "object" && (json as { type?: unknown }).type === "HELLO") {
          const hello = json as { startedAt?: unknown; pid?: unknown };
          const startedAt = typeof hello.startedAt === "string" ? hello.startedAt : undefined;
          const pid = typeof hello.pid === "number" ? hello.pid : undefined;
          const warning = checkServerFreshness(startedAt, pid);
          if (warning) setServerWarning(warning);
          return;
        }
        // Run reset from 0: wipe live event rail and reset seq counter.
        if (json && typeof json === "object" && (json as { type?: unknown }).type === "RUN_RESET") {
          const r = json as { runId?: unknown };
          eventsRef.current = [];
          seqRef.current = 0;
          setEvents([]);
          setFreeze(null);
          setLastControl(null);
          setHealth((prev) =>
            prev
              ? {
                  ...prev,
                  runId: typeof r.runId === "string" ? r.runId : prev.runId,
                  seq: 0,
                  paused: true,
                  goalDone: false,
                  lockHolder: null,
                  ...(prev.steps ? { steps: { ...prev.steps, current: 0 } } : {}),
                }
              : prev,
          );
          return;
        }
        // Live phone connection state pushed over the WebSocket (no REST needed).
        if (json && typeof json === "object" && (json as { type?: unknown }).type === "BRIDGE_STATUS") {
          const parsedBridge = BridgeStatusMessageSchema.safeParse(json);
          if (parsedBridge.success) setBridgeStatus(parsedBridge.data);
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

  // The WebSocket BRIDGE_STATUS frame is fresher than the 3-second /health poll,
  // and still works when the HTTP poll fails.
  const displayHealth = useMemo<HealthResponse | null>(() => {
    if (health) {
      if (!bridgeStatus) return health;
      return {
        ...health,
        androidBridgeConnected: bridgeStatus.androidBridgeConnected,
        deviceDryRun: bridgeStatus.androidBridgeConnected
          ? (bridgeStatus.deviceDryRun ?? bridgeStatus.androidDevice?.deviceDryRun ?? health.deviceDryRun ?? null)
          : null,
        androidDevice: bridgeStatus.androidBridgeConnected ? (bridgeStatus.androidDevice ?? health.androidDevice ?? null) : null,
        targets: bridgeStatus.targets ?? health.targets,
      };
    }
    if (bridgeStatus?.androidBridgeConnected) {
      return {
        ok: true,
        service: "swarmview-server",
        version: "0.1.0",
        DRY_RUN: true,
        dryRun: true,
        killSwitch: false,
        paused: false,
        lockHolder: null,
        scenario: "phone",
        goal: "",
        goalDone: false,
        runId: "",
        seq: seqRef.current,
        clients: 0,
        androidBridgeConnected: true,
        androidDevice: bridgeStatus.androidDevice ?? null,
        targets: bridgeStatus.targets ?? { web: 0, android: 0 },
        llm: { configured: false, driver: "heuristic", model: null },
        feed: { symbol: "BTCUSDT", simulated: true },
      };
    }
    return null;
  }, [health, bridgeStatus]);

  // Display events: everything up to the freeze anchor (live KILL freeze).
  const freezeSeq = freezeAnchor?.seq ?? null;
  const displayEvents = freezeSeq === null ? events : events.filter((event) => event.seq <= freezeSeq);

  return {
    connection,
    health: displayHealth,
    events,
    displayEvents,
    lastEventAt,
    serverWarning,
    lastControl,
    freezeSeq,
    sendCommand,
    sendRaw,
    sendRegisterTargets,
    refreshHealth,
  };
}

export type SwarmSocket = ReturnType<typeof useSwarmSocket>;
