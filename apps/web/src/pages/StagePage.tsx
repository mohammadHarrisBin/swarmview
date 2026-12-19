import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_ROLES,
  ROLE_COLORS,
  ROLE_LABELS,
  summarizeEvent,
  type AgentEvent,
  type AgentRole,
  type Job,
  type RunSummary,
  type TargetBox,
} from "@swarmview/protocol";
import { AgentOverlay } from "../components/AgentOverlay";
import { AgentsModal } from "../components/AgentsModal";
import { AndroidBridgePanel } from "../components/AndroidBridgePanel";
import { ChatPanel } from "../components/ChatPanel";
import { EventRail } from "../components/EventRail";
import { JobsModal } from "../components/JobsModal";
import { IconGear, IconShield, IconWifi, IconWarning } from "../components/Icons";
import { PhoneWorkspace } from "../components/PhoneWorkspace";
import { RoutinesModal } from "../components/RoutinesModal";
import { SettingsModal } from "../components/SettingsModal";
import { SimpleDashboard } from "../components/SimpleDashboard";
import { TopBar, type DashboardView } from "../components/TopBar";
import { fetchJobs, fetchRun, fetchRuns } from "../lib/api";
import {
  INITIAL_PHONE_STATE,
  resetPhoneForGoal,
  applyPhoneTarget,
  describePhoneTap,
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
const REPLAY_SPEEDS = [1, 2, 4] as const;
const REPLAY_BASE_MS = 760;

type ViewMode = "workspace" | "android";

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

function LiveStatus({
  events,
  screen,
  connected,
  dryRun,
  driver,
  model,
}: {
  events: AgentEvent[];
  screen: string;
  connected: boolean;
  dryRun: boolean;
  driver: "llm" | "heuristic";
  model: string | null;
}) {
  // Only report the current run: start after the last SET_GOAL / START control event.
  let runStart = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const control = events[i]?.payload?.control;
    if (control === "SET_GOAL" || control === "START") {
      runStart = i + 1;
      break;
    }
  }
  const runEvents = events.slice(runStart);
  const last = [...runEvents].reverse().find((e) => !e.payload?.control) ?? null;
  const lastAction = [...runEvents].reverse().find((e) => ["EXECUTE", "PROPOSE", "VETO", "HOLD", "GOAL_DONE", "BACK", "SCROLL", "OPEN_APP"].includes(e.action));
  const lastIssue = [...runEvents].reverse().find((e) => e.action === "ERROR" || e.action === "VETO" || (e.action === "HOLD" && e.payload?.blocked === true));
  const lastAnalyst = [...runEvents]
    .reverse()
    .find((e) => e.role === "analyst" && e.action !== "STREAM" && (typeof e.payload?.provider === "string" || typeof e.payload?.model === "string"));
  const analystStepLabel = lastAnalyst
    ? lastAnalyst.payload?.provider === "llm"
      ? String(lastAnalyst.payload?.model ?? "LLM")
      : `built-in heuristic${typeof lastAnalyst.payload?.fallbackReason === "string" ? ` (${lastAnalyst.payload.fallbackReason})` : ""}`
    : driver === "llm"
      ? `${model ?? "LLM"} (no step yet)`
      : "built-in heuristic (no API key)";
  const roleColor = last ? ROLE_COLORS[last.role] : "#64748B";
  return (
    <section className="sv-panel-block sv-live-status" aria-label="Live swarm status">
      <div className="sv-panel-kicker">LIVE STATUS</div>
      <div className="sv-live-grid">
        <div className="sv-live-cell">
          <span className="sv-live-label">Current step</span>
          <span className="sv-live-value">{last ? summarizeEvent(last) : connected ? "Waiting for events…" : "Offline"}</span>
        </div>
        <div className="sv-live-cell">
          <span className="sv-live-label">Active agent</span>
          <span className="sv-live-value" style={{ color: roleColor }}>
            {last ? ROLE_LABELS[last.role] : "—"}
          </span>
        </div>
        <div className="sv-live-cell">
          <span className="sv-live-label">Screen state</span>
          <span className="sv-live-value">{screen}</span>
        </div>
        <div className="sv-live-cell">
          <span className="sv-live-label">Action taken</span>
          <span className="sv-live-value">
            {lastAction ? `${lastAction.action}${lastAction.targetId ? ` → ${lastAction.targetId}` : ""}` : "—"}
          </span>
        </div>
      </div>
      <div className="sv-live-model" title="Model the analyst used for the last step">
        <span className="sv-live-label">Last step analyst</span>
        <span className="sv-live-model-value">{analystStepLabel}</span>
      </div>
      <div className={`sv-live-log ${lastIssue ? "sv-live-log--warn" : ""}`}>
        <span className="sv-live-label">{dryRun ? "Status log · DRY_RUN" : "Status log · LIVE"}</span>
        <span>{lastIssue ? summarizeEvent(lastIssue) : "No errors or vetoes in this run."}</span>
      </div>
    </section>
  );
}


function JobAnalysisBanner() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const list = await fetchJobs();
      if (alive && list) setJobs(list);
    };
    void load();
    const poll = window.setInterval(() => void load(), 3000);
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      alive = false;
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, []);
  const active =
    jobs.find((job) => job.status === "running" && (job.id === "job-main-mt5-trading" || job.jobType === "trade")) ??
    jobs.find((job) => job.status === "running");
  if (!active) return null;
  const nextMs = active.nextRunAt ? Date.parse(active.nextRunAt) : NaN;
  const countdown = Number.isFinite(nextMs)
    ? nextMs > nowMs
      ? `next check in ${Math.ceil((nextMs - nowMs) / 1000)}s`
      : "checking now…"
    : "checking now…";
  return (
    <div className="sv-job-analysis-banner" role="status" aria-live="polite">
      <span className="sv-job-analysis-name">{active.name}</span>
      <span className="sv-job-analysis-result">{active.lastResult?.trim() || "Waiting for the first analysis…"}</span>
      <span className="sv-job-analysis-countdown">{countdown}</span>
    </div>
  );
}

export default function StagePage() {
  const socket = useSwarmSocket();
  const { connection, health, events, displayEvents, lastControl, sendCommand, sendRegisterTargets, serverWarning } = socket;

  const [dashboardView, setDashboardView] = useState<DashboardView>("simple");
  const [viewMode, setViewMode] = useState<ViewMode>("workspace");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [cleanMode, setCleanMode] = useState(false);
  const [goalInput, setGoalInput] = useState("");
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
  const [webTargets, setWebTargets] = useState<TargetBox[]>([]);

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isRoutinesOpen, setIsRoutinesOpen] = useState(false);
  const [isJobsOpen, setIsJobsOpen] = useState(false);
  const [jobsEditId, setJobsEditId] = useState<string | null>(null);
  const [isAgentsOpen, setIsAgentsOpen] = useState(false);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const wasRegisteringRef = useRef(false);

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
    let nextNotice: string | null = null;

    for (const event of fresh) {
      const control = event.payload?.control;
      if (control === "SET_GOAL" || (control === "SET_SCENARIO" && event.payload.scenario === "phone")) {
        nextPhone = resetPhoneForGoal(nextPhone);
        phoneChanged = true;
      }
      if (isPhoneExecute(event) && event.targetId) {
        const before = nextPhone;
        const typedText = event.payload?.action === "TEXT_INPUT" && typeof event.payload?.text === "string" ? event.payload.text : undefined;
        nextPhone = applyPhoneTarget(nextPhone, event.targetId, typedText);
        phoneChanged = true;
        nextPhoneFlash = {
          targetId: event.targetId,
          nonce: Date.now() + event.seq,
          tone: event.targetId === "btn_factory_reset" ? "blocked" : "auto",
        };
        const description = typedText !== undefined ? `typed "${typedText}"` : describePhoneTap(before, event.targetId);
        nextNotice = description ? `Executor · ${description}` : `Executor · ${event.targetId}`;
      }
    }

    if (phoneChanged) {
      phoneRef.current = nextPhone;
      setPhone(nextPhone);
    }
    if (nextPhoneFlash) setPhoneFlash(nextPhoneFlash);
    if (nextNotice) setPhoneNotice(nextNotice);
  }, [events]);

  useEffect(() => {
    if (!phoneFlash) return;
    const timer = window.setTimeout(() => setPhoneFlash(null), 980);
    return () => window.clearTimeout(timer);
  }, [phoneFlash]);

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

  // Simple mode hides the simulated phone but still registers its targets so the
  // real engine can execute goals from the Simple dashboard.
  const registrationEnabled = wsConnected && !replayActive && (dashboardView === "simple" || viewMode === "workspace");
  // A new goal resets the simulated phone to the launcher; bumping the layout
  // key forces a fresh REGISTER_TARGETS even if the screen was already the launcher.
  const resetEpoch =
    lastControl && (lastControl.type === "SET_GOAL" || (lastControl.type === "SET_SCENARIO" && lastControl.payload.scenario === "phone"))
      ? lastControl.seq
      : 0;
  const phoneLayoutKey = `${dashboardView}|${phone.screen}|${phone.wifi ? 1 : 0}|${phone.bluetooth ? 1 : 0}|${phone.dark ? 1 : 0}|mt5:${phone.mt5TicketOpen ? 1 : 0}:${phone.mt5ConfirmOpen ? 1 : 0}:${phone.mt5PendingSide ?? ""}:${phone.mt5Volume ?? ""}:${phone.mt5Sl ?? ""}:${phone.mt5Tp ?? ""}:${(phone.mt5Positions ?? []).length}:${phone.mt5LastOrder ?? ""}|r${resetEpoch}`;

  const handleTargets = useCallback((targets: TargetBox[]) => setWebTargets(targets), []);

  useRegisterTargets({
    frameRef,
    enabled: registrationEnabled,
    connected: wsConnected,
    screenKey: phone.screen,
    layoutKey: phoneLayoutKey,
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

  const effectivePhone = replaySnapshot ? replaySnapshot.phoneState : phone;

  /* -------------------------------- Handlers -------------------------------- */

  const showNote = useCallback((note: string) => setControlNote(note), []);

  const handlePhoneInteract = useCallback((targetId: string) => {
    const before = phoneRef.current;
    const next = applyPhoneTarget(before, targetId);
    const blocked = targetId === "btn_factory_reset" || targetId === "app_wallet" || targetId === "app_bank";
    if (next !== before) {
      phoneRef.current = next;
      setPhone(next);
    }
    setPhoneFlash({ targetId, nonce: Date.now(), tone: blocked ? "blocked" : "human" });
    const description = describePhoneTap(before, targetId);
    setPhoneNotice(description ? `You · ${description}` : null);
  }, []);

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
      phoneRef.current = resetPhoneForGoal(phoneRef.current);
      setPhone(phoneRef.current);
      setPhoneFlash(null);
      setPhoneNotice(null);
      sendCommand({ type: "SET_GOAL", value: goal });
      sendCommand({ type: "START" });
      setControlNote(null);
    },
    [goalInput, health?.killSwitch, replayActive, sendCommand, showNote, wsConnected],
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

  // Deep link from the landing page mode switcher (/stage?mode=android).
  const deepLinkAppliedRef = useRef(false);
  useEffect(() => {
    if (deepLinkAppliedRef.current || !wsConnected || !health) return;
    deepLinkAppliedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    if (params.get("mode") === "android") switchViewMode("android");
  }, [health, switchViewMode, wsConnected]);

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

  const handleViewChange = useCallback(
    (next: DashboardView) => {
      if (next === dashboardView) return;
      if (next === "simple") setReplay(null);
      setDashboardView(next);
    },
    [dashboardView],
  );

  /* --------------------------------- Render --------------------------------- */

  const stageWorkspace = useMemo(() => {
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
    effectivePhone,
    health,
    handlePhoneInteract,
    phoneFlash,
    replayActive,
    viewMode,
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
        {!replayActive && phoneNotice && viewMode === "workspace" ? (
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
    <div className={`sv-stage-page ${dashboardView === "simple" ? "sv-stage-page--simple" : ""} ${railCollapsed ? "sv-stage-page--rail-collapsed" : ""}`}>
      <TopBar
        connection={connection}
        health={health}
        lockHolder={health?.lockHolder ?? null}
        onKill={handleKill}
        onResetKill={handleResetKill}
        onResetRun={() => {
          setGoalInput("");
          sendCommand({ type: "RESET_RUN" });
          setControlNote("Run reset to 0 — fresh run ready.");
        }}
        replayActive={replayActive}
        viewMode={dashboardView}
        onViewChange={handleViewChange}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenRoutines={() => setIsRoutinesOpen(true)}
        onOpenJobs={() => {
          setJobsEditId(null);
          setIsJobsOpen(true);
        }}
        onOpenAgents={() => setIsAgentsOpen(true)}
      />

      {serverWarning ? (
        <div className="sv-control-note" role="alert" style={{ background: "#FFF4D6", color: "#7A4306", border: "1px solid #B45309", borderLeft: "4px solid #B45309", margin: "8px 16px", padding: "8px 12px", borderRadius: 8 }}>
          <strong>Stale server warning:</strong> {serverWarning}
        </div>
      ) : null}

      {!replayActive ? <JobAnalysisBanner /> : null}

      {dashboardView === "simple" ? (
        <>
          <SimpleDashboard
            wsConnected={wsConnected}
            health={health}
            events={events}
            paused={paused}
            killSwitch={killSwitch}
            sendCommand={sendCommand}
            runGoal={runGoal}
            onRefreshHealth={() => void socket.refreshHealth()}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onOpenRoutines={() => setIsRoutinesOpen(true)}
            onOpenJobs={() => {
              setJobsEditId(null);
              setIsJobsOpen(true);
            }}
            onOpenAgents={() => setIsAgentsOpen(true)}
            onEditJob={(jobId) => {
              setJobsEditId(jobId);
              setIsJobsOpen(true);
            }}
            onSwitchAdvanced={() => handleViewChange("advanced")}
            onOpenPhone={() => {
              handleViewChange("advanced");
              switchViewMode("android");
            }}
          />
          <div className="sv-simple-phone-holder" aria-hidden="true">
            <div className="sv-stage-fit">
              <div className="sv-stage-frame" ref={frameRef} data-stage-frame="true">
                <div className="sv-stage-workspace">
                  <PhoneWorkspace state={phone} onInteract={handlePhoneInteract} interactive={false} flash={null} />
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
      <main className="sv-main">
        <aside className="sv-left">
          {replayActive && replay ? (
            <section className="sv-panel-block sv-replay-banner">
              <div className="sv-panel-kicker">REPLAYING RECORDED RUN</div>
              <div className="sv-replay-runid">{replay.summary.runId}</div>
              <p className="sv-panel-help">
                Phone goal · {replay.summary.goal}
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
              <LiveStatus
                events={displayedEvents}
                screen={effectivePhone.screen}
                connected={wsConnected}
                dryRun={health?.dryRun !== false}
                driver={health?.llm.driver ?? "heuristic"}
                model={health?.llm.model ?? null}
              />
              {health && !replayActive && (health.llm.driver !== "llm" || !health.androidBridgeConnected) ? (
                <div className="sv-firstrun-line" role="note">
                  {health.llm.driver !== "llm" && !health.androidBridgeConnected
                    ? "First run: no API key and no phone connected — add a key in Settings, or use the simulated phone now."
                    : health.llm.driver !== "llm"
                      ? "No API key saved — add one in Settings to use the LLM; the built-in heuristic works without it."
                      : "No phone connected — use the simulated phone here, or connect the Android bridge from the Bridge tab."}
                </div>
              ) : null}
              <section className="sv-panel-block sv-panel-block--chat">
                <ChatPanel
                  events={replayActive ? replaySlice : displayEvents}
                  goal={replayActive ? replay?.summary.goal ?? goalInput : (health?.goal ?? goalInput)}
                  onSetGoal={(next) => runGoal(next)}
                  onStart={handleStart}
                  onPause={handlePause}
                  paused={paused}
                  killSwitch={killSwitch}
                  dryRun={health?.dryRun !== false}
                  driverMode={health?.llm.driver ?? "heuristic"}
                  modelName={health?.llm.model ?? null}
                  onOpenSettings={() => setIsSettingsOpen(true)}
                  onOpenRoutines={() => setIsRoutinesOpen(true)}
                />
                {health?.goalDone && !killSwitch ? (
                  <div className="sv-goal-done">
                    <IconShield width={14} height={14} />
                    Goal complete: {health.goal}
                  </div>
                ) : null}
              </section>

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
                          {run.eventCount} events · {run.vetoes} vetoes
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
              onResetKill={handleResetKill}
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
      )}

      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        onSettingsSaved={() => {
          void socket.refreshHealth();
        }}
      />
      <RoutinesModal
        isOpen={isRoutinesOpen}
        onClose={() => setIsRoutinesOpen(false)}
        onRunRoutine={(routine) => runGoal(routine.goal)}
        llmConfigured={health?.llm.driver === "llm"}
      />
      <JobsModal
        isOpen={isJobsOpen}
        onClose={() => {
          setIsJobsOpen(false);
          setJobsEditId(null);
        }}
        llmConfigured={health?.llm.driver === "llm"}
        initialEditJobId={jobsEditId}
      />
      <AgentsModal isOpen={isAgentsOpen} onClose={() => setIsAgentsOpen(false)} analystModel={health?.llm.model ?? null} />
    </div>
  );
}
