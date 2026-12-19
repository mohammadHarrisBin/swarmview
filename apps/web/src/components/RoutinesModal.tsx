import { useEffect, useState } from "react";
import type { CustomAgent, Routine, RoutineView } from "@swarmview/protocol";
import { deleteRoutineApi, fetchAgents, fetchRoutines, saveRoutineApi } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { IconPlay, IconZap } from "./Icons";

export interface RoutinesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRunRoutine: (routine: Routine) => void;
  /** False when no LLM key is saved; routines still run with the heuristic. */
  llmConfigured?: boolean;
}

const STORAGE_KEY = "swarmview_custom_routines";
const SEEDED_KEY = "swarmview_routines_seeded";

const DEFAULT_ROUTINES: Routine[] = [
  {
    id: "rt-whatsapp",
    name: "Send WhatsApp Message",
    description: "Opens WhatsApp, selects active chat, and sends text.",
    goal: "Open WhatsApp and send a message hello team",
    icon: "💬",
    app: "WhatsApp",
    trigger: "manual",
  },
  {
    id: "rt-wifi-dark",
    name: "Enable Wi-Fi & Dark Mode",
    description: "Navigates Settings to enable Wi-Fi and Dark Theme.",
    goal: "Open Settings, turn on Wi-Fi and turn on dark theme",
    icon: "🌙",
    app: "Settings",
    trigger: "manual",
  },
  {
    id: "rt-bluetooth",
    name: "Toggle Bluetooth",
    description: "Opens Settings and turns on Bluetooth.",
    goal: "Open Settings and turn on Bluetooth",
    icon: "📶",
    app: "Settings",
    trigger: "manual",
  },
  {
    id: "rt-notes",
    name: "Create Quick Note",
    description: "Opens Notes app and writes meeting summary.",
    goal: "Open Notes app and write meeting notes",
    icon: "📝",
    app: "Notes",
    trigger: "manual",
  },
];

const TRIGGER_LABELS: Record<string, string> = {
  manual: "One-click",
  on_start: "On start",
  interval: "Interval",
  daily: "Daily",
};

function triggerSummary(routine: RoutineView): string {
  if (routine.trigger === "interval" && routine.intervalMinutes) return `Every ${routine.intervalMinutes} min`;
  if (routine.trigger === "daily" && routine.dailyAt) return `Daily at ${routine.dailyAt}`;
  return TRIGGER_LABELS[routine.trigger ?? "manual"] ?? "One-click";
}

function formatNextRun(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const now = Date.now();
  const diffMin = Math.round((date.getTime() - now) / 60000);
  const clock = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (diffMin <= 0) return "Due now";
  if (diffMin < 60) return `in ${diffMin} min (${clock})`;
  const sameDay = date.toDateString() === new Date().toDateString();
  if (sameDay) return `today ${clock}`;
  return `${date.toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} ${clock}`;
}

function loadLocalRoutines(): RoutineView[] {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // fallback to defaults
  }
  return DEFAULT_ROUTINES;
}

export function RoutinesModal({ isOpen, onClose, onRunRoutine, llmConfigured }: RoutinesModalProps) {
  const cardRef = useModalA11y<HTMLDivElement>(isOpen, onClose);
  const [routines, setRoutines] = useState<RoutineView[]>(loadLocalRoutines);
  const [agents, setAgents] = useState<CustomAgent[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [newRName, setNewRName] = useState<string>("");
  const [newRDesc, setNewRDesc] = useState<string>("");
  const [newRGoal, setNewRGoal] = useState<string>("");
  const [newRIcon, setNewRIcon] = useState<string>("⚡");
  const [newRAgent, setNewRAgent] = useState<string>("analyst");
  const [newRTrigger, setNewRTrigger] = useState<string>("manual");
  const [newRInterval, setNewRInterval] = useState<string>("15");
  const [newRDailyAt, setNewRDailyAt] = useState<string>("08:00");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  const persistLocal = (list: RoutineView[]) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
      // ignore
    }
  };

  const refresh = async () => {
    const remote = await fetchRoutines();
    if (remote === null) {
      setLoadError("Could not reach the server. Showing routines saved on this device.");
      return;
    }
    setLoadError(null);
    if (remote.length === 0) {
      // First run: seed the sample routines once so the list is not empty.
      let seeded = false;
      try {
        seeded = localStorage.getItem(SEEDED_KEY) === "1";
      } catch {
        seeded = false;
      }
      if (!seeded) {
        let list: RoutineView[] = [];
        for (const routine of DEFAULT_ROUTINES) {
          const saved = await saveRoutineApi(routine);
          if (saved) list = saved;
        }
        try {
          localStorage.setItem(SEEDED_KEY, "1");
        } catch {
          // ignore
        }
        if (list.length > 0) {
          setRoutines(list);
          persistLocal(list);
          return;
        }
      }
    }
    setRoutines(remote);
    persistLocal(remote);
  };

  useEffect(() => {
    if (!isOpen) return;
    void refresh();
    void fetchAgents().then((list) => {
      if (list) setAgents(list);
    });
    const timer = window.setInterval(() => void refresh(), 20_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  if (!isOpen) return null;

  const handleCreateRoutine = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!newRName.trim() || !newRGoal.trim()) {
      setFormError("Routine name and goal are required.");
      return;
    }
    if (newRTrigger === "interval") {
      const minutes = Number(newRInterval);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
        setFormError("Interval must be between 1 and 1440 minutes.");
        return;
      }
    }
    if (newRTrigger === "daily" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(newRDailyAt)) {
      setFormError("Daily time must be HH:MM (24h).");
      return;
    }
    const created: Routine = {
      id: `rt-${Date.now()}`,
      name: newRName.trim(),
      description: newRDesc.trim(),
      goal: newRGoal.trim(),
      icon: newRIcon.trim() || "⚡",
      agentId: newRAgent,
      trigger: newRTrigger,
      ...(newRTrigger === "interval" ? { intervalMinutes: Math.trunc(Number(newRInterval)) } : {}),
      ...(newRTrigger === "daily" ? { dailyAt: newRDailyAt } : {}),
    };
    setSaving(true);
    const remote = await saveRoutineApi(created);
    setSaving(false);
    if (!remote) {
      setFormError("Could not save the routine on the server. Check that the server is running and try again.");
      return;
    }
    setRoutines(remote);
    persistLocal(remote);
    setLoadError(null);
    setNewRName("");
    setNewRDesc("");
    setNewRGoal("");
    setIsCreating(false);
  };

  const handleDeleteRoutine = async (id: string) => {
    const previous = routines;
    const updated = routines.filter((r) => r.id !== id);
    setRoutines(updated);
    persistLocal(updated);
    const remote = await deleteRoutineApi(id);
    if (!remote) {
      setRoutines(previous);
      persistLocal(previous);
      setLoadError("Could not delete the routine on the server. Check that the server is running and try again.");
      return;
    }
    setRoutines(remote);
    persistLocal(remote);
    setLoadError(null);
  };

  const agentLabel = (agentId?: string) => {
    if (!agentId) return "Analyst";
    const custom = agents.find((a) => a.id === agentId);
    if (custom) return custom.name;
    return agentId.charAt(0).toUpperCase() + agentId.slice(1);
  };

  return (
    <div className="sv-modal-overlay" onClick={onClose}>
      <div
        className="sv-modal-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="Custom Automation Routines"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sv-modal-header">
          <div className="sv-modal-title">
            <IconZap width={20} height={20} />
            <span>Custom Automation Routines</span>
          </div>
          <button type="button" className="sv-modal-close" onClick={onClose} aria-label="Close routines">
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="sv-modal-body">
          <div className="sv-routines-top">
            <p className="sv-section-desc">
              Save multi-step flows as one-click routines, run them on start, or schedule them. Scheduled routines run on the server even when no browser is open.
              {llmConfigured === false && (
                <span className="sv-firstrun-inline"> No API key saved — routines still run with the built-in heuristic; add a key in Settings for LLM steps.</span>
              )}
            </p>
            {!isCreating && (
              <button type="button" className="sv-btn-primary" onClick={() => setIsCreating(true)}>
                + Create Routine
              </button>
            )}
          </div>

          {loadError && (
            <p className="sv-panel-error" role="alert">
              {loadError}
            </p>
          )}

          {/* New Routine Form */}
          {isCreating && (
            <form className="sv-routine-form" onSubmit={handleCreateRoutine}>
              <h4 className="sv-form-title">Create New Custom Routine</h4>
              <div className="sv-field-group">
                <label className="sv-field-label">Routine Name</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. Morning App Cleanup"
                  value={newRName}
                  onChange={(e) => setNewRName(e.target.value)}
                  required
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Goal / Prompt Instructions</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. Open WhatsApp and message John hello"
                  value={newRGoal}
                  onChange={(e) => setNewRGoal(e.target.value)}
                  required
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Description (Optional)</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="Short description..."
                  value={newRDesc}
                  onChange={(e) => setNewRDesc(e.target.value)}
                />
              </div>
              <div className="sv-field-row">
                <div className="sv-field-group">
                  <label className="sv-field-label">Assign to Agent</label>
                  <select className="sv-input-text" value={newRAgent} onChange={(e) => setNewRAgent(e.target.value)}>
                    <option value="analyst">Analyst</option>
                    <option value="scanner">Scanner</option>
                    <option value="risk">Risk</option>
                    <option value="executor">Executor</option>
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sv-field-group">
                  <label className="sv-field-label">Trigger</label>
                  <select className="sv-input-text" value={newRTrigger} onChange={(e) => setNewRTrigger(e.target.value)}>
                    <option value="manual">One-click run</option>
                    <option value="on_start">On automation start</option>
                    <option value="interval">Every N minutes</option>
                    <option value="daily">Daily at a time</option>
                  </select>
                </div>
              </div>
              {newRTrigger === "interval" && (
                <div className="sv-field-group">
                  <label className="sv-field-label">Every N minutes (1–1440)</label>
                  <input
                    type="number"
                    className="sv-input-text"
                    min={1}
                    max={1440}
                    value={newRInterval}
                    onChange={(e) => setNewRInterval(e.target.value)}
                  />
                </div>
              )}
              {newRTrigger === "daily" && (
                <div className="sv-field-group">
                  <label className="sv-field-label">Daily time (server local, 24h)</label>
                  <input
                    type="time"
                    className="sv-input-text"
                    value={newRDailyAt}
                    onChange={(e) => setNewRDailyAt(e.target.value)}
                  />
                </div>
              )}
              {formError && (
                <p className="sv-panel-error" role="alert">
                  {formError}
                </p>
              )}
              <div className="sv-form-actions">
                <button type="button" className="sv-btn-cancel" onClick={() => setIsCreating(false)}>
                  Cancel
                </button>
                <button type="submit" className="sv-btn-primary" disabled={saving}>
                  {saving ? "Saving…" : "Save Routine"}
                </button>
              </div>
            </form>
          )}

          {/* Routines Grid */}
          {routines.length === 0 ? (
            <div className="sv-empty-state">
              <p>No routines yet.</p>
              <p className="sv-empty-hint">Create a routine to run it with one click, on start, or on a schedule.</p>
            </div>
          ) : (
            <div className="sv-routines-grid">
              {routines.map((rt) => (
                <div key={rt.id} className="sv-routine-card">
                  <div className="sv-routine-icon">{rt.icon || "⚡"}</div>
                  <div className="sv-routine-info">
                    <div className="sv-routine-name">{rt.name}</div>
                    <div className="sv-routine-desc">{rt.description || rt.goal}</div>
                    <div className="sv-routine-meta">
                      <span className="sv-routine-badge">{triggerSummary(rt)}</span>
                      <span className="sv-routine-badge">{agentLabel(rt.agentId)}</span>
                      {rt.trigger === "interval" || rt.trigger === "daily" ? (
                        <span className="sv-routine-next">Next run: {formatNextRun(rt.nextRunAt)}</span>
                      ) : null}
                    </div>
                    <div className="sv-routine-goal">Goal: "{rt.goal}"</div>
                  </div>
                  <div className="sv-routine-actions">
                    <button
                      type="button"
                      className="sv-routine-run-btn"
                      onClick={() => {
                        onRunRoutine(rt);
                        onClose();
                      }}
                    >
                      <IconPlay width={14} height={14} />
                      <span>Run</span>
                    </button>
                    <button
                      type="button"
                      className="sv-routine-del-btn"
                      onClick={() => void handleDeleteRoutine(rt.id)}
                      title="Delete Routine"
                      aria-label={`Delete routine ${rt.name}`}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="sv-modal-footer">
          <button type="button" className="sv-btn-cancel" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
