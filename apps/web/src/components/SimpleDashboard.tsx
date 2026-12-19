import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_ROLES,
  ROLE_COLORS,
  ROLE_LABELS,
  summarizeEvent,
  type AgentEvent,
  type AgentRole,
  type ChatMessage,
  type ChatSession,
  type ControlCommand,
  type CustomAgent,
  type HealthResponse,
  type Job,
} from "@swarmview/protocol";
import { deleteChatApi, fetchAgents, fetchChats, fetchJobs, jobActionApi, postJobMessageApi, saveChatApi } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { SimpleGlobe } from "./SimpleGlobe";

export interface SimpleDashboardProps {
  wsConnected: boolean;
  health: HealthResponse | null;
  events: AgentEvent[];
  paused: boolean;
  killSwitch: boolean;
  sendCommand: (command: ControlCommand) => boolean;
  runGoal: (goal?: string) => void;
  onRefreshHealth: () => void;
  onOpenSettings: () => void;
  onOpenRoutines: () => void;
  onOpenJobs: () => void;
  onOpenAgents: () => void;
  onSwitchAdvanced: () => void;
  /** Opens Advanced view on the Android Bridge Status tab (phone controls + checklist). */
  onOpenPhone?: () => void;
  /** Opens the full Jobs form prefilled for this job (Advanced Edit). */
  onEditJob?: (jobId: string) => void;
}

/* -------------------------------------------------------------------------- */
/* Small inline icons                                                         */
/* -------------------------------------------------------------------------- */

type IconProps = { size?: number; className?: string };

function Icon({ size = 14, className, children, fill = "none" }: IconProps & { children: React.ReactNode; fill?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill}
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

const IcoPlay = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 4.6v14.8L19.5 12 7 4.6Z" fill="currentColor" stroke="none" />
  </Icon>
);
const IcoPause = (p: IconProps) => (
  <Icon {...p}>
    <rect x="6.2" y="4.8" width="4" height="14.4" rx="1.2" fill="currentColor" stroke="none" />
    <rect x="13.8" y="4.8" width="4" height="14.4" rx="1.2" fill="currentColor" stroke="none" />
  </Icon>
);
const IcoStop = (p: IconProps) => (
  <Icon {...p}>
    <rect x="5.8" y="5.8" width="12.4" height="12.4" rx="3" fill="currentColor" stroke="none" />
  </Icon>
);
const IcoStep = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 5.2v13.6L14.8 12 5 5.2Z" fill="currentColor" stroke="none" />
    <rect x="16" y="5.2" width="3" height="13.6" rx="1.2" fill="currentColor" stroke="none" />
  </Icon>
);
const IcoSend = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 12h13" />
    <path d="m12.5 6 6 6-6 6" />
  </Icon>
);
const IcoRefresh = (p: IconProps) => (
  <Icon {...p}>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M19.5 4.5v4.2h-4.2" />
  </Icon>
);
const IcoDots = (p: IconProps) => (
  <Icon {...p} fill="currentColor">
    <circle cx="5.5" cy="12" r="1.6" stroke="none" />
    <circle cx="12" cy="12" r="1.6" stroke="none" />
    <circle cx="18.5" cy="12" r="1.6" stroke="none" />
  </Icon>
);
const IcoChevron = (p: IconProps) => (
  <Icon {...p}>
    <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />
  </Icon>
);
const IcoClip = (p: IconProps) => (
  <Icon {...p}>
    <path d="M20 11.5 11.6 20a4.6 4.6 0 0 1-6.5-6.5l8.7-8.7a3 3 0 0 1 4.3 4.2l-8.7 8.7a1.5 1.5 0 0 1-2.1-2.1l8-8" />
  </Icon>
);
const IcoMic = (p: IconProps) => (
  <Icon {...p}>
    <rect x="9" y="3.5" width="6" height="10.5" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M8.8 21h6.4" />
  </Icon>
);
const IcoPlus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);
const IcoBulb = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.2 17.5h5.6M10 21h4M12 3a6 6 0 0 0-3.7 10.7c.7.6 1.2 1.4 1.3 2.3h4.8c.1-.9.6-1.7 1.3-2.3A6 6 0 0 0 12 3Z" />
  </Icon>
);
const IcoUsers = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="9" cy="8" r="3.2" />
    <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0" />
    <path d="M16 5.4a3.2 3.2 0 0 1 0 6.2M17.5 14.8a5.2 5.2 0 0 1 3 4.7" />
  </Icon>
);
const IcoChat = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 5.5h15v10.8h-8.2L7 19.6v-3.3H4.5V5.5Z" />
  </Icon>
);
const IcoUser = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="8.2" r="3.6" />
    <path d="M5 20a7 7 0 0 1 14 0" />
  </Icon>
);

function RoleGlyph({ role, size = 13 }: { role: AgentRole; size?: number }) {
  if (role === "analyst") {
    return (
      <Icon size={size}>
        <circle cx="12" cy="8" r="3.2" />
        <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" />
      </Icon>
    );
  }
  if (role === "scanner") {
    return (
      <Icon size={size}>
        <circle cx="12" cy="12" r="8" />
        <circle cx="12" cy="12" r="4.2" />
        <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
      </Icon>
    );
  }
  if (role === "risk") {
    return (
      <Icon size={size}>
        <path d="M12 3.2 19 6v5.6c0 4.2-2.8 7.5-7 9.2-4.2-1.7-7-5-7-9.2V6l7-2.8Z" />
      </Icon>
    );
  }
  return (
    <Icon size={size}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3.6" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3" />
    </Icon>
  );
}

/* -------------------------------------------------------------------------- */
/* Conversation thread helpers                                                */
/* -------------------------------------------------------------------------- */

const THREAD_ID = "simple-thread";
const THREAD_KEY = "swarmview_simple_thread_v1";
const CLEARED_KEY = "swarmview_simple_cleared_v1";
const MAX_THREAD_MESSAGES = 120;

const CONVERSATION_ACTIONS = new Set(["READ", "PROPOSE", "HOLD", "GOAL_DONE", "ERROR", "FAIL", "APPROVE", "VETO", "EXECUTE"]);
const LOG_ACTIONS = new Set(["READ", "PROPOSE", "HOLD", "GOAL_DONE", "ERROR", "FAIL", "CHECK", "APPROVE", "VETO", "EXECUTE"]);
const LOG_CONTROLS = new Set(["SET_GOAL", "START", "PAUSE", "STOP", "STEP", "KILL", "RESET_KILL"]);

function emptyThread(): ChatSession {
  return { id: THREAD_ID, title: "Simple mode", createdAt: new Date().toISOString(), lastSeq: 0, messages: [] };
}

function loadLocalThread(): ChatSession {
  try {
    const raw = localStorage.getItem(THREAD_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ChatSession>;
      if (parsed && parsed.id === THREAD_ID && Array.isArray(parsed.messages)) {
        return {
          ...emptyThread(),
          ...parsed,
          id: THREAD_ID,
          messages: parsed.messages.filter((m): m is ChatMessage => Boolean(m && typeof m.id === "string" && typeof m.text === "string" && (m.sender === "user" || m.sender === "agent"))),
        };
      }
    }
  } catch {
    // ignore corrupt local cache
  }
  return emptyThread();
}

function eventToThreadMessage(event: AgentEvent): ChatMessage | null {
  const control = event.payload?.control;
  if (typeof control === "string") {
    if (control === "SET_GOAL" && typeof event.payload?.goal === "string" && event.payload.goal.trim()) {
      return {
        id: `user-goal-${event.id}`,
        sender: "user",
        text: event.payload.goal.slice(0, 280),
        ts: event.ts,
      };
    }
    return null;
  }
  if (!CONVERSATION_ACTIONS.has(event.action)) return null;
  const text = (event.reasoning ?? "").trim() || summarizeEvent(event);
  const help = typeof event.payload?.help === "string" && event.payload.help.trim() ? event.payload.help.trim() : undefined;
  return {
    id: `ev-${event.id}`,
    sender: "agent",
    role: event.role,
    text: text.slice(0, 500),
    action: event.action,
    ...(event.targetId ? { targetId: event.targetId } : {}),
    ...(help ? { help: help.slice(0, 600) } : {}),
    ts: event.ts,
  };
}

interface LogRow {
  id: string;
  ts: string;
  role: AgentRole;
  text: string;
  help?: string;
}

function eventToLogRow(event: AgentEvent): LogRow | null {
  const control = event.payload?.control;
  if (typeof control === "string") {
    if (!LOG_CONTROLS.has(control)) return null;
    return {
      id: event.id,
      ts: event.ts,
      role: "risk",
      text: (event.reasoning ?? "").trim() || summarizeEvent(event),
    };
  }
  if (!LOG_ACTIONS.has(event.action)) return null;
  if (event.action === "CHECK" && event.role !== "risk") return null;
  const help = typeof event.payload?.help === "string" && event.payload.help.trim() ? event.payload.help.trim() : undefined;
  return {
    id: event.id,
    ts: event.ts,
    role: event.role,
    text: (event.reasoning ?? "").trim() || summarizeEvent(event),
    ...(help ? { help: help.slice(0, 600) } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Jobs history helpers                                                       */
/* -------------------------------------------------------------------------- */

type JobFilter = "all" | "running" | "completed";

function jobShortCode(job: Job, index: number): string {
  const digits = job.id.replace(/\D/g, "");
  const tail = digits.slice(-3).replace(/^0+(?=\d)/, "");
  return tail || String(index + 1);
}

function jobStatusView(status: Job["status"]): { label: string; tone: "progress" | "done" | "paused" | "stopped" } {
  if (status === "running") return { label: "In Progress", tone: "progress" };
  if (status === "finished") return { label: "Completed", tone: "done" };
  if (status === "stopped") return { label: "Stopped", tone: "stopped" };
  return { label: "Paused", tone: "paused" };
}

function jobDuration(job: Job, nowMs: number): string {
  const start = job.createdAt ? Date.parse(job.createdAt) : NaN;
  if (!Number.isFinite(start)) return "—";
  let end = nowMs;
  if (job.status !== "running") {
    const last = job.lastRunAt ? Date.parse(job.lastRunAt) : NaN;
    if (Number.isFinite(last)) end = last;
  }
  const total = Math.max(0, Math.round((Math.max(start, end) - start) / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60);
  if (minutes === 0) return `0:${String(seconds).padStart(2, "0")}s`;
  if (minutes < 60) return `${minutes}:${String(seconds).padStart(2, "0")}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function tradeDirectionText(direction: "buy" | "sell" | "both"): string {
  return direction === "buy" ? "Buy" : direction === "sell" ? "Sell" : "Both";
}

function tradeSummaryLine(job: Job): string | null {
  if (job.jobType !== "trade" || !job.trade) return null;
  const t = job.trade;
  return `${t.symbol} · ${tradeDirectionText(t.direction)} · ${t.lotSize.toFixed(2)} lots · SL ${t.stopLoss.toFixed(2)} · TP ${t.takeProfit.toFixed(2)}`;
}

function TradeJournalPanel({ job }: { job: Job }) {
  if (job.jobType !== "trade") return null;
  const entries = job.journal ?? [];
  return (
    <div className="sv-trade-journal">
      <div className="sv-job-thread-title">Trade journal</div>
      {entries.length === 0 ? (
        <div className="sv-job-thread-empty">No trade runs yet. Each run logs time, action, lot, entry, SL/TP and the result or reason.</div>
      ) : (
        <div className="sv-trade-journal-list">
          {[...entries].reverse().map((entry, index) => (
            <div key={`${entry.ts}-${entry.run}-${index}`} className={`sv-trade-journal-row ${entry.ok ? "is-ok" : "is-warn"}`}>
              <div className="sv-trade-journal-head">
                <span className="sv-trade-journal-action">{entry.action}</span>
                <span>Run {entry.run}</span>
                <span>{formatClock(entry.ts)}</span>
              </div>
              <div className="sv-trade-journal-meta">
                <span>Lot {entry.lot !== undefined ? entry.lot.toFixed(2) : "—"}</span>
                <span>Entry {entry.entry !== undefined ? entry.entry : "—"}</span>
                <span>SL {entry.sl !== undefined ? entry.sl.toFixed(2) : "—"}</span>
                <span>TP {entry.tp !== undefined ? entry.tp.toFixed(2) : "—"}</span>
              </div>
              <div className="sv-trade-journal-result">{entry.result}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function JobThreadPanel({
  job,
  agentName,
  draft,
  onDraftChange,
  onSend,
  busy,
  error,
  threadRef,
}: {
  job: Job;
  agentName: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: (jobId: string) => void;
  busy: boolean;
  error: string | null;
  threadRef: React.RefObject<HTMLDivElement | null>;
}) {
  const messages = job.thread ?? [];
  return (
    <div className="sv-job-thread-wrap">
      <div className="sv-job-thread-title">Job conversation</div>
      <div className="sv-job-thread" ref={threadRef} aria-live="polite">
        {messages.length === 0 ? (
          <div className="sv-job-thread-empty">No messages yet. Each run posts its result here. Send a message to guide the next runs.</div>
        ) : (
          messages.map((message) => {
            if (message.sender === "user") {
              return (
                <div key={message.id} className="sv-job-msg sv-job-msg--user">
                  <div className="sv-job-msg-meta">
                    <span className="sv-job-msg-who">You</span>
                    <span>{formatClock(message.ts)}</span>
                  </div>
                  <div className="sv-job-msg-bubble">{message.text}</div>
                </div>
              );
            }
            const role = (message.role ?? "analyst") as AgentRole;
            const color = ROLE_COLORS[role] ?? ROLE_COLORS.analyst;
            return (
              <div key={message.id} className="sv-job-msg sv-job-msg--agent" style={{ ["--agent" as string]: color }}>
                <div className="sv-job-msg-meta">
                  <span className="sv-job-msg-who" style={{ color }}>
                    {role === "analyst" && agentName ? agentName : ROLE_LABELS[role]}
                  </span>
                  {message.run !== undefined ? <span className="sv-job-msg-run">Run {message.run}</span> : null}
                  <span>{formatClock(message.ts)}</span>
                </div>
                <div className="sv-job-msg-bubble">{message.text}</div>
              </div>
            );
          })
        )}
      </div>
      <form
        className="sv-job-msg-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSend(job.id);
        }}
      >
        <input
          type="text"
          className="sv-job-msg-input"
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={job.jobType === "trade" ? 'Message this job, e.g. "use 0.02 lots now"' : "Message this job for the next run"}
          maxLength={1000}
          aria-label={`Message job ${job.name}`}
        />
        <button type="submit" className="sv-btn-primary sv-job-msg-send" disabled={busy || draft.trim().length === 0}>
          {busy ? "Sending…" : "Send"}
        </button>
      </form>
      {error ? (
        <p className="sv-panel-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function stopConditionText(job: Job): string {
  if (job.stopType === "never") return "Never — runs until stopped";
  if (job.stopType === "when_done") return "When the goal reports done";
  if (job.stopType === "duration") return `After ${Math.round((job.durationSeconds ?? 60) / 60) || 1} min`;
  if (job.stopAt) {
    const date = new Date(job.stopAt);
    if (!Number.isNaN(date.getTime())) return `At ${date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`;
  }
  return "At a set date/time";
}

function formatClock(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDateTime(ts: string | undefined): string {
  if (!ts) return "—";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

const SUGGESTIONS: Array<{ label: string; goal?: string; action?: "logs" }> = [
  { label: "Toggle Bluetooth", goal: "Turn on Bluetooth" },
  { label: "Check Battery", goal: "Check Battery" },
  { label: "Run Diagnostics", goal: "Run Diagnostics" },
  { label: "View Logs", action: "logs" },
];

export function SimpleDashboard({
  wsConnected,
  health,
  events,
  paused,
  killSwitch,
  sendCommand,
  runGoal,
  onRefreshHealth,
  onOpenSettings,
  onOpenRoutines,
  onOpenJobs,
  onOpenAgents,
  onSwitchAdvanced,
  onOpenPhone,
  onEditJob,
}: SimpleDashboardProps) {
  /* ----------------------------- conversation ----------------------------- */

  const [thread, setThread] = useState<ChatSession>(loadLocalThread);
  const clearedRef = useRef<{ runId: string; seq: number } | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(CLEARED_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { runId?: string; seq?: number };
        if (typeof parsed.runId === "string" && typeof parsed.seq === "number") {
          clearedRef.current = { runId: parsed.runId, seq: parsed.seq };
        }
      }
    } catch {
      // ignore
    }
    let cancelled = false;
    void (async () => {
      const remote = await fetchChats();
      if (cancelled || remote === null) return;
      const found = remote.find((session) => session.id === THREAD_ID);
      if (found) {
        setThread((prev) => ((found.lastSeq ?? 0) >= (prev.lastSeq ?? 0) || prev.messages.length === 0 ? found : prev));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Append real WebSocket events (user goals + agent reasoning) to the thread.
  useEffect(() => {
    if (events.length === 0) return;
    setThread((prev) => {
      const known = new Set(prev.messages.map((m) => m.id));
      const added: ChatMessage[] = [];
      const cleared = clearedRef.current;
      for (const event of events) {
        if (cleared && event.runId === cleared.runId && event.seq <= cleared.seq) continue;
        const message = eventToThreadMessage(event);
        if (!message || known.has(message.id)) continue;
        known.add(message.id);
        added.push(message);
      }
      if (added.length === 0) return prev;
      const lastSeq = Math.max(prev.lastSeq ?? 0, ...events.map((e) => e.seq));
      return { ...prev, lastSeq, messages: [...prev.messages, ...added].slice(-MAX_THREAD_MESSAGES) };
    });
  }, [events]);

  // Persist the thread locally and on the server (same chats API as Advanced).
  useEffect(() => {
    try {
      localStorage.setItem(THREAD_KEY, JSON.stringify(thread));
    } catch {
      // ignore quota errors
    }
    if (thread.messages.length === 0) return;
    const timer = window.setTimeout(() => {
      void saveChatApi(thread);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [thread]);

  useEffect(() => {
    const feed = feedRef.current;
    if (feed) feed.scrollTop = feed.scrollHeight;
  }, [thread.messages.length]);

  const refreshThread = useCallback(async () => {
    setRefreshing(true);
    const [remote] = await Promise.all([fetchChats(), Promise.resolve(onRefreshHealth())]);
    if (remote !== null) {
      const found = remote.find((session) => session.id === THREAD_ID);
      if (found) setThread(found);
    }
    refreshJobsRef.current?.();
    setRefreshing(false);
    flash("Refreshed.");
  }, [onRefreshHealth]);

  const clearThread = useCallback(() => {
    const last = events[events.length - 1];
    if (last) {
      const marker = { runId: last.runId, seq: last.seq };
      clearedRef.current = marker;
      try {
        localStorage.setItem(CLEARED_KEY, JSON.stringify(marker));
      } catch {
        // ignore
      }
    }
    setThread((prev) => ({ ...prev, messages: [], title: "Simple mode" }));
    setMenuOpen(false);
    void deleteChatApi(THREAD_ID);
    flash("Thread cleared.");
  }, [events]);

  /* ------------------------------ control state --------------------------- */

  const stateLabel: "PAUSED" | "RUNNING" | "IDLE" = killSwitch || paused ? "PAUSED" : !wsConnected || !health ? "IDLE" : health.goalDone ? "IDLE" : "RUNNING";
  const stateSub = killSwitch
    ? "(Kill switch engaged)"
    : !wsConnected
      ? "(Waiting for server)"
      : paused
        ? health?.goalDone
          ? "(Goal complete)"
          : "(Ready to Resume)"
        : stateLabel === "IDLE"
          ? "(Goal complete — press Play to run again)"
          : "(Agents are working)";
  const globeCaption = killSwitch
    ? "SWARM FROZEN · KILL SWITCH ON"
    : stateLabel === "PAUSED"
      ? "SWARM PAUSED · 4 AGENTS ONLINE"
      : stateLabel === "RUNNING"
        ? "SWARM ACTIVE · 4 AGENTS ONLINE"
        : "SWARM IDLE · 4 AGENTS ONLINE";

  const [note, setNote] = useState<string | null>(null);
  const flash = useCallback((text: string) => setNote(text), []);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), 3200);
    return () => window.clearTimeout(timer);
  }, [note]);

  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [agentChoice, setAgentChoice] = useState("auto");
  const [customAgents, setCustomAgents] = useState<CustomAgent[]>([]);
  const [attachedHint, setAttachedHint] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchAgents().then((list) => {
      if (!cancelled && list) setCustomAgents(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!attachedHint) return;
    const timer = window.setTimeout(() => setAttachedHint(null), 3200);
    return () => window.clearTimeout(timer);
  }, [attachedHint]);

  /* -------------------------------- jobs state ---------------------------- */

  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobTab, setJobTab] = useState<JobFilter>("all");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobBusy, setJobBusy] = useState(false);
  const [msgDraft, setMsgDraft] = useState("");
  const [msgBusy, setMsgBusy] = useState(false);
  const [msgError, setMsgError] = useState<string | null>(null);
  const jobThreadRef = useRef<HTMLDivElement | null>(null);

  const refreshJobs = useCallback(async () => {
    const list = await fetchJobs();
    if (list === null) {
      setJobsError("Server offline — jobs not loaded.");
      setJobsLoaded(true);
      return;
    }
    setJobsError(null);
    setJobs(list);
    setJobsLoaded(true);
  }, []);
  const refreshJobsRef = useRef<typeof refreshJobs | null>(null);
  refreshJobsRef.current = refreshJobs;

  useEffect(() => {
    void refreshJobs();
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
      void refreshJobs();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [refreshJobs]);

  const orderedJobs = useMemo(
    () =>
      [...jobs].sort((a, b) => {
      const main = (job: Job) => (job.id === "job-main-mt5-trading" || job.name.trim().toLowerCase() === "main mt5 trading" ? 0 : 1);
      if (main(a) !== main(b)) return main(a) - main(b);
        const rank = (job: Job) => (job.status === "running" ? 0 : 1);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        return (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0);
      }),
    [jobs],
  );
  const completedCount = jobs.filter((job) => job.status === "finished" || job.status === "stopped").length;
  const visibleJobs = orderedJobs.filter((job) => {
    if (jobTab === "running") return job.status === "running";
    if (jobTab === "completed") return job.status === "finished" || job.status === "stopped";
    return true;
  });
  const selectedJob = selectedJobId ? jobs.find((job) => job.id === selectedJobId) ?? null : null;
  const currentJob =
    selectedJob ??
    orderedJobs.find((job) => job.status === "running") ??
    orderedJobs[0] ??
    null;

  const jobModalRef = useModalA11y<HTMLDivElement>(Boolean(selectedJob), () => setSelectedJobId(null));

  const runJobAction = useCallback(
    async (jobId: string, action: "start" | "pause" | "stop") => {
      setJobBusy(true);
      const remote = await jobActionApi(jobId, action);
      setJobBusy(false);
      if (!remote) {
        flash("Could not update the job. Check that the server is running.");
        return;
      }
      setJobs(remote);
      flash(`Job ${action === "start" ? "started" : action === "pause" ? "paused" : "stopped"}.`);
    },
    [flash],
  );

  const sendJobMessage = useCallback(
    async (jobId: string) => {
      const text = msgDraft.trim();
      if (!text) {
        flash("Type a message for the job first.");
        return;
      }
      setMsgBusy(true);
      setMsgError(null);
      const result = await postJobMessageApi(jobId, text);
      setMsgBusy(false);
      if (!result.ok || !result.jobs) {
        const message = result.network
          ? "Could not reach the server. Check that it is running and try again."
          : result.message ?? "The server rejected the message.";
        setMsgError(message);
        flash(message);
        return;
      }
      setJobs(result.jobs);
      setMsgDraft("");
      flash("Message saved for the job.");
    },
    [flash, msgDraft],
  );

  useEffect(() => {
    const box = jobThreadRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [selectedJobId, selectedJob?.thread?.length, msgBusy]);

  const agentNameFor = useCallback(
    (job: Job): string => {
      if (!job.agentId) return "Analyst";
      return customAgents.find((agent) => agent.id === job.agentId)?.name ?? job.agentId;
    },
    [customAgents],
  );

  /* ------------------------------- live logs ------------------------------ */

  const [logTab, setLogTab] = useState<"live" | "job">("live");
  const logsRef = useRef<HTMLDivElement | null>(null);
  const logs = useMemo(() => {
    const rows: LogRow[] = [];
    for (const event of events) {
      const row = eventToLogRow(event);
      if (row) rows.push(row);
    }
    return rows.slice(-7);
  }, [events]);

  useEffect(() => {
    if (logTab !== "live") return;
    const box = logsRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [logs.length, logTab]);

  /* -------------------------------- handlers ------------------------------ */

  const ensureOnline = useCallback((): boolean => {
    if (!wsConnected) {
      flash("WebSocket is offline. Start the server first.");
      return false;
    }
    if (killSwitch) {
      flash("Kill switch is engaged. Press RESET KILL first.");
      return false;
    }
    return true;
  }, [flash, killSwitch, wsConnected]);

  const submitGoal = useCallback(
    (raw: string) => {
      const goal = raw.trim();
      if (!goal) {
        flash("Type a goal first.");
        inputRef.current?.focus();
        return;
      }
      if (!ensureOnline()) return;
      runGoal(goal);
      setDraft("");
      setLogTab("live");
    },
    [ensureOnline, flash, runGoal],
  );

  const handlePlay = useCallback(() => {
    if (!wsConnected) {
      flash("WebSocket is offline. Start the server first.");
      return;
    }
    if (killSwitch) {
      flash("Kill switch is engaged. Press RESET KILL first.");
      return;
    }
    if (stateLabel === "RUNNING") {
      flash("Swarm is already running.");
      return;
    }
    if (paused && !health?.goalDone && health?.goal) {
      if (sendCommand({ type: "START" })) flash("Resumed.");
      return;
    }
    const goal = draft.trim() || health?.goal || "";
    if (!goal) {
      flash("Type a goal first.");
      inputRef.current?.focus();
      return;
    }
    runGoal(goal);
    setDraft("");
    setLogTab("live");
  }, [draft, flash, health?.goal, health?.goalDone, killSwitch, paused, runGoal, sendCommand, stateLabel, wsConnected]);

  const handlePause = useCallback(() => {
    if (!wsConnected) {
      flash("WebSocket is offline.");
      return;
    }
    if (paused) {
      flash("Already paused.");
      return;
    }
    if (sendCommand({ type: "PAUSE" })) flash("Paused.");
  }, [flash, paused, sendCommand, wsConnected]);

  const handleStop = useCallback(() => {
    if (!wsConnected) {
      flash("WebSocket is offline.");
      return;
    }
    if (sendCommand({ type: "STOP" })) {
      flash("Stopped automation and running jobs.");
      window.setTimeout(() => void refreshJobs(), 350);
    }
  }, [flash, refreshJobs, sendCommand, wsConnected]);

  const handleStep = useCallback(() => {
    if (!ensureOnline()) return;
    if (sendCommand({ type: "STEP" })) {
      flash("Stepped one cycle. Swarm is paused.");
      setLogTab("live");
    }
  }, [ensureOnline, flash, sendCommand]);

  const scrollToLogs = useCallback(() => {
    setLogTab("live");
    setMenuOpen(false);
    window.setTimeout(() => {
      logsRef.current?.closest(".sv-logs-card")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 30);
  }, []);

  const handleSuggestion = useCallback(
    (item: (typeof SUGGESTIONS)[number]) => {
      if (item.action === "logs") {
        scrollToLogs();
        return;
      }
      const goal = item.goal ?? item.label;
      setDraft(goal);
      inputRef.current?.focus();
      flash("Suggestion added — press send.");
    },
    [flash, scrollToLogs],
  );

  /* --------------------------- first-time next step ------------------------ */

  // One plain sentence and one button for the problem that blocks a trade job now.
  let tradeNextStep: { text: string; label: string; action: () => void } | null = null;
  const openPhone = onOpenPhone ?? onSwitchAdvanced;
  if (wsConnected && jobs.some((job) => job.jobType === "trade")) {
    const latestTrade = [...jobs]
      .filter((job) => job.jobType === "trade")
      .sort((a, b) => (b.lastRunAt ?? b.createdAt ?? "").localeCompare(a.lastRunAt ?? a.createdAt ?? ""))[0];
    const lastResult = latestTrade?.lastResult ?? "";
    const blockedHold = [...events].reverse().find((event) => event.action === "HOLD" && event.payload?.blocked === true);
    const holdText = blockedHold ? `${String(blockedHold.payload?.reason ?? "")} ${String(blockedHold.payload?.help ?? "")}` : "";
    const device = health?.androidDevice ?? null;
    if (killSwitch) {
      tradeNextStep = {
        text: "The kill switch is ON. Nothing runs until you reset it.",
        label: "Reset kill switch",
        action: () => sendCommand({ type: "RESET_KILL" }),
      };
    } else if (!health?.androidBridgeConnected) {
      tradeNextStep = {
        text: "No phone is connected. Open the SwarmView app on the phone and tap Connect.",
        label: "Open phone controls",
        action: openPhone,
      };
    } else if (device?.deviceDryRun === true || device?.localStop === true) {
      tradeNextStep = {
        text: device.localStop
          ? "Local stop is ON in the phone app. Turn Local stop OFF and Device DRY_RUN OFF."
          : "Device DRY_RUN is ON in the phone app. Open the app and turn Device DRY_RUN OFF under Local Safety Switches.",
        label: "Open phone controls",
        action: openPhone,
      };
    } else if (health?.dryRun !== false) {
      tradeNextStep = {
        text: "Server DRY_RUN is ON. The phone only draws ripples and does not tap.",
        label: "Open phone controls",
        action: openPhone,
      };
    } else if (/demo account|real\/live account/i.test(`${lastResult} ${holdText}`)) {
      tradeNextStep = {
        text: "MetaTrader 5 is not on a demo account. Log in to a demo account in the app, then start the job again.",
        label: "Open jobs",
        action: onOpenJobs,
      };
    } else if (/could not find metatrader/i.test(`${lastResult} ${holdText}`)) {
      tradeNextStep = {
        text: "MetaTrader 5 is not open on the phone. Open the app and log in to a demo account, then start the job again.",
        label: "Open jobs",
        action: onOpenJobs,
      };
    }
  }

  /* --------------------------------- render ------------------------------- */

  return (
    <div className="sv-simple" data-simple-dashboard="true">
      {tradeNextStep ? (
        <div
          className="sv-trade-next"
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            margin: "0 0 10px",
            padding: "10px 14px",
            borderRadius: 10,
            background: "#FFF4D6",
            color: "#7A4306",
            border: "1px solid #B45309",
            borderLeft: "4px solid #B45309",
            fontWeight: 600,
          }}
        >
          <span>{tradeNextStep.text}</span>
          <button
            type="button"
            className="sv-ghost-btn sv-ghost-btn--warn"
            style={{ flex: "0 0 auto", width: "auto", whiteSpace: "nowrap" }}
            onClick={tradeNextStep.action}
          >
            {tradeNextStep.label}
          </button>
        </div>
      ) : null}
      <div className="sv-simple-grid">
        {/* ----------------------------- Left: conversation ----------------------------- */}
        <aside className="sv-simple-card sv-conv-card" aria-label="Conversation activity thread">
          <header className="sv-conv-head">
            <div className="sv-conv-head-left">
              <span className="sv-conv-chat-icon" aria-hidden="true">
                <IcoChat size={18} />
              </span>
              <div>
                <div className="sv-conv-title">CONVERSATION</div>
                <div className="sv-conv-subtitle">ACTIVITY THREAD</div>
              </div>
            </div>
            <div className="sv-conv-head-actions">
              <button
                type="button"
                className="sv-icon-btn"
                onClick={() => void refreshThread()}
                aria-label="Refresh conversation"
                title="Refresh conversation, health and jobs"
                disabled={refreshing}
              >
                <IcoRefresh size={16} className={refreshing ? "sv-spin" : undefined} />
              </button>
              <div className="sv-conv-menu-wrap">
                <button
                  type="button"
                  className="sv-icon-btn"
                  onClick={() => setMenuOpen((open) => !open)}
                  aria-label="Conversation options"
                  aria-expanded={menuOpen}
                  title="Conversation options"
                >
                  <IcoDots size={16} />
                </button>
                {menuOpen ? (
                  <div className="sv-conv-menu" role="menu">
                    <button type="button" role="menuitem" onClick={() => void refreshThread()}>
                      Refresh data
                    </button>
                    <button type="button" role="menuitem" onClick={clearThread}>
                      Clear thread
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onSwitchAdvanced();
                      }}
                    >
                      Open Advanced
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenRoutines();
                      }}
                    >
                      Open Routines
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenAgents();
                      }}
                    >
                      Open Agents
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onOpenSettings();
                      }}
                    >
                      Open Settings
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </header>

          <div className="sv-conv-feed" ref={feedRef} aria-live="polite">
            {thread.messages.length === 0 ? (
              <div className="sv-conv-empty">
                <p>No activity yet.</p>
                <p>Type a goal below, for example “Open Settings and turn on Wi-Fi”, to start the swarm.</p>
              </div>
            ) : (
              thread.messages.map((message, index) => {
                if (message.sender === "user") {
                  return (
                    <div key={message.id} className="sv-conv-entry sv-conv-entry--user">
                      <div className="sv-conv-user-row">
                        <span className="sv-conv-name sv-conv-name--user">User</span>
                        <span className="sv-conv-time">{formatClock(message.ts)}</span>
                        <span className="sv-conv-avatar" aria-hidden="true">
                          <IcoUser size={15} />
                        </span>
                      </div>
                      <div className="sv-conv-bubble sv-conv-bubble--user">{message.text}</div>
                    </div>
                  );
                }
                const role = (message.role ?? "analyst") as AgentRole;
                const color = ROLE_COLORS[role] ?? ROLE_COLORS.analyst;
                const isLastAgent = index === thread.messages.length - 1;
                return (
                  <div key={message.id} className="sv-conv-entry sv-conv-entry--agent" style={{ ["--agent" as string]: color }}>
                    <div className="sv-conv-agent-row">
                      <span className="sv-conv-role-icon" aria-hidden="true">
                        <RoleGlyph role={role} />
                      </span>
                      <span className="sv-conv-name" style={{ color }}>
                        {ROLE_LABELS[role]}
                      </span>
                      <span className="sv-conv-time">{formatClock(message.ts)}</span>
                    </div>
                    <div className={`sv-conv-bubble ${isLastAgent ? "sv-conv-bubble--latest" : ""}`}>
                      {message.text}
                      {message.help && message.help !== message.text ? (
                        <div className="sv-conv-help" style={{ marginTop: 6, padding: "6px 8px", borderRadius: 6, background: "#FFF4D6", color: "#7A4306", borderLeft: "3px solid #B45309", fontSize: "0.92em" }}>
                          {message.help}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* ------------------------------ Center column ------------------------------- */}
        <section className="sv-simple-center" aria-label="Swarm controls and activity">
          <div className="sv-ctrl-row">
            <div className="sv-ctrl-buttons" role="group" aria-label="Automation controls">
              <button type="button" className="sv-ctrl-btn sv-ctrl-btn--play" onClick={handlePlay} title="Play / resume the swarm">
                <IcoPlay size={13} />
                <span>Play</span>
              </button>
              <button type="button" className="sv-ctrl-btn sv-ctrl-btn--pause" onClick={handlePause} title="Pause the swarm">
                <IcoPause size={13} />
                <span>Pause</span>
              </button>
              <button type="button" className="sv-ctrl-btn sv-ctrl-btn--stop" onClick={handleStop} title="Stop automation and running jobs">
                <IcoStop size={13} />
                <span>Stop</span>
              </button>
              <button type="button" className="sv-ctrl-btn sv-ctrl-btn--step" onClick={handleStep} title="Step one agent cycle while paused">
                <IcoStep size={13} />
                <span>Step</span>
              </button>
              <button
                type="button"
                className="sv-ctrl-btn"
                onClick={() => sendCommand({ type: "RESET_RUN" })}
                title="Reset run to 0 (fresh runId, 0 steps, clears event rail)"
              >
                <span>Reset (0)</span>
              </button>
            </div>
            <div className="sv-ctrl-state" aria-live="polite">
              <div className={`sv-ctrl-state-label sv-ctrl-state-label--${stateLabel.toLowerCase()}`}>{stateLabel}</div>
              <div className="sv-ctrl-state-sub">{stateSub}</div>
            </div>
          </div>

          {(() => {
            const nonStream = events.filter((e) => e.action !== "STREAM");
            const lastEv = nonStream[nonStream.length - 1] ?? null;
            const activeRole = lastEv?.role ?? null;
            const phases: Array<{ role: "scanner" | "analyst" | "risk" | "executor"; label: string }> = [
              { role: "scanner", label: "Scan" },
              { role: "analyst", label: "Plan" },
              { role: "risk", label: "Risk" },
              { role: "executor", label: "Execute" },
            ];
            const stepCurrent = health?.steps?.current ?? 0;
            const stepBudget = health?.steps?.budget ?? 24;
            const activeBlocked =
              lastEv && lastEv.status === "blocked"
                ? (lastEv.blockedReason ??
                    (typeof lastEv.payload?.blockedReason === "string"
                      ? lastEv.payload.blockedReason
                      : typeof lastEv.payload?.help === "string"
                        ? lastEv.payload.help
                        : lastEv.reasoning ?? null))
                : null;
            return (
              <>
                <div
                  aria-label="Live swarm phase and step progress"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: "8px 12px",
                    margin: "0 0 8px",
                    borderRadius: 12,
                    background: "rgba(15, 23, 42, 0.04)",
                    border: "1px solid rgba(15, 23, 42, 0.08)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {phases.map((p, idx) => {
                      const active = activeRole === p.role;
                      return (
                        <span key={p.role} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                          <span
                            style={{
                              padding: "2px 8px",
                              borderRadius: 999,
                              fontSize: "0.78rem",
                              fontWeight: active ? 700 : 500,
                              background: active ? "#0F172A" : "transparent",
                              color: active ? "#FFFFFF" : "#64748B",
                              border: active ? "1px solid #0F172A" : "1px solid rgba(100,116,139,0.28)",
                            }}
                          >
                            {p.label}
                          </span>
                          {idx < phases.length - 1 ? <span style={{ color: "#94A3B8", fontSize: "0.75rem" }}>→</span> : null}
                        </span>
                      );
                    })}
                  </div>
                  <span
                    style={{
                      fontSize: "0.78rem",
                      fontWeight: 600,
                      color: stepCurrent >= stepBudget ? "#B91C1C" : "#334155",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    Step {stepCurrent} / {stepBudget}
                  </span>
                </div>

                {activeBlocked ? (
                  <div
                    role="alert"
                    style={{
                      margin: "0 0 10px",
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "#FFF4D6",
                      color: "#7A4306",
                      border: "1px solid #F59E0B",
                      borderLeft: "4px solid #B45309",
                      fontSize: "0.86rem",
                    }}
                  >
                    <div>
                      <strong>Blocked:</strong> {activeBlocked}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                      {killSwitch ? (
                        <button
                          type="button"
                          className="sv-ghost-btn sv-ghost-btn--warn"
                          style={{ padding: "4px 9px", fontSize: "0.8rem" }}
                          onClick={() => sendCommand({ type: "RESET_KILL" })}
                        >
                          Reset Kill Switch
                        </button>
                      ) : null}
                      {health?.dryRun ? (
                        <button
                          type="button"
                          className="sv-ghost-btn sv-ghost-btn--warn"
                          style={{ padding: "4px 9px", fontSize: "0.8rem" }}
                          onClick={() => sendCommand({ type: "SET_DRY_RUN", value: false })}
                        >
                          Turn Server DRY_RUN Off
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="sv-ghost-btn"
                        style={{ padding: "4px 9px", fontSize: "0.8rem" }}
                        onClick={() => runGoal(health?.goal || undefined)}
                      >
                        Retry Goal
                      </button>
                      <button
                        type="button"
                        className="sv-ghost-btn"
                        style={{ padding: "4px 9px", fontSize: "0.8rem" }}
                        onClick={onOpenSettings}
                      >
                        Open Settings
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            );
          })()}

          <SimpleGlobe />
          <div className="sv-globe-caption">{globeCaption}</div>

          <form
            className="sv-simple-card sv-composer-card"
            onSubmit={(event) => {
              event.preventDefault();
              submitGoal(draft);
            }}
          >
            <div className="sv-composer-toolbar">
              <div className="sv-composer-tools">
                <button
                  type="button"
                  className="sv-round-btn"
                  onClick={() => setAttachedHint("Attachments are not supported yet — type the goal as text.")}
                  aria-label="Attach file"
                  title="Attach file"
                >
                  <IcoClip size={14} />
                </button>
                <button
                  type="button"
                  className="sv-round-btn"
                  onClick={() => setAttachedHint("Voice input is not supported yet — type the goal as text.")}
                  aria-label="Voice input"
                  title="Voice input"
                >
                  <IcoMic size={14} />
                </button>
                <button
                  type="button"
                  className="sv-round-btn"
                  onClick={() => inputRef.current?.focus()}
                  aria-label="Add goal text"
                  title="Add goal text"
                >
                  <IcoPlus size={14} />
                </button>
              </div>

              <label className="sv-agent-select-wrap">
                <IcoUsers size={13} />
                <select
                  className="sv-agent-select"
                  aria-label="Agent"
                  value={agentChoice}
                  onChange={(event) => setAgentChoice(event.target.value)}
                >
                  <option value="auto">Swarm Auto</option>
                  {AGENT_ROLES.map((role) => (
                    <option key={role} value={role}>
                      {ROLE_LABELS[role]}
                    </option>
                  ))}
                  {customAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
                <IcoChevron size={12} />
              </label>
            </div>

            <div className="sv-composer-input-row">
              <input
                ref={inputRef}
                type="text"
                className="sv-composer-input"
                placeholder={health?.goal || "Open Settings and turn on Wi-Fi..."}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label="Goal for the swarm"
              />
              <button type="button" className="sv-composer-btn sv-composer-btn--play" onClick={handlePlay} title="Play the goal">
                <IcoPlay size={11} />
                Play
              </button>
              <button type="button" className="sv-composer-btn sv-composer-btn--pause" onClick={handlePause} title="Pause the swarm">
                <IcoPause size={11} />
                Pause
              </button>
              <button type="submit" className="sv-composer-send" aria-label="Send goal" title="Send goal">
                <IcoSend size={17} />
              </button>
            </div>

            {attachedHint ? (
              <div className="sv-composer-hint" role="status">
                {attachedHint}
              </div>
            ) : null}
          </form>

          <div className="sv-suggest-row">
            {SUGGESTIONS.map((item) => (
              <button key={item.label} type="button" className="sv-suggest-chip" onClick={() => handleSuggestion(item)}>
                <IcoBulb size={12} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          <div className="sv-simple-card sv-logs-card" aria-label="Live logs">
            <div className="sv-logs-head">
              <div className="sv-logs-title">
                <span className="sv-logs-dot" aria-hidden="true" />
                <span>LIVE LOGS</span>
              </div>
              <div className="sv-seg-tabs" role="tablist" aria-label="Logs view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={logTab === "live"}
                  className={logTab === "live" ? "is-active" : ""}
                  onClick={() => setLogTab("live")}
                >
                  Live Logs
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={logTab === "job"}
                  className={logTab === "job" ? "is-active" : ""}
                  onClick={() => setLogTab("job")}
                >
                  Job Details
                </button>
              </div>
            </div>

            {logTab === "live" ? (
              <div className="sv-logs-list" ref={logsRef} role="tabpanel" aria-label="Live Logs">
                {logs.length === 0 ? (
                  <div className="sv-logs-empty">No live events yet. Run a goal to see the agents work.</div>
                ) : (
                  logs.map((row, index) => {
                    const color = ROLE_COLORS[row.role] ?? "#64748b";
                    const newest = index === logs.length - 1;
                    return (
                      <div key={row.id} className={`sv-log-row ${newest ? "is-newest" : ""}`}>
                        <span className="sv-log-time">{formatClock(row.ts)}</span>
                        <span className="sv-log-dot" style={{ background: color }} aria-hidden="true" />
                        <span className="sv-log-role" style={{ color: "#6f6a62" }}>
                          {ROLE_LABELS[row.role]}
                        </span>
                        <span className="sv-log-text">
                          {row.text}
                          {row.help && row.help !== row.text ? (
                            <span className="sv-log-help" style={{ display: "block", marginTop: 4, padding: "4px 8px", borderRadius: 6, background: "#FFF4D6", color: "#7A4306", borderLeft: "3px solid #B45309" }}>
                              {row.help}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              <div className="sv-job-tab" role="tabpanel" aria-label="Job Details">
                {currentJob ? (
                  <>
                    <div className="sv-job-tab-head">
                      <span className="sv-job-tab-name">
                        #{jobShortCode(currentJob, Math.max(0, jobs.findIndex((j) => j.id === currentJob.id)))}: {currentJob.name}
                      </span>
                      <span className={`sv-job-status sv-job-status--${jobStatusView(currentJob.status).tone}`}>
                        {jobStatusView(currentJob.status).label}
                      </span>
                    </div>
                    <div className="sv-job-tab-goal">Goal: “{currentJob.goal}”</div>
                    <dl className="sv-job-tab-grid">
                      {currentJob.jobType === "trade" && currentJob.trade ? (
                        <>
                          <div>
                            <dt>Symbol</dt>
                            <dd>{currentJob.trade.symbol}</dd>
                          </div>
                          <div>
                            <dt>Direction</dt>
                            <dd>{tradeDirectionText(currentJob.trade.direction)}</dd>
                          </div>
                          <div>
                            <dt>Lot size</dt>
                            <dd>{currentJob.trade.lotSize.toFixed(2)}</dd>
                          </div>
                          <div>
                            <dt>Stop loss</dt>
                            <dd>{currentJob.trade.stopLoss.toFixed(2)}</dd>
                          </div>
                          <div>
                            <dt>Take profit</dt>
                            <dd>{currentJob.trade.takeProfit.toFixed(2)}</dd>
                          </div>
                          <div>
                            <dt>Max open</dt>
                            <dd>{currentJob.trade.maxOpenTrades}</dd>
                          </div>
                          <div>
                            <dt>Cooldown</dt>
                            <dd>{currentJob.trade.cooldownSeconds}s</dd>
                          </div>
                          <div>
                            <dt>Only if none</dt>
                            <dd>{currentJob.trade.onlyOpenWhenNone ? "On" : "Off"}</dd>
                          </div>
                        </>
                      ) : null}
                      <div>
                        <dt>Runs</dt>
                        <dd>{currentJob.runs ?? 0}</dd>
                      </div>
                      <div>
                        <dt>Agent</dt>
                        <dd>{currentJob.agentId ? customAgents.find((a) => a.id === currentJob.agentId)?.name ?? currentJob.agentId : "Analyst"}</dd>
                      </div>
                      <div>
                        <dt>Wait between runs</dt>
                        <dd>{currentJob.delaySeconds}s</dd>
                      </div>
                      <div>
                        <dt>Stop condition</dt>
                        <dd>{stopConditionText(currentJob)}</dd>
                      </div>
                      <div>
                        <dt>Last run</dt>
                        <dd>{formatDateTime(currentJob.lastRunAt)}</dd>
                      </div>
                      <div>
                        <dt>Next run</dt>
                        <dd>{formatDateTime(currentJob.nextRunAt ?? undefined)}</dd>
                      </div>
                    </dl>
                    <div className="sv-job-tab-result">{currentJob.lastResult || "No result yet."}</div>
                    <TradeJournalPanel job={currentJob} />
                    <JobThreadPanel
                      job={currentJob}
                      agentName={agentNameFor(currentJob)}
                      draft={msgDraft}
                      onDraftChange={setMsgDraft}
                      onSend={(jobId) => void sendJobMessage(jobId)}
                      busy={msgBusy}
                      error={msgError}
                      threadRef={jobThreadRef}
                    />
                  </>
                ) : (
                  <div className="sv-logs-empty">
                    <span>No jobs yet.</span>
                    <button type="button" className="sv-link-btn" onClick={onOpenJobs}>
                      Open Jobs
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* ------------------------------ Right: jobs history --------------------------- */}
        <aside className="sv-simple-card sv-jobs-card" aria-label="Jobs history">
          <div className="sv-jobs-title">JOBS HISTORY</div>
          <div className="sv-jobs-toolbar">
            <div className="sv-seg-tabs sv-seg-tabs--jobs" role="tablist" aria-label="Filter jobs">
              {(["all", "running", "completed"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={jobTab === tab}
                  className={jobTab === tab ? "is-active" : ""}
                  onClick={() => setJobTab(tab)}
                >
                  {tab === "all" ? "All" : tab === "running" ? "Running" : "Completed"}
                </button>
              ))}
            </div>
            <span className="sv-jobs-count" title="Completed jobs / all jobs">
              {completedCount}/{jobs.length}
            </span>
          </div>

          {jobsError ? <div className="sv-jobs-empty">{jobsError}</div> : null}
          {!jobsError && jobsLoaded && jobs.length === 0 ? (
            <div className="sv-jobs-empty">
              <p>No jobs yet.</p>
              <button type="button" className="sv-link-btn" onClick={onOpenJobs}>
                Create a job
              </button>
            </div>
          ) : null}
          {!jobsError && jobs.length > 0 && visibleJobs.length === 0 ? (
            <div className="sv-jobs-empty">No {jobTab === "running" ? "running" : "completed"} jobs.</div>
          ) : null}

          <div className="sv-jobs-list">
            {visibleJobs.map((job) => {
              const status = jobStatusView(job.status);
              const index = jobs.findIndex((item) => item.id === job.id);
              const active = job.status === "running";
              return (
                <div
                  key={job.id}
                  role="button"
                  tabIndex={0}
                  className={`sv-job-card-simple ${active ? "is-active" : ""}`}
                  onClick={() => setSelectedJobId(job.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedJobId(job.id);
                    }
                  }}
                  title={`Open details for ${job.name}`}
                >
                  <div className="sv-job-card-top">
                    <span className="sv-job-card-name">
                      #{jobShortCode(job, index)}: {job.name}
                    </span>
                  </div>
                  {tradeSummaryLine(job) ? <div className="sv-job-card-trade">{tradeSummaryLine(job)}</div> : null}
                  <div className="sv-job-card-bottom">
                    <span className={`sv-job-state sv-job-state--${status.tone}`}>
                      <span className="sv-job-state-dot" aria-hidden="true" />
                      {status.label}
                    </span>
                    <span className="sv-job-card-duration">{jobDuration(job, nowMs)}</span>
                    <button
                      type="button"
                      className="sv-ghost-btn sv-job-card-action"
                      disabled={jobBusy || (!active && killSwitch)}
                      title={!active && killSwitch ? "Kill switch is engaged — reset it first" : active ? `Pause ${job.name}` : `Start ${job.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!active && killSwitch) {
                          flash("Kill switch is engaged — reset the kill switch, then start the job.");
                          return;
                        }
                        void runJobAction(job.id, active ? "pause" : "start");
                      }}
                    >
                      {active ? "Pause" : "▶ Start"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            className="sv-jobs-foot-link"
            onClick={() => {
              setSelectedJobId(null);
              onOpenJobs();
            }}
          >
            <IcoPlus size={12} />
            Manage jobs
          </button>
        </aside>
      </div>

      {selectedJob ? (
        <div className="sv-modal-overlay" onClick={() => setSelectedJobId(null)}>
          <div
            className="sv-modal-card sv-simple-job-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`Job details: ${selectedJob.name}`}
            ref={jobModalRef}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sv-modal-header">
              <div className="sv-modal-title">
                <span>
                  #{jobShortCode(selectedJob, Math.max(0, jobs.findIndex((item) => item.id === selectedJob.id)))}: {selectedJob.name}
                </span>
              </div>
              <button type="button" className="sv-modal-close" onClick={() => setSelectedJobId(null)} aria-label="Close job details">
                ✕
              </button>
            </div>
            <div className="sv-modal-body sv-simple-job-modal-body">
              <div className="sv-job-modal-status-row">
                <span className={`sv-job-status sv-job-status--${jobStatusView(selectedJob.status).tone}`}>
                  {jobStatusView(selectedJob.status).label}
                </span>
                <span className="sv-job-modal-meta">Runs: {selectedJob.runs ?? 0}</span>
                <span className="sv-job-modal-meta">Duration: {jobDuration(selectedJob, nowMs)}</span>
              </div>
              <div className="sv-job-tab-goal">Goal: “{selectedJob.goal}”</div>
              <dl className="sv-job-tab-grid">
                {selectedJob.jobType === "trade" && selectedJob.trade ? (
                  <>
                    <div>
                      <dt>Symbol</dt>
                      <dd>{selectedJob.trade.symbol}</dd>
                    </div>
                    <div>
                      <dt>Direction</dt>
                      <dd>{tradeDirectionText(selectedJob.trade.direction)}</dd>
                    </div>
                    <div>
                      <dt>Lot size</dt>
                      <dd>{selectedJob.trade.lotSize.toFixed(2)}</dd>
                    </div>
                    <div>
                      <dt>Stop loss</dt>
                      <dd>{selectedJob.trade.stopLoss.toFixed(2)}</dd>
                    </div>
                    <div>
                      <dt>Take profit</dt>
                      <dd>{selectedJob.trade.takeProfit.toFixed(2)}</dd>
                    </div>
                    <div>
                      <dt>Max open</dt>
                      <dd>{selectedJob.trade.maxOpenTrades}</dd>
                    </div>
                    <div>
                      <dt>Cooldown</dt>
                      <dd>{selectedJob.trade.cooldownSeconds}s</dd>
                    </div>
                    <div>
                      <dt>Only if none</dt>
                      <dd>{selectedJob.trade.onlyOpenWhenNone ? "On" : "Off"}</dd>
                    </div>
                  </>
                ) : null}
                <div>
                  <dt>Agent</dt>
                  <dd>{agentNameFor(selectedJob)}</dd>
                </div>
                <div>
                  <dt>Wait between runs</dt>
                  <dd>{selectedJob.delaySeconds}s</dd>
                </div>
                <div>
                  <dt>Stop condition</dt>
                  <dd>{stopConditionText(selectedJob)}</dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>{formatDateTime(selectedJob.createdAt)}</dd>
                </div>
                <div>
                  <dt>Last run</dt>
                  <dd>{formatDateTime(selectedJob.lastRunAt)}</dd>
                </div>
                <div>
                  <dt>Next run</dt>
                  <dd>{formatDateTime(selectedJob.nextRunAt ?? undefined)}</dd>
                </div>
              </dl>
              <div className="sv-job-tab-result">{selectedJob.lastResult || "No result yet."}</div>
              <TradeJournalPanel job={selectedJob} />
              <JobThreadPanel
                job={selectedJob}
                agentName={agentNameFor(selectedJob)}
                draft={msgDraft}
                onDraftChange={setMsgDraft}
                onSend={(jobId) => void sendJobMessage(jobId)}
                busy={msgBusy}
                error={msgError}
                threadRef={jobThreadRef}
              />
              <div className="sv-job-modal-actions">
                {onEditJob ? (
                  <button
                    type="button"
                    className="sv-ghost-btn"
                    disabled={jobBusy}
                    onClick={() => {
                      const id = selectedJob.id;
                      setSelectedJobId(null);
                      onEditJob(id);
                    }}
                  >
                    Edit job
                  </button>
                ) : null}
                {selectedJob.status === "running" ? (
                  <button type="button" className="sv-ghost-btn" disabled={jobBusy} onClick={() => void runJobAction(selectedJob.id, "pause")}>
                    Pause job
                  </button>
                ) : (
                  <button type="button" className="sv-ghost-btn" disabled={jobBusy} onClick={() => void runJobAction(selectedJob.id, "start")}>
                    Start job
                  </button>
                )}
                {(selectedJob.status === "running" || selectedJob.status === "paused") ? (
                  <button type="button" className="sv-ghost-btn" disabled={jobBusy} onClick={() => void runJobAction(selectedJob.id, "stop")}>
                    Stop job
                  </button>
                ) : null}
              </div>
            </div>
            <div className="sv-modal-footer">
              <button type="button" className="sv-btn-cancel" onClick={() => setSelectedJobId(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {note ? (
        <div className="sv-simple-toast" role="status">
          {note}
        </div>
      ) : null}
    </div>
  );
}
