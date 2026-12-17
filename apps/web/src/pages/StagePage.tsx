import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_ROLES,
  ROLE_COLORS,
  ROLE_LABELS,
  summarizeEvent,
  type AgentEvent,
  type AgentRole,
  type RunSummary,
  type TargetBox,
} from "@swarmview/protocol";
import { AgentOverlay } from "../components/AgentOverlay";
import { AndroidBridgePanel } from "../components/AndroidBridgePanel";
import { EventRail } from "../components/EventRail";
import { IconGear, IconShield, IconWifi, IconWarning } from "../components/Icons";
import { PhoneWorkspace } from "../components/PhoneWorkspace";
import { TopBar } from "../components/TopBar";
import { TradingWorkspace, type RiskBadgeState, type TradingFlash } from "../components/TradingWorkspace";
import { fetchRun, fetchRuns } from "../lib/api";
import {
  INITIAL_PHONE_STATE,
  applyPhoneTarget,
  deriveMarket,
  describePhoneTap,
  extractTradingFills,
  isPhoneExecute,
  snapshotAt,
  type PhoneState,
  type ReplaySnapshot,
} from "../lib/sim";
import { useRegisterTargets } from "../lib/useRegisterTargets";
import { useSwarmSocket } from "../lib/useSwarmSocket";

const DEFAULT_GOAL = "Open Settings and turn on Wi-Fi";
const GOAL_EXAMPLES = [
  "Open Settings and turn on Wi-Fi",
  "Turn on Bluetooth",
  "Turn on dark theme",
  "Factory reset the phone",
  "Open Settings",
];
const ORDER_SIZE_USD = 25;
const REPLAY_SPEEDS = [1, 2, 4] as const;
const REPLAY_BASE_MS = 760;

type ViewMode = "workspace" | "android";
type Scenario = "phone" | "trading";

interface PhoneFlash {
  targetId: string;
  nonce: number;
  tone: "auto" | "human" | "blocked";
}

interface ReplayState {
  summary: RunSummary;
  events: AgentEvent[];
  /** Index into `events` of the last event visible on the stage. */
  index: number;
  playing: boolean;
  speed: number;
}

function deriveRiskBadge(events: AgentEvent[]): RiskBadgeState {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event) continue;
    if (event.role === "risk" && event.payload?.scenario === "trading" && typeof event.payload.approved === "boolean") {
      return {
        approved: event.payload.approved,
        reasons: Array.isArray(event.payload.reasons) ? event.payload.reasons.map(String) : [],
        seq: event.seq,
        signalId: typeof event.payload.signalId === "string" ? event.payload.signalId : null,
      };
    }
  }
  return { approved: null, reasons: [], seq: null, signalId: null };
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function AndroidBackdrop({
  connected,
  deviceLabel,
  targetCount,
}: {
  connected: boolean;
  deviceLabel: string | null;
  targetCount: number;
}) {
  return (
    <div className="sv-android-backdrop" data-android-backdrop="true">
      <div className="sv-android-orb" aria-hidden="true">
        <svg width="66" height="66" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 10a7 7 0 0 1 14 0" />
          <path d="m7.2 6.2-1-1.6M16.8 6.2l1-1.6" />
          <circle cx="9" cy="7.2" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="15" cy="7.2" r="0.7" fill="currentColor" stroke="none" />
          <rect x="5" y="10" width="14" height="9" rx="2.2" />
          <path d="M3.5 12.5v4M20.5 12.5v4M8.5 19v2M15.5 19v2" />
        </svg>
      </div>
      <div className="sv-android-copy">
        <div className="sv-android-kicker">ANDROID FOREGROUND OVERLAY</div>
        <h2>{connected ? "Bridge online" : "Waiting for Android bridge"}</h2>
        <p>
          {connected
            ? `${deviceLabel ?? "Android device"} · ${targetCount} screen nodes registered. Cursors and boxes below are drawn from live events only.`
            : "Connect the overlay app to this server. The stage stays event-driven — nothing moves without validated WebSocket events."}
        </p>
        <div className={`sv-android-chip ${connected ? "sv-android-chip--online" : ""}`}>
          <span />
          {connected ? "TYPE_ACCESSIBILITY_OVERLAY · FLAG_NOT_TOUCHABLE" : "NO DEVICE"}
        </div>
      </div>
    </div>
  );
}

export default function StagePage() {
  const socket = useSwarmSocket();
  const { connection, health, events, displayEvents, lastControl, sendCommand, sendRegisterTargets, sendManualTrade } = socket;

  const [viewMode, setViewMode] = useState<ViewMode>("workspace");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [cleanMode, setCleanMode] = useState(false);
  const [goalInput, setGoalInput] = useState(DEFAULT_GOAL);
  const [controlNote, setControlNote] = useState<string | null>(null);

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [replayLoadingId, setReplayLoadingId] = useState<string | null>(null);
  const [replay, setReplay] = useState<ReplayState | null>(null);

  const [phone, setPhone] = useState<PhoneState>(INITIAL_PHONE_STATE);
  const phoneRef = useRef<PhoneState>(INITIAL_PHONE_STATE);
  const [phoneFlash, setPhoneFlash] = useState<PhoneFlash | null>(null);
  const [phoneNotice, setPhoneNotice] = useState<string | null>(null);
  const [tradeFlash, setTradeFlash] = useState<TradingFlash | null>(null);
  const [webTargets, setWebTargets] = useState<TargetBox[]>([]);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const wasRegisteringRef = useRef(false);

  const scenario: Scenario = health?.scenario ?? "phone";
  const killSwitch = health?.killSwitch ?? false;
  const paused = health?.paused ?? false;
  const wsConnected = connection === "connected";
  const replayActive = replay !== null;

  const serverGoalRef = useRef<string | null>(null);
  useEffect(() => {
    if (health?.goal && health.goal !== serverGoalRef.current) {
      serverGoalRef.current = health.goal;
      setGoalInput(health.goal);
    }
  }, [health?.goal]);

  useEffect(() => {
    if (!controlNote) return;
    const timer = window.setTimeout(() => setControlNote(null), 3200);
    return () => window.clearTimeout(timer);
  }, [controlNote]);

  /* ----------------------------- Live event fold ---------------------------- */

  useEffect(() => {
    const fresh = events.filter((event) => !seenEventIdsRef.current.has(event.id));
    if (fresh.length === 0) return;
    for (const event of fresh) seenEventIdsRef.current.add(event.id);

    let nextPhone = phoneRef.current;
    let phoneChanged = false;
    let nextPhoneFlash: PhoneFlash | null = null;
    let nextTradeFlash: TradingFlash | null = null;
    let nextNotice: string | null = null;

    for (const event of fresh) {
      const control = event.payload?.control;
      if (control === "SET_GOAL" || (control === "SET_SCENARIO" && event.payload.scenario === "phone")) {
        nextPhone = INITIAL_PHONE_STATE;
        phoneChanged = true;
      }
      if (isPhoneExecute(event) && event.targetId) {
        const before = nextPhone;
        nextPhone = applyPhoneTarget(nextPhone, event.targetId);
        phoneChanged = true;
        nextPhoneFlash = {
          targetId: event.targetId,
          nonce: Date.now() + event.seq,
          tone: event.targetId === "btn_factory_reset" ? "blocked" : "auto",
        };
        const description = describePhoneTap(before, event.targetId);
        nextNotice = description ? `Executor · ${description}` : `Executor · ${event.targetId}`;
      }
      if (event.role === "risk" && event.payload?.scenario === "trading" && typeof event.payload.approved === "boolean") {
        if (event.payload.approved === false && event.targetId) {
          nextTradeFlash = { targetId: event.targetId, tone: "vetoed", nonce: Date.now() + event.seq };
        }
      }
      if (event.role === "executor" && event.action === "EXECUTE" && event.payload?.scenario === "trading" && event.targetId) {
        nextTradeFlash = { targetId: event.targetId, tone: "filled", nonce: Date.now() + event.seq };
      }
    }

    if (phoneChanged) {
      phoneRef.current = nextPhone;
      setPhone(nextPhone);
    }
    if (nextPhoneFlash) setPhoneFlash(nextPhoneFlash);
    if (nextTradeFlash) setTradeFlash(nextTradeFlash);
    if (nextNotice) setPhoneNotice(nextNotice);
  }, [events]);

  useEffect(() => {
    if (!phoneFlash) return;
    const timer = window.setTimeout(() => setPhoneFlash(null), 980);
    return () => window.clearTimeout(timer);
  }, [phoneFlash]);

  useEffect(() => {
    if (!tradeFlash) return;
    const timer = window.setTimeout(() => setTradeFlash(null), 980);
    return () => window.clearTimeout(timer);
  }, [tradeFlash]);

  useEffect(() => {
    if (!phoneNotice) return;
    const timer = window.setTimeout(() => setPhoneNotice(null), 2000);
    return () => window.clearTimeout(timer);
  }, [phoneNotice]);

  /* ------------------------------- Replay mode ------------------------------ */

  const refreshRuns = useCallback(async () => {
    setRunsLoading(true);
    setRunsError(null);
    try {
      setRuns(await fetchRuns());
    } catch (error) {
      setRunsError(error instanceof Error ? `Could not load recorded runs: ${error.message}` : "Could not load recorded runs");
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshRuns();
  }, [refreshRuns]);

  // Keep the picker fresh while recording live, without polling during replay.
  useEffect(() => {
    if (replayActive) return;
    const timer = window.setTimeout(() => void refreshRuns(), 1400);
    return () => window.clearTimeout(timer);
  }, [events.length, replayActive, refreshRuns]);

  const startReplay = useCallback(async (runId: string) => {
    setReplayLoadingId(runId);
    setRunsError(null);
    try {
      const { summary, events: recorded } = await fetchRun(runId);
      if (recorded.length === 0) {
        setRunsError("That run has no recorded events yet.");
        return;
      }
      setReplay({ summary, events: recorded, index: 0, playing: recorded.length > 1, speed: 1 });
    } catch (error) {
      setRunsError(error instanceof Error ? `Could not open run: ${error.message}` : "Could not open run");
    } finally {
      setReplayLoadingId(null);
    }
  }, []);

  const exitReplay = useCallback(() => setReplay(null), []);

  const replayStep = useCallback((delta: number) => {
    setReplay((prev) => {
      if (!prev) return prev;
      const index = Math.max(0, Math.min(prev.events.length - 1, prev.index + delta));
      return { ...prev, index, playing: false };
    });
  }, []);

  const replaySeek = useCallback((index: number) => {
    setReplay((prev) => {
      if (!prev) return prev;
      const clamped = Math.max(0, Math.min(prev.events.length - 1, index));
      return { ...prev, index: clamped, playing: false };
    });
  }, []);

  const replayTogglePlay = useCallback(() => {
    setReplay((prev) => {
      if (!prev) return prev;
      if (prev.playing) return { ...prev, playing: false };
      const atEnd = prev.index >= prev.events.length - 1;
      return { ...prev, playing: true, index: atEnd ? 0 : prev.index };
    });
  }, []);

  const replayCycleSpeed = useCallback(() => {
    setReplay((prev) => {
      if (!prev) return prev;
      const next = REPLAY_SPEEDS[(Math.max(0, REPLAY_SPEEDS.indexOf(prev.speed as (typeof REPLAY_SPEEDS)[number])) + 1) % REPLAY_SPEEDS.length] ?? 1;
      return { ...prev, speed: next };
    });
  }, []);

  const replaySelectSeq = useCallback((seq: number) => {
    setReplay((prev) => {
      if (!prev) return prev;
      const index = prev.events.findIndex((event) => event.seq === seq);
      return index < 0 ? prev : { ...prev, index, playing: false };
    });
  }, []);

  // Replay advances strictly one recorded event per tick — never on wall-clock
  // interpolation and never with invented frames.
  useEffect(() => {
    if (!replay || !replay.playing) return;
    const delay = Math.max(140, Math.round(REPLAY_BASE_MS / replay.speed));
    const timer = window.setTimeout(() => {
      setReplay((prev) => {
        if (!prev || !prev.playing) return prev;
        if (prev.index >= prev.events.length - 1) return { ...prev, playing: false };
        const nextIndex = prev.index + 1;
        return { ...prev, index: nextIndex, playing: nextIndex < prev.events.length - 1 };
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [replay]);

  useEffect(() => {
    if (!replayActive) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        if (event.key !== "Escape") return;
      }
      if (event.key === " ") {
        event.preventDefault();
        replayTogglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        replayStep(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        replayStep(1);
      } else if (event.key === "Escape") {
        exitReplay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [replayActive, exitReplay, replayStep, replayTogglePlay]);

  /* --------------------------- Target registration -------------------------- */

  const registrationEnabled = wsConnected && viewMode === "workspace" && !replayActive;
  // A new goal resets the simulated phone to the launcher; bumping the layout
  // key forces a fresh REGISTER_TARGETS even if the screen was already the launcher.
  const resetEpoch =
    lastControl && (lastControl.type === "SET_GOAL" || (lastControl.type === "SET_SCENARIO" && lastControl.payload.scenario === "phone"))
      ? lastControl.seq
      : 0;
  const phoneLayoutKey = `${phone.screen}|${phone.wifi ? 1 : 0}|${phone.bluetooth ? 1 : 0}|${phone.dark ? 1 : 0}|r${resetEpoch}`;

  const handleTargets = useCallback((targets: TargetBox[]) => setWebTargets(targets), []);

  useRegisterTargets({
    frameRef,
    enabled: registrationEnabled,
    connected: wsConnected,
    screenKey: scenario === "trading" ? "trading" : phone.screen,
    layoutKey: scenario === "trading" ? "trading" : phoneLayoutKey,
    source: "web",
    sendRegisterTargets,
    onTargets: handleTargets,
  });

  useEffect(() => {
    if (registrationEnabled) {
      wasRegisteringRef.current = true;
      return;
    }
    if (wasRegisteringRef.current) {
      wasRegisteringRef.current = false;
      setWebTargets([]);
      if (wsConnected) sendRegisterTargets([], "web", "inactive");
    }
  }, [registrationEnabled, wsConnected, sendRegisterTargets]);

  useEffect(() => {
    if (!cleanMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCleanMode(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cleanMode]);

  /* ------------------------------- Derivations ------------------------------ */

  const replaySlice = useMemo(() => (replay ? replay.events.slice(0, replay.index + 1) : []), [replay]);
  const replaySnapshot = useMemo<ReplaySnapshot | null>(() => (replay ? snapshotAt(replay.events, replay.index) : null), [replay]);

  // Everything the stage renders comes from either the live socket or the
  // recorded slice up to the selected seq. Replay never touches live state.
  const displayedEvents = replay ? replaySlice : displayEvents;

  const lastByRole = useMemo(() => {
    const map: Partial<Record<AgentRole, AgentEvent>> = {};
    for (const event of displayedEvents) map[event.role] = event;
    return map;
  }, [displayedEvents]);

  const liveMarket = useMemo(() => deriveMarket(events), [events]);
  const liveFills = useMemo(() => extractTradingFills(events), [events]);
  const liveRisk = useMemo<RiskBadgeState>(() => deriveRiskBadge(events), [events]);
  const replayRisk = useMemo<RiskBadgeState>(() => deriveRiskBadge(replaySlice), [replaySlice]);

  const effectiveScenario: Scenario = replay ? (replay.summary.scenario === "trading" ? "trading" : "phone") : scenario;
  const effectivePhone = replaySnapshot ? replaySnapshot.phoneState : phone;
  const effectiveMarket = replaySnapshot ? replaySnapshot.market : liveMarket;
  const effectiveFills = replaySnapshot ? replaySnapshot.fills : liveFills;
  const effectiveRisk = replay ? replayRisk : liveRisk;

  /* -------------------------------- Handlers -------------------------------- */

  const showNote = useCallback((note: string) => setControlNote(note), []);

  const handlePhoneInteract = useCallback((targetId: string) => {
    const before = phoneRef.current;
    const next = applyPhoneTarget(before, targetId);
    const blocked = targetId === "btn_factory_reset";
    if (next !== before) {
      phoneRef.current = next;
      setPhone(next);
    }
    setPhoneFlash({ targetId, nonce: Date.now(), tone: blocked ? "blocked" : "human" });
    const description = describePhoneTap(before, targetId);
    setPhoneNotice(description ? `You · ${description}` : null);
  }, []);

  const handleHumanTrade = useCallback(
    (side: "BUY" | "SELL") => {
      if (!wsConnected) return;
      const targetId = side === "BUY" ? "btn_buy" : "btn_sell";
      setTradeFlash({ targetId, tone: "pending", nonce: Date.now() });
      const sent = sendManualTrade(side, ORDER_SIZE_USD);
      if (!sent) {
        setTradeFlash({ targetId, tone: "vetoed", nonce: Date.now() });
        showNote("Not connected — manual order was not sent.");
      }
    },
    [sendManualTrade, showNote, wsConnected],
  );

  const runGoal = useCallback(
    (goalArg?: string) => {
      const goal = (goalArg ?? goalInput).trim();
      if (!goal) return;
      if (goalArg) setGoalInput(goalArg);
      if (!wsConnected) {
        showNote("WebSocket is not connected. Start the server on port 8787 first.");
        return;
      }
      if (health?.killSwitch) {
        showNote("Kill switch is engaged. Press RESET KILL, then Start.");
        return;
      }
      if (replayActive) setReplay(null);
      if (scenario !== "phone") {
        sendCommand({ type: "SET_SCENARIO", value: "phone" });
      }
      phoneRef.current = INITIAL_PHONE_STATE;
      setPhone(INITIAL_PHONE_STATE);
      setPhoneFlash(null);
      setPhoneNotice(null);
      setTradeFlash(null);
      sendCommand({ type: "SET_GOAL", value: goal });
      sendCommand({ type: "START" });
      setControlNote(null);
    },
    [goalInput, health?.killSwitch, replayActive, scenario, sendCommand, showNote, wsConnected],
  );

  const switchScenario = useCallback(
    (next: Scenario) => {
      if (replayActive) setReplay(null);
      if (next === scenario) return;
      if (wsConnected) sendRegisterTargets([], "web", "switching");
      setWebTargets([]);
      phoneRef.current = INITIAL_PHONE_STATE;
      setPhone(INITIAL_PHONE_STATE);
      setPhoneFlash(null);
      setPhoneNotice(null);
      setTradeFlash(null);
      setControlNote(null);
      sendCommand({ type: "SET_SCENARIO", value: next });
    },
    [replayActive, scenario, sendCommand, sendRegisterTargets, wsConnected],
  );

  const switchViewMode = useCallback(
    (next: ViewMode) => {
      if (next === viewMode) return;
      if (next === "android" && wsConnected) {
        sendRegisterTargets([], "web", "inactive");
        setWebTargets([]);
      }
      setViewMode(next);
    },
    [sendRegisterTargets, viewMode, wsConnected],
  );

  const handleKill = useCallback(() => {
    setPhoneNotice(null);
    const sent = sendCommand({ type: "KILL" });
    if (!sent) showNote("KILL not sent — WebSocket is offline.");
  }, [sendCommand, showNote]);

  const handleResetKill = useCallback(() => {
    sendCommand({ type: "RESET_KILL" });
  }, [sendCommand]);

  const handleStart = useCallback(() => {
    if (health?.killSwitch) {
      showNote("Kill switch is engaged. Reset it first.");
      return;
    }
    if (!sendCommand({ type: "START" })) showNote("WebSocket is offline.");
  }, [health?.killSwitch, sendCommand, showNote]);

  const handlePause = useCallback(() => {
    if (!sendCommand({ type: "PAUSE" })) showNote("WebSocket is offline.");
  }, [sendCommand, showNote]);

  /* --------------------------------- Render --------------------------------- */

  const stageWorkspace = useMemo(() => {
    if (effectiveScenario === "trading") {
      return (
        <TradingWorkspace
          market={effectiveMarket}
          fills={effectiveFills}
          risk={effectiveRisk}
          orderSizeUsd={ORDER_SIZE_USD}
          onHumanTrade={handleHumanTrade}
          interactive={wsConnected && !replayActive}
          flash={replayActive ? null : tradeFlash}
        />
      );
    }
    if (!replayActive && viewMode === "android") {
      return (
        <AndroidBackdrop
          connected={health?.androidBridgeConnected ?? false}
          deviceLabel={health?.androidDevice ? `${health.androidDevice.model} · Android ${health.androidDevice.androidVersion}` : null}
          targetCount={health?.targets.android ?? 0}
        />
      );
    }
    return (
      <PhoneWorkspace
        state={effectivePhone}
        onInteract={handlePhoneInteract}
        interactive={!replayActive && viewMode === "workspace"}
        flash={replayActive ? null : phoneFlash}
      />
    );
  }, [
    effectiveFills,
    effectiveMarket,
    effectivePhone,
    effectiveRisk,
    effectiveScenario,
    health,
    handleHumanTrade,
    handlePhoneInteract,
    phoneFlash,
    replayActive,
    tradeFlash,
    viewMode,
    wsConnected,
  ]);

  const badgeLabel = replayActive
    ? `REPLAY · ${replay.summary.runId}`
    : killSwitch
      ? "KILLED · FROZEN"
      : `LIVE WS · ${health?.dryRun === false ? "LIVE GESTURES" : "DRY_RUN"}`;
  const lastDisplayed = displayedEvents.length > 0 ? displayedEvents[displayedEvents.length - 1] : null;
  const badgeCount = lastDisplayed ? `SEQ #${lastDisplayed.seq}` : "SEQ #0";

  const stage = (
    <div className={`sv-stage-fit ${cleanMode ? "sv-stage-fit--clean" : ""}`}>
      <div className={`sv-stage-frame ${cleanMode ? "sv-stage-frame--clean" : ""}`} ref={frameRef} data-stage-frame="true">
        <div className="sv-stage-grid" aria-hidden="true" />
        <div className="sv-stage-workspace">{stageWorkspace}</div>
        <AgentOverlay
          events={displayedEvents}
          targets={replayActive ? [] : webTargets}
          mode={replayActive ? "replay" : "live"}
          frozen={!replayActive && killSwitch}
          active={replayActive || viewMode === "workspace"}
          showRegistryTargets={!cleanMode && !replayActive}
          emptyMessage={
            replayActive
              ? "No recorded events in this replay."
              : wsConnected
                ? "Waiting for the first validated AgentEvent…"
                : "WebSocket offline — cursors frozen, no fallback animation"
          }
        />
        {!replayActive && phoneNotice && scenario === "phone" && viewMode === "workspace" ? (
          <div className="sv-stage-toast">{phoneNotice}</div>
        ) : null}
        {cleanMode ? (
          <div className="sv-clean-badge" data-clean-badge="true">
            <span className={`sv-clean-dot ${replayActive ? "sv-clean-dot--live" : killSwitch ? "sv-clean-dot--killed" : wsConnected ? "sv-clean-dot--live" : "sv-clean-dot--off"}`} />
            <span>{badgeLabel}</span>
            <span className="sv-clean-sep">·</span>
            <span>{badgeCount}</span>
          </div>
        ) : null}
      </div>
    </div>
  );

  if (cleanMode) {
    return (
      <div className="sv-clean-root">
        {stage}
        <button type="button" className="sv-clean-exit" onClick={() => setCleanMode(false)} title="Exit clean mode (Esc)">
          Exit clean mode · Esc
        </button>
      </div>
    );
  }

  return (
    <div className={`sv-stage-page ${railCollapsed ? "sv-stage-page--rail-collapsed" : ""}`}>
      <TopBar connection={connection} health={health} lockHolder={health?.lockHolder ?? null} onKill={handleKill} onResetKill={handleResetKill} replayActive={replayActive} />

      <main className="sv-main">
        <aside className="sv-left">
          {replayActive && replay ? (
            <section className="sv-panel-block sv-replay-banner">
              <div className="sv-panel-kicker">REPLAYING RECORDED RUN</div>
              <div className="sv-replay-runid">{replay.summary.runId}</div>
              <p className="sv-panel-help">
                {replay.summary.scenario === "phone" ? "Phone goal" : "Paper trading"} · {replay.summary.goal}
              </p>
              <button type="button" className="sv-ghost-btn sv-exit-replay-btn" onClick={exitReplay}>
                ■ Exit replay · back to live
              </button>
            </section>
          ) : null}
          <section className="sv-panel-block">
            <div className="sv-panel-kicker">STAGE MODE</div>
            <div className="sv-mode-tabs" role="tablist" aria-label="Stage mode">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "workspace"}
                className={viewMode === "workspace" ? "is-active" : ""}
                onClick={() => switchViewMode("workspace")}
              >
                Phone Workspace
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "android"}
                className={viewMode === "android" ? "is-active" : ""}
                onClick={() => switchViewMode("android")}
              >
                Android Bridge Status
              </button>
            </div>
          </section>

          {viewMode === "workspace" ? (
            <>
              <section className="sv-panel-block">
                <div className="sv-panel-kicker">SCENARIO</div>
                <div className="sv-scenario-tabs" role="tablist" aria-label="Scenario">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scenario === "phone"}
                    className={scenario === "phone" ? "is-active" : ""}
                    disabled={replayActive}
                    onClick={() => switchScenario("phone")}
                  >
                    <IconWifi width={14} height={14} /> Phone Control
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scenario === "trading"}
                    className={scenario === "trading" ? "is-active" : ""}
                    disabled={replayActive}
                    onClick={() => switchScenario("trading")}
                  >
                    <IconShield width={14} height={14} /> Paper Trading
                  </button>
                </div>
                <p className="sv-panel-help">
                  {scenario === "phone"
                    ? "A simulated phone with real Set-of-Mark targets. Agents read the current screen, propose a tap, risk-check it, then execute in DRY_RUN."
                    : "Optional paper-only scenario. Real scanner ticks feed the analyst; fills go to the in-memory paper ledger. No exchange keys, ever."}
                </p>
              </section>

              {scenario === "phone" ? (
                <section className="sv-panel-block">
                  <div className="sv-panel-kicker">GOAL</div>
                  <div className="sv-goal-row">
                    <IconGear width={15} height={15} />
                    <input
                      className="sv-goal-input"
                      type="text"
                      value={goalInput}
                      onChange={(event) => setGoalInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") runGoal();
                      }}
                      placeholder="e.g. Open Settings and turn on Wi-Fi"
                      aria-label="Automation goal"
                      maxLength={280}
                      disabled={replayActive}
                    />
                  </div>
                  <div className="sv-example-chips">
                    {GOAL_EXAMPLES.map((example) => (
                      <button
                        key={example}
                        type="button"
                        className={`sv-chip ${goalInput === example ? "is-active" : ""}`}
                        disabled={!wsConnected || killSwitch || replayActive}
                        onClick={() => runGoal(example)}
                        title={killSwitch ? "Reset the kill switch first" : `Run: ${example}`}
                      >
                        {example}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="sv-primary-btn"
                    disabled={!wsConnected || killSwitch || replayActive || goalInput.trim().length === 0}
                    onClick={() => runGoal()}
                  >
                    <span className="sv-primary-btn-dot" />
                    Run goal
                  </button>
                  {health?.goalDone && !killSwitch ? (
                    <div className="sv-goal-done">
                      <IconShield width={14} height={14} />
                      Goal complete: {health.goal}
                    </div>
                  ) : null}
                </section>
              ) : (
                <section className="sv-panel-block">
                  <div className="sv-panel-kicker">PAPER TRADING</div>
                  <p className="sv-panel-help">
                    Scanner streams BTCUSDT ticks, flags short-window moves, and hands signals to the analyst. Risk enforces order caps, cooldown and the kill switch before the executor writes a paper fill.
                  </p>
                  <div className="sv-info-row">
                    <span>Order size</span>
                    <strong>${ORDER_SIZE_USD.toFixed(2)}</strong>
                  </div>
                  <div className="sv-info-row">
                    <span>Open fills</span>
                    <strong>{liveFills.length}</strong>
                  </div>
                  <div className="sv-info-row">
                    <span>Feed</span>
                    <strong>{liveMarket ? (liveMarket.simulated ? "simulated fallback" : liveMarket.feed) : "waiting"}</strong>
                  </div>
                </section>
              )}

              <section className="sv-panel-block">
                <div className="sv-panel-kicker">AUTOMATION</div>
                <div className="sv-automation-row">
                  <button type="button" className="sv-ghost-btn" onClick={handleStart} disabled={!wsConnected || killSwitch || replayActive}>
                    {paused ? "▶ Start" : "▶ Running"}
                  </button>
                  <button type="button" className="sv-ghost-btn" onClick={handlePause} disabled={!wsConnected || paused || killSwitch || replayActive}>
                    ❚❚ Pause
                  </button>
                </div>
                {killSwitch ? (
                  <div className="sv-warning-box">
                    <IconWarning width={15} height={15} />
                    <div>
                      <strong>Kill switch engaged.</strong> Worker events are ignored locally and the server halts automation. Reset KILL, then Start. Human taps still work in the simulator.
                    </div>
                  </div>
                ) : paused ? (
                  <p className="sv-panel-help">Paused. In-flight work is dropped; Start resumes scanning.</p>
                ) : null}
                <div className="sv-info-row">
                  <span>Scenario</span>
                  <strong>{scenario}</strong>
                </div>
                <div className="sv-info-row">
                  <span>Targets registered</span>
                  <strong>{webTargets.length}</strong>
                </div>
              </section>

              <section className="sv-panel-block">
                <div className="sv-panel-kicker">CAPTURE</div>
                <button type="button" className="sv-ghost-btn sv-ghost-btn--record" onClick={() => setCleanMode(true)}>
                  <span className="sv-rec-dot" /> Clean Record Mode
                </button>
                <p className="sv-panel-help">Hides dev panels and frames the 9:16 stage with a live badge + event counter. Press Esc to exit.</p>
              </section>

              <section className="sv-panel-block">
                <div className="sv-panel-head-row">
                  <div className="sv-panel-kicker">RECORDED RUNS</div>
                  <button type="button" className="sv-link-btn" onClick={() => void refreshRuns()} disabled={runsLoading}>
                    {runsLoading ? "Loading…" : "Refresh"}
                  </button>
                </div>
                {runsError ? <p className="sv-panel-help sv-panel-error">{runsError}</p> : null}
                {runs.length === 0 && !runsLoading ? (
                  <p className="sv-panel-help">No recorded sessions yet. Every validated event is appended to NDJSON on the server as it streams.</p>
                ) : null}
                <div className="sv-run-list">
                  {runs.slice(0, 8).map((run) => {
                    const active = replay?.summary.runId === run.runId;
                    const loading = replayLoadingId === run.runId;
                    return (
                      <button
                        key={run.runId}
                        type="button"
                        className={`sv-run-row ${active ? "is-active" : ""}`}
                        onClick={() => void startReplay(run.runId)}
                        disabled={loading}
                        title={`Replay ${run.runId}: ${run.goal}`}
                      >
                        <span className="sv-run-row-top">
                          <span className={`sv-run-scenario sv-run-scenario--${run.scenario}`}>
                            {loading ? "LOADING…" : run.scenario}
                          </span>
                          <span className="sv-run-time">{formatClock(run.updatedAt)}</span>
                        </span>
                        <span className="sv-run-goal">{run.goal}</span>
                        <span className="sv-run-meta">
                          {run.eventCount} events · {run.vetoes} vetoes{run.paperFills > 0 ? ` · ${run.paperFills} fills` : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <p className="sv-panel-help">Replay runs from exact recorded seqs only. Space plays/pauses, ←/→ steps, Esc exits.</p>
              </section>

              <section className="sv-panel-block sv-legend">
                <div className="sv-panel-kicker">AGENTS</div>
                {AGENT_ROLES.map((role) => {
                  const last = lastByRole[role];
                  return (
                    <div key={role} className="sv-legend-row">
                      <span className="sv-legend-dot" style={{ background: ROLE_COLORS[role], boxShadow: `0 0 10px ${ROLE_COLORS[role]}88` }} />
                      <div className="sv-legend-copy">
                        <div className="sv-legend-name" style={{ color: ROLE_COLORS[role] }}>{ROLE_LABELS[role]}</div>
                        <div className="sv-legend-last">{last ? `${summarizeEvent(last)}` : "no events yet"}</div>
                      </div>
                      <span className="sv-legend-seq">{last ? `#${last.seq}` : "—"}</span>
                    </div>
                  );
                })}
              </section>
            </>
          ) : (
            <AndroidBridgePanel
              health={health}
              connection={connection}
              onSetDryRun={(value) => sendCommand({ type: "SET_DRY_RUN", value })}
            />
          )}

          {controlNote ? <div className="sv-control-note">{controlNote}</div> : null}
        </aside>

        <section
          className={`sv-stage-area ${replayActive ? "sv-stage-area--replay" : ""}`}
          aria-label={replayActive ? "Recorded replay stage" : "Live 9:16 stage"}
        >
          {replayActive && replay ? (
            <div className="sv-replay-bar" role="region" aria-label="Replay controls">
              <div className="sv-replay-bar-head">
                <span className="sv-replay-tag">REPLAY</span>
                <span className="sv-replay-goal" title={replay.summary.goal}>
                  {replay.summary.goal}
                </span>
                <span className="sv-replay-run">{replay.summary.runId}</span>
              </div>
              <div className="sv-replay-controls">
                <button
                  type="button"
                  className="sv-replay-btn"
                  onClick={() => replayStep(-1)}
                  disabled={replay.index <= 0}
                  title="Previous recorded event (←)"
                  aria-label="Previous event"
                >
                  ◀◀
                </button>
                <button
                  type="button"
                  className="sv-replay-btn sv-replay-btn--play"
                  onClick={replayTogglePlay}
                  title="Play / pause (Space)"
                  aria-label={replay.playing ? "Pause replay" : "Play replay"}
                >
                  {replay.playing ? "❚❚" : "▶"}
                </button>
                <button
                  type="button"
                  className="sv-replay-btn"
                  onClick={() => replayStep(1)}
                  disabled={replay.index >= replay.events.length - 1}
                  title="Next recorded event (→)"
                  aria-label="Next event"
                >
                  ▶▶
                </button>
                <button
                  type="button"
                  className="sv-replay-btn sv-replay-btn--speed"
                  onClick={replayCycleSpeed}
                  title="Cycle playback speed"
                  aria-label={`Playback speed ${replay.speed}x`}
                >
                  {replay.speed}×
                </button>
                <input
                  className="sv-replay-slider"
                  type="range"
                  min={0}
                  max={Math.max(0, replay.events.length - 1)}
                  step={1}
                  value={replay.index}
                  onChange={(event) => replaySeek(Number(event.target.value))}
                  aria-label="Scrub recorded events"
                />
                <span className="sv-replay-counter">
                  {replay.index + 1}/{replay.events.length} · SEQ #{replay.events[replay.index]?.seq ?? 0}
                  {replay.events[replay.index] ? ` · ${formatClock(replay.events[replay.index]!.ts)}` : ""}
                </span>
                <button type="button" className="sv-replay-exit" onClick={exitReplay} title="Exit replay (Esc)">
                  Exit replay
                </button>
              </div>
            </div>
          ) : null}
          {stage}
        </section>

        <aside className={`sv-right ${railCollapsed ? "sv-right--collapsed" : ""}`} aria-label="Event observability">
          {railCollapsed ? (
            <button type="button" className="sv-rail-expand" onClick={() => setRailCollapsed(false)} title="Show raw event rail">
              <span>EVENTS</span>
              <span className="sv-rail-expand-count">
                {displayedEvents.length > 0 ? `#${displayedEvents[displayedEvents.length - 1]?.seq}` : "—"}
              </span>
              <span aria-hidden="true">«</span>
            </button>
          ) : (
            <>
              <div className="sv-right-head">
                <span>OBSERVABILITY</span>
                <button type="button" onClick={() => setRailCollapsed(true)} title="Collapse event rail">
                  Collapse »
                </button>
              </div>
              <EventRail
                mode={replayActive ? "replay" : "live"}
                events={replayActive ? replaySlice : events}
                selectedEvent={replayActive ? replaySnapshot?.selected ?? null : null}
                onSelectSeq={replayActive ? replaySelectSeq : undefined}
              />
            </>
          )}
        </aside>
      </main>
    </div>
  );
}
