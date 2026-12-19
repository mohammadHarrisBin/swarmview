import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentEvent, AgentRole, ChatMessage, ChatSession } from "@swarmview/protocol";
import { AGENT_ROLES, ROLE_COLORS, ROLE_LABELS, summarizeEvent } from "@swarmview/protocol";
import { fetchChats, saveChatApi } from "../lib/api";
import { IconGear, IconPause, IconPlay, IconZap } from "./Icons";

export type { ChatMessage, ChatSession };

export interface ChatPanelProps {
  events: AgentEvent[];
  goal: string;
  onSetGoal: (goal: string) => void;
  onStart: () => void;
  onPause: () => void;
  paused: boolean;
  killSwitch: boolean;
  dryRun: boolean;
  driverMode: "llm" | "heuristic";
  modelName: string | null;
  onOpenSettings: () => void;
  onOpenRoutines: () => void;
}

const QUICK_PROMPTS = [
  "Open WhatsApp and send a message",
  "Open Settings and turn on Wi-Fi",
  "Turn on Dark Theme",
  "Turn on Bluetooth",
  "Open Notes app",
];

const STORAGE_KEY = "swarmview_chat_sessions_v1";
const MAX_SESSIONS = 20;
const MAX_MESSAGES = 120;
const RELEVANT_ACTIONS = new Set(["PROPOSE", "APPROVE", "VETO", "EXECUTE", "GOAL_DONE", "ERROR", "FAIL", "HOLD"]);

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Just now";
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function newSession(): ChatSession {
  const now = new Date().toISOString();
  return { id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title: "New chat", createdAt: now, lastSeq: 0, messages: [] };
}

interface StoredState {
  activeId: string;
  sessions: ChatSession[];
}

function loadLocal(): StoredState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredState>;
      const sessions = Array.isArray(parsed.sessions)
        ? parsed.sessions.filter((s): s is ChatSession => Boolean(s && typeof s.id === "string" && Array.isArray(s.messages)))
        : [];
      if (sessions.length > 0) {
        const activeId = sessions.some((s) => s.id === parsed.activeId) ? (parsed.activeId as string) : sessions[0]!.id;
        return { activeId, sessions };
      }
    }
  } catch {
    // ignore corrupt storage
  }
  const first = newSession();
  return { activeId: first.id, sessions: [first] };
}

function eventToMessage(ev: AgentEvent): ChatMessage {
  // Show which model decided an analyst step, or make a heuristic fallback clear.
  let text = summarizeEvent(ev);
  if (ev.role === "analyst" && (ev.action === "PROPOSE" || ev.action === "HOLD" || ev.action === "GOAL_DONE")) {
    const provider = ev.payload?.provider;
    const model = typeof ev.payload?.model === "string" && ev.payload.model ? ev.payload.model : null;
    if (provider === "heuristic") {
      const reason = typeof ev.payload?.fallbackReason === "string" && ev.payload.fallbackReason ? ` (${ev.payload.fallbackReason})` : "";
      text = `${text} · finished by the built-in heuristic${reason}`;
    } else if (provider === "llm" && model) {
      text = `${text} · ${model}`;
    }
  }
  return {
    id: `ev-${ev.id}`,
    sender: "agent",
    ...(ev.role ? { role: ev.role } : {}),
    text: text.slice(0, 2000),
    action: ev.action,
    ...(ev.targetId ? { targetId: ev.targetId } : {}),
    ...(ev.payload?.text !== undefined ? { inputText: String(ev.payload.text) } : {}),
    ...(Array.isArray(ev.payload?.reasons) ? { reasons: ev.payload.reasons.map(String) } : {}),
    ...(typeof ev.payload?.help === "string" && ev.payload.help.trim() ? { help: ev.payload.help.trim().slice(0, 600) } : {}),
    ts: ev.ts,
  };
}

export function ChatPanel({
  events,
  goal,
  onSetGoal,
  onStart,
  onPause,
  paused,
  killSwitch,
  dryRun,
  driverMode,
  modelName,
  onOpenSettings,
  onOpenRoutines,
}: ChatPanelProps) {
  const [inputText, setInputText] = useState("");
  const [store, setStore] = useState<StoredState>(loadLocal);
  const [agentFilter, setAgentFilter] = useState<"all" | AgentRole>("all");
  const messagesRef = useRef<HTMLDivElement>(null);
  const savedSignaturesRef = useRef<Map<string, string>>(new Map());
  const serverLoadedRef = useRef(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const active = store.sessions.find((s) => s.id === store.activeId) ?? store.sessions[0]!;

  // Load server chat history once; fall back to local cache when offline.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const remote = await fetchChats();
      if (cancelled) return;
      if (remote === null) {
        // Server unreachable: keep the local cache and do not push anything up.
        setSyncError("Server offline — chats are saved on this device only.");
        return;
      }
      serverLoadedRef.current = true;
      setSyncError(null);
      if (remote.length > 0) {
        for (const session of remote) savedSignaturesRef.current.set(session.id, JSON.stringify(session));
        setStore((prev) => {
          const activeId = remote.some((s) => s.id === prev.activeId) ? prev.activeId : remote[0]!.id;
          return { activeId, sessions: remote };
        });
      } else {
        // First run with server storage empty: push existing local sessions up.
        for (const session of store.sessions) {
          if (session.messages.length === 0) continue;
          savedSignaturesRef.current.set(session.id, JSON.stringify(session));
          void saveChatApi(session);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cache to localStorage and persist changed sessions to the server (debounced).
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
      // ignore quota errors
    }
    const timer = window.setTimeout(() => {
      const current = store.sessions.find((s) => s.id === store.activeId);
      if (!current || !serverLoadedRef.current) return;
      if (current.messages.length === 0 && current.title === "New chat") return;
      const signature = JSON.stringify(current);
      if (savedSignaturesRef.current.get(current.id) === signature) return;
      savedSignaturesRef.current.set(current.id, signature);
      void saveChatApi(current).then((saved) => {
        if (saved === null) {
          savedSignaturesRef.current.delete(current.id);
          setSyncError("Server offline — chats are saved on this device only.");
        } else {
          setSyncError(null);
        }
      });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [store]);

  // Keep the agent filter in sync with the selected session's assigned agent.
  useEffect(() => {
    const current = store.sessions.find((s) => s.id === store.activeId);
    const assigned = current?.agentId;
    setAgentFilter(assigned && (AGENT_ROLES as readonly string[]).includes(assigned) ? (assigned as AgentRole) : "all");
  }, [store.activeId, store.sessions]);

  // Append new agent events to the active session so history survives reloads.
  useEffect(() => {
    if (events.length === 0) return;
    setStore((prev) => {
      const current = prev.sessions.find((s) => s.id === prev.activeId);
      if (!current) return prev;
      const known = new Set(current.messages.map((m) => m.id));
      const fresh = events.filter(
        (ev) => ev.seq > current.lastSeq && RELEVANT_ACTIONS.has(ev.action) && !known.has(`ev-${ev.id}`),
      );
      const maxSeq = events.reduce((max, ev) => Math.max(max, ev.seq), current.lastSeq);
      if (fresh.length === 0 && maxSeq === current.lastSeq) return prev;
      const messages = [...current.messages, ...fresh.map(eventToMessage)].slice(-MAX_MESSAGES);
      return {
        ...prev,
        sessions: prev.sessions.map((s) => (s.id === current.id ? { ...s, lastSeq: maxSeq, messages } : s)),
      };
    });
  }, [events]);

  const sendGoal = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const msg: ChatMessage = { id: `u-${Date.now()}`, sender: "user", text: trimmed, ts: new Date().toISOString() };
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((s) =>
        s.id === prev.activeId
          ? {
              ...s,
              title: s.messages.some((m) => m.sender === "user") ? s.title : trimmed.slice(0, 32),
              messages: [...s.messages, msg].slice(-MAX_MESSAGES),
            }
          : s,
      ),
    }));
    onSetGoal(trimmed);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendGoal(inputText);
    setInputText("");
  };

  const handleNewChat = () => {
    const session = newSession();
    setStore((prev) => ({ activeId: session.id, sessions: [session, ...prev.sessions].slice(0, MAX_SESSIONS) }));
    setAgentFilter("all");
  };

  const handleAgentChange = (value: "all" | AgentRole) => {
    setAgentFilter(value);
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((s) => (s.id === prev.activeId ? { ...s, agentId: value } : s)),
    }));
  };

  const visibleMessages = useMemo(
    () => active.messages.filter((m) => m.sender === "user" || agentFilter === "all" || m.role === agentFilter),
    [active.messages, agentFilter],
  );

  // Live typing text from the trailing run of STREAM events. The server sends
  // only the readable "reason" words (never raw JSON); an empty run means the
  // model is still thinking before its first word.
  const streaming = useMemo(() => {
    let text = "";
    let active = false;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!ev || ev.action !== "STREAM") break;
      active = true;
      const delta = ev.payload?.delta;
      if (typeof delta === "string") text = delta + text;
    }
    return { active, text };
  }, [events]);

  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [active.messages.length, goal, store.activeId, streaming.active, streaming.text.length]);

  return (
    <div className="sv-chat-panel">
      {/* Top Header */}
      <div className="sv-chat-header">
        <div className="sv-chat-header-info">
          <div className="sv-chat-title">
            <span className="sv-chat-dot" />
            <span>Swarm Chat</span>
          </div>
          <div className="sv-chat-meta">
            <span className="sv-chat-badge" title={driverMode === "llm" ? (modelName ?? "Active") : "Fast Heuristic"}>
              {driverMode === "llm" ? `LLM: ${modelName ?? "Active"}` : "Fast Heuristic"}
            </span>
            <span className="sv-chat-badge">{dryRun ? "DRY_RUN (Simulated)" : "LIVE ANDROID"}</span>
          </div>
        </div>
        <div className="sv-chat-header-actions">
          <button type="button" className="sv-chat-btn-sec" onClick={onOpenRoutines} title="Routines Library">
            <IconZap width={15} height={15} />
            <span>Routines</span>
          </button>
          <button type="button" className="sv-chat-btn-sec" onClick={onOpenSettings} title="Settings & LLM Keys">
            <IconGear width={15} height={15} />
            <span>Settings</span>
          </button>
        </div>
      </div>

      {/* Session + agent filter row */}
      <div className="sv-chat-session-row">
        <select
          className="sv-chat-session-select"
          value={active.id}
          onChange={(e) => setStore((prev) => ({ ...prev, activeId: e.target.value }))}
          aria-label="Chat session"
        >
          {store.sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <select
          className="sv-chat-session-select"
          value={agentFilter}
          onChange={(e) => handleAgentChange(e.target.value as "all" | AgentRole)}
          aria-label="Filter by agent"
        >
          <option value="all">All agents</option>
          {AGENT_ROLES.map((role) => (
            <option key={role} value={role}>
              {ROLE_LABELS[role]}
            </option>
          ))}
        </select>
        <button type="button" className="sv-chat-new-btn" onClick={handleNewChat} title="Start a new chat session">
          + New
        </button>
      </div>

      {syncError && (
        <div className="sv-chat-sync-note" role="status">
          {syncError}
        </div>
      )}

      {driverMode !== "llm" && (
        <div className="sv-chat-firstrun" role="note">
          <span>No API key saved — add one in Settings to use the LLM; the built-in heuristic works without it.</span>
          <button type="button" className="sv-link-btn" onClick={onOpenSettings}>
            Open Settings
          </button>
        </div>
      )}

      {/* Chat Messages Container */}
      <div className="sv-chat-messages" ref={messagesRef}>
        {/* Welcome / Active Goal card */}
        <div className="sv-chat-goal-card">
          <div className="sv-chat-goal-label">ACTIVE GOAL</div>
          <div className="sv-chat-goal-text">"{goal}"</div>
          <div className="sv-chat-goal-status">
            {killSwitch ? (
              <span className="sv-chat-tag sv-chat-tag--danger">KILL SWITCH ENGAGED</span>
            ) : paused ? (
              <span className="sv-chat-tag sv-chat-tag--warning">PAUSED</span>
            ) : (
              <span className="sv-chat-tag sv-chat-tag--success">AGENT SWARM ACTIVE</span>
            )}
          </div>
        </div>

        {visibleMessages.length === 0 ? (
          <div className="sv-chat-empty">
            <p>No messages yet. Type a task below or pick a routine to start.</p>
          </div>
        ) : null}

        {visibleMessages.map((msg) => {
          if (msg.sender === "user") {
            return (
              <div key={msg.id} className="sv-chat-msg sv-chat-msg--user">
                <div className="sv-chat-msg-avatar sv-chat-msg-avatar--user">You</div>
                <div className="sv-chat-msg-body">
                  <div className="sv-chat-msg-head">
                    <span className="sv-chat-msg-role">You</span>
                    <span className="sv-chat-msg-time">{formatTime(msg.ts)}</span>
                  </div>
                  <div className="sv-chat-msg-content">{msg.text}</div>
                </div>
              </div>
            );
          }
          const role = msg.role ?? "scanner";
          const roleColor = ROLE_COLORS[role] ?? "#0EA5E9";
          const roleLabel = ROLE_LABELS[role] ?? role;
          const isExecute = msg.action === "EXECUTE";
          const isVeto = msg.action === "VETO";
          const isDone = msg.action === "GOAL_DONE";
          return (
            <div
              key={msg.id}
              className={`sv-chat-msg ${isExecute ? "sv-chat-msg--execute" : isVeto ? "sv-chat-msg--veto" : isDone ? "sv-chat-msg--done" : ""}`}
            >
              <div className="sv-chat-msg-avatar" style={{ backgroundColor: `${roleColor}20`, color: roleColor, borderColor: roleColor }}>
                {roleLabel[0]}
              </div>
              <div className="sv-chat-msg-body">
                <div className="sv-chat-msg-head">
                  <span className="sv-chat-msg-role" style={{ color: roleColor }}>
                    {roleLabel}
                  </span>
                  <span className="sv-chat-msg-action">{msg.action}</span>
                  <span className="sv-chat-msg-time">{formatTime(msg.ts)}</span>
                </div>

                <div className="sv-chat-msg-content">{msg.text}</div>

                {msg.targetId && (
                  <div className="sv-chat-msg-target">
                    <span className="sv-chat-pill">
                      Target: <strong>{msg.targetId}</strong>
                    </span>
                    {msg.inputText !== undefined && (
                      <span className="sv-chat-pill sv-chat-pill--text">Input: "{msg.inputText}"</span>
                    )}
                  </div>
                )}

                {msg.help && msg.help !== msg.text && (
                  <div className="sv-chat-msg-help" style={{ marginTop: 6, padding: "6px 8px", borderRadius: 6, background: "#FFF4D6", color: "#7A4306", borderLeft: "3px solid #B45309", fontSize: "0.92em" }}>
                    {msg.help}
                  </div>
                )}

                {msg.reasons && msg.reasons.length > 0 && (
                  <div className="sv-chat-msg-reasons">
                    {msg.reasons.map((r, idx) => (
                      <div key={idx} className="sv-chat-reason-item">
                        • {r}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {streaming.active && (agentFilter === "all" || agentFilter === "analyst") ? (
          <div className="sv-chat-msg sv-chat-msg--streaming" aria-live="polite">
            <div
              className="sv-chat-msg-avatar"
              style={{ backgroundColor: `${ROLE_COLORS.analyst}20`, color: ROLE_COLORS.analyst, borderColor: ROLE_COLORS.analyst }}
            >
              A
            </div>
            <div className="sv-chat-msg-body">
              <div className="sv-chat-msg-head">
                <span className="sv-chat-msg-role" style={{ color: ROLE_COLORS.analyst }}>
                  {ROLE_LABELS.analyst}
                </span>
                <span className="sv-chat-msg-action">{streaming.text ? "TYPING" : "THINKING"}</span>
              </div>
              <div className="sv-chat-msg-content">
                {streaming.text ? (
                  <>
                    {streaming.text}
                    <span className="sv-chat-caret">▍</span>
                  </>
                ) : (
                  <span className="sv-chat-thinking">
                    Thinking
                    <span className="sv-chat-dots" aria-hidden="true">
                      <span>.</span>
                      <span>.</span>
                      <span>.</span>
                    </span>
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Suggested Quick Prompts */}
      <div className="sv-chat-suggestions">
        <span className="sv-chat-sugg-title">Quick Tasks:</span>
        <div className="sv-chat-sugg-chips">
          {QUICK_PROMPTS.map((qp) => (
            <button key={qp} type="button" className="sv-chat-chip" onClick={() => sendGoal(qp)}>
              {qp}
            </button>
          ))}
        </div>
      </div>

      {/* Input Bar */}
      <form className="sv-chat-input-form" onSubmit={handleSubmit}>
        <input
          type="text"
          className="sv-chat-input"
          placeholder="Instruct the swarm (e.g., 'Open WhatsApp and send message hello')..."
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
        />
        <button type="submit" className="sv-chat-send-btn" disabled={!inputText.trim() || killSwitch}>
          Send
        </button>
        {paused ? (
          <button type="button" className="sv-chat-ctrl-btn sv-chat-ctrl-btn--start" onClick={onStart} title="Start Swarm">
            <IconPlay width={16} height={16} />
          </button>
        ) : (
          <button type="button" className="sv-chat-ctrl-btn sv-chat-ctrl-btn--pause" onClick={onPause} title="Pause Swarm">
            <IconPause width={16} height={16} />
          </button>
        )}
      </form>
    </div>
  );
}
