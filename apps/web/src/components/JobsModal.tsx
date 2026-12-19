import { useEffect, useRef, useState } from "react";
import {
  TRADE_JOB_DEFAULTS,
  type CustomAgent,
  type Job,
  type JobStopType,
  type JobType,
  type TradeDirection,
} from "@swarmview/protocol";
import { deleteJobApi, fetchAgents, fetchJobs, jobActionApi, saveJobApi, updateJobApi } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { IconPlay, IconZap } from "./Icons";

export interface JobsModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** False when no LLM key is saved; jobs still run with the heuristic. */
  llmConfigured?: boolean;
  /** When set and the list is loaded, open the edit form for this job. */
  initialEditJobId?: string | null;
}

const GOAL_MAX_LENGTH = 2000;

const STOP_LABELS: Record<JobStopType, string> = {
  never: "Never",
  duration: "After a set duration",
  until: "At a set date/time",
  when_done: "When the goal reports done",
};

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Value for <input type="datetime-local">, in local time. */
function toLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatClock(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDuration(seconds: number | undefined): string {
  const safe = Math.max(0, Math.round(seconds ?? 60));
  if (safe % 3600 === 0) return `${safe / 3600} h`;
  if (safe % 60 === 0) return `${safe / 60} min`;
  return `${safe} s`;
}

function stopSummary(job: Job): string {
  if (job.stopType === "never") return "Stop: Never — runs until stopped or kill switch";
  if (job.stopType === "duration") return `Stop: after ${formatDuration(job.durationSeconds)}`;
  if (job.stopType === "until") {
    const date = job.stopAt ? new Date(job.stopAt) : null;
    const text =
      date && !Number.isNaN(date.getTime())
        ? date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
        : "a set date/time";
    return `Stop: at ${text}`;
  }
  return "Stop: when the goal reports done";
}

function statusLabel(job: Job, nowMs: number): { text: string; tone: string } {
  const status = job.status ?? "paused";
  if (status === "running") {
    const nextMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
    if (Number.isFinite(nextMs) && nextMs > nowMs) {
      const seconds = Math.max(1, Math.ceil((nextMs - nowMs) / 1000));
      return { text: `Waiting ${seconds}s`, tone: "waiting" };
    }
    return { text: "Running", tone: "running" };
  }
  if (status === "finished") return { text: "Finished", tone: "finished" };
  if (status === "stopped") return { text: "Stopped", tone: "stopped" };
  return { text: "Paused", tone: "paused" };
}

function directionText(direction: TradeDirection): string {
  return direction === "buy" ? "Buy" : direction === "sell" ? "Sell" : "Both";
}

function tradeBadges(job: Job): Array<{ label: string; value: string }> {
  if (job.jobType !== "trade" || !job.trade) return [];
  const t = job.trade;
  return [
    { label: "Symbol", value: t.symbol },
    { label: "Direction", value: directionText(t.direction) },
    { label: "Lot", value: t.lotSize.toFixed(2) },
    { label: "SL", value: t.stopLoss.toFixed(2) },
    { label: "TP", value: t.takeProfit.toFixed(2) },
    { label: "Max open", value: String(t.maxOpenTrades) },
    { label: "Cooldown", value: `${t.cooldownSeconds}s` },
    { label: "Only if none", value: t.onlyOpenWhenNone ? "On" : "Off" },
    ...(t.maxTradesPerDay !== undefined ? [{ label: "Max/day", value: String(t.maxTradesPerDay) }] : []),
    ...(t.maxDailyLoss !== undefined ? [{ label: "Max daily loss", value: `$${t.maxDailyLoss.toFixed(2)}` }] : []),
    ...(t.closeOpenPositions ? [{ label: "Close first", value: "On" }] : []),
  ];
}

interface FormState {
  name: string;
  goal: string;
  jobType: JobType;
  agentId: string;
  delaySeconds: string;
  stopType: JobStopType;
  duration: string;
  durationUnit: "minutes" | "hours";
  stopAt: string;
  app: string;
  symbol: string;
  direction: TradeDirection;
  lotSize: string;
  stopLoss: string;
  takeProfit: string;
  maxOpenTrades: string;
  cooldownSeconds: string;
  onlyOpenWhenNone: boolean;
  maxTradesPerDay: string;
  maxDailyLoss: string;
  closeOpenPositions: boolean;
}

function blankForm(): FormState {
  const d = TRADE_JOB_DEFAULTS;
  return {
    name: "",
    goal: "",
    jobType: "goal",
    agentId: "analyst",
    delaySeconds: "30",
    stopType: "never",
    duration: "30",
    durationUnit: "minutes",
    stopAt: toLocalInput(new Date(Date.now() + 60 * 60 * 1000)),
    app: d.app,
    symbol: d.symbol,
    direction: d.direction,
    lotSize: String(d.lotSize),
    stopLoss: String(d.stopLoss),
    takeProfit: String(d.takeProfit),
    maxOpenTrades: String(d.maxOpenTrades),
    cooldownSeconds: String(d.cooldownSeconds),
    onlyOpenWhenNone: d.onlyOpenWhenNone,
    maxTradesPerDay: "",
    maxDailyLoss: "",
    closeOpenPositions: false,
  };
}

function formFromJob(job: Job): FormState {
  const d = TRADE_JOB_DEFAULTS;
  const trade = job.trade;
  return {
    name: job.name,
    goal: job.goal,
    jobType: job.jobType ?? "goal",
    agentId: job.agentId ?? "analyst",
    delaySeconds: String(job.delaySeconds),
    stopType: job.stopType,
    duration: job.stopType === "duration" ? String(Math.max(1, Math.round((job.durationSeconds ?? 60) / 60))) : "30",
    durationUnit: "minutes",
    stopAt: job.stopAt ? toLocalInput(new Date(job.stopAt)) : toLocalInput(new Date(Date.now() + 60 * 60 * 1000)),
    app: trade?.app ?? d.app,
    symbol: trade?.symbol ?? d.symbol,
    direction: trade?.direction ?? d.direction,
    lotSize: String(trade?.lotSize ?? d.lotSize),
    stopLoss: String(trade?.stopLoss ?? d.stopLoss),
    takeProfit: String(trade?.takeProfit ?? d.takeProfit),
    maxOpenTrades: String(trade?.maxOpenTrades ?? d.maxOpenTrades),
    cooldownSeconds: String(trade?.cooldownSeconds ?? d.cooldownSeconds),
    onlyOpenWhenNone: trade?.onlyOpenWhenNone ?? d.onlyOpenWhenNone,
    maxTradesPerDay: trade?.maxTradesPerDay !== undefined ? String(trade.maxTradesPerDay) : "",
    maxDailyLoss: trade?.maxDailyLoss !== undefined ? String(trade.maxDailyLoss) : "",
    closeOpenPositions: trade?.closeOpenPositions ?? false,
  };
}

function fieldLabel(field: string): string {
  const map: Record<string, string> = {
    name: "Job name",
    goal: "Goal",
    delaySeconds: "Wait between runs",
    durationSeconds: "Duration",
    stopAt: "Stop time",
    stopType: "Stop condition",
    jobType: "Job type",
    "trade.app": "App",
    "trade.symbol": "Symbol",
    "trade.direction": "Direction",
    "trade.lotSize": "Lot size",
    "trade.stopLoss": "Stop loss",
    "trade.takeProfit": "Take profit",
    "trade.maxOpenTrades": "Max open trades",
    "trade.cooldownSeconds": "Cooldown",
    "trade.onlyOpenWhenNone": "Only open when none",
    "trade.maxTradesPerDay": "Max trades per day",
    "trade.maxDailyLoss": "Max daily loss",
    "trade.closeOpenPositions": "Close open positions first",
  };
  return map[field] ?? field;
}

export function JobsModal({ isOpen, onClose, llmConfigured, initialEditJobId }: JobsModalProps) {
  const cardRef = useModalA11y<HTMLDivElement>(isOpen, onClose);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [agents, setAgents] = useState<CustomAgent[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(Date.now());

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(() => blankForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  /** "run" = Create & Run (default primary action); "paused" = Save paused. */
  const submitModeRef = useRef<"run" | "paused">("run");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = async () => {
    const remote = await fetchJobs();
    if (remote === null) {
      setLoadError("Could not reach the server. The jobs list is not available right now.");
      return;
    }
    setLoadError(null);
    setJobs(remote);
  };

  useEffect(() => {
    if (!isOpen) return;
    void refresh();
    void fetchAgents().then((list) => {
      if (list) setAgents(list);
    });
    const poll = window.setInterval(() => {
      setNowMs(Date.now());
      void refresh();
    }, 1000);
    return () => window.clearInterval(poll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Reset the form when the modal closes.
  useEffect(() => {
    if (isOpen) return;
    setIsFormOpen(false);
    setEditingId(null);
    setFormError(null);
    setFieldErrors({});
  }, [isOpen]);

  const openEdit = (job: Job) => {
    setEditingId(job.id);
    setForm(formFromJob(job));
    setFormError(null);
    setFieldErrors({});
    setIsFormOpen(true);
  };

  // Deep-link "Edit job" from Simple mode: prefills the same form once jobs load.
  useEffect(() => {
    if (!isOpen || !initialEditJobId) return;
    if (editingId === initialEditJobId && isFormOpen) return;
    const found = jobs.find((job) => job.id === initialEditJobId);
    if (found) openEdit(found);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialEditJobId, jobs]);

  if (!isOpen) return null;

  const startCreate = () => {
    setEditingId(null);
    setForm(blankForm());
    setFormError(null);
    setFieldErrors({});
    setIsFormOpen(true);
  };

  const closeForm = () => {
    setIsFormOpen(false);
    setEditingId(null);
    setFormError(null);
    setFieldErrors({});
  };

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      const next = { ...prev };
      for (const field of Object.keys(next)) {
        if (field === key || field.endsWith(`.${key}`)) delete next[field];
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFieldErrors({});

    const errors: Record<string, string> = {};
    if (!form.name.trim() && form.jobType !== "trade") errors.name = "Job name is required.";
    else if (form.name.trim().length > 80) errors.name = "Job name must be 80 characters or fewer.";
    if (form.jobType === "goal") {
      if (!form.goal.trim()) errors.goal = "Goal is required for Goal jobs.";
      else if (form.goal.trim().length > GOAL_MAX_LENGTH) errors.goal = `Goal must be ${GOAL_MAX_LENGTH} characters or fewer.`;
    }
    const delay = Number(form.delaySeconds);
    if (!Number.isFinite(delay) || !Number.isInteger(delay) || delay < 5 || delay > 86400) {
      errors.delaySeconds = "Wait must be a whole number of seconds between 5 and 86400 (at least 5 s).";
    }
    let durationSeconds: number | undefined;
    if (form.stopType === "duration") {
      const value = Number(form.duration);
      if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
        errors.durationSeconds = "Duration must be a whole number greater than 0.";
      } else {
        durationSeconds = form.durationUnit === "hours" ? value * 3600 : value * 60;
        if (durationSeconds > 2_592_000) errors.durationSeconds = "Duration is too long. Use 30 days or less.";
      }
    }
    let stopAtIso: string | undefined;
    if (form.stopType === "until") {
      const parsed = new Date(form.stopAt);
      if (!form.stopAt || Number.isNaN(parsed.getTime())) {
        errors.stopAt = "Pick a date and time for the stop time.";
      } else if (parsed.getTime() <= Date.now()) {
        errors.stopAt = "The stop time must be in the future.";
      } else {
        stopAtIso = parsed.toISOString();
      }
    }
    let trade: Job["trade"];
    if (form.jobType === "trade") {
      const lot = Number(form.lotSize);
      const sl = Number(form.stopLoss);
      const tp = Number(form.takeProfit);
      const maxOpen = Number(form.maxOpenTrades);
      const cooldown = Number(form.cooldownSeconds);
      if (!form.app.trim()) errors["trade.app"] = "App name is required.";
      if (!form.symbol.trim()) errors["trade.symbol"] = "Symbol is required.";
      if (!Number.isFinite(lot) || lot < 0.01 || lot > 100) errors["trade.lotSize"] = "Lot size must be between 0.01 and 100.";
      if (!Number.isFinite(sl) || sl < 0 || sl > 100000) errors["trade.stopLoss"] = "Stop loss must be 0 or more.";
      if (!Number.isFinite(tp) || tp < 0 || tp > 100000) errors["trade.takeProfit"] = "Take profit must be 0 or more.";
      if (!Number.isFinite(maxOpen) || !Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 100) {
        errors["trade.maxOpenTrades"] = "Max open trades must be a whole number from 1 to 100.";
      }
      if (!Number.isFinite(cooldown) || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 86400) {
        errors["trade.cooldownSeconds"] = "Cooldown must be a whole number of seconds from 0 to 86400.";
      }
      let maxTradesPerDay: number | undefined;
      if (form.maxTradesPerDay.trim() !== "") {
        const value = Number(form.maxTradesPerDay);
        if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 1000) {
          errors["trade.maxTradesPerDay"] = "Max trades per day must be a whole number from 1 to 1000 (or leave blank for no cap).";
        } else {
          maxTradesPerDay = value;
        }
      }
      let maxDailyLoss: number | undefined;
      if (form.maxDailyLoss.trim() !== "") {
        const value = Number(form.maxDailyLoss);
        if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
          errors["trade.maxDailyLoss"] = "Max daily loss must be 0 or more (or leave blank for no cap).";
        } else {
          maxDailyLoss = value;
        }
      }
      trade = {
        app: form.app.trim(),
        symbol: form.symbol.trim().toUpperCase(),
        direction: form.direction,
        lotSize: lot,
        stopLoss: sl,
        takeProfit: tp,
        maxOpenTrades: maxOpen,
        cooldownSeconds: cooldown,
        onlyOpenWhenNone: form.onlyOpenWhenNone,
        ...(maxTradesPerDay !== undefined ? { maxTradesPerDay } : {}),
        ...(maxDailyLoss !== undefined ? { maxDailyLoss } : {}),
        ...(form.closeOpenPositions ? { closeOpenPositions: true } : {}),
      };
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setFormError("Could not save the job. Fix the fields marked below.");
      return;
    }

    const runAfterSave = submitModeRef.current !== "paused";
    submitModeRef.current = "run";
    const tradeSymbol = form.symbol.trim().toUpperCase() || "XAUUSD";
    const payload: Job = {
      id: editingId ?? `job-${Date.now()}`,
      name: form.name.trim() || (form.jobType === "trade" ? `MT5 ${tradeSymbol} Trade` : form.name.trim()),
      ...(!editingId ? { status: runAfterSave ? ("running" as const) : ("paused" as const) } : {}),
      goal: form.jobType === "trade" ? (form.goal.trim() || `Trade ${trade?.symbol ?? "XAUUSD"} on ${trade?.app ?? "MetaTrader 5"}`) : form.goal.trim(),
      jobType: form.jobType,
      ...(trade ? { trade } : {}),
      agentId: form.agentId,
      delaySeconds: delay,
      stopType: form.stopType,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(stopAtIso ? { stopAt: stopAtIso } : {}),
    };
    setSaving(true);
    const result = editingId ? await updateJobApi(editingId, payload, "PATCH") : await saveJobApi(payload);
    setSaving(false);
    if (!result.ok || !result.jobs) {
      if (result.network) {
        setFormError(result.message ?? "Could not reach the server. Check that the server is running and try again.");
      } else {
        const mapped: Record<string, string> = {};
        for (const item of result.fields ?? []) mapped[item.field] = item.message;
        setFieldErrors(mapped);
        const detail =
          result.message ??
          result.error ??
          "The server rejected the job.";
        setFormError(
          Object.keys(mapped).length > 0
            ? Object.entries(mapped)
                .map(([field, message]) => `${fieldLabel(field)}: ${message}`)
                .join(" · ")
            : detail,
        );
      }
      return;
    }
    setJobs(result.jobs);
    setLoadError(null);
    closeForm();
  };

  const runAction = async (id: string, action: "start" | "pause" | "stop") => {
    setBusyId(id);
    const remote = await jobActionApi(id, action);
    setBusyId(null);
    if (!remote) {
      setLoadError("Could not update the job on the server. Check that the server is running and try again.");
      return;
    }
    setLoadError(null);
    setJobs(remote);
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    const remote = await deleteJobApi(id);
    setBusyId(null);
    if (!remote) {
      setLoadError("Could not delete the job on the server. Check that the server is running and try again.");
      return;
    }
    setLoadError(null);
    setJobs(remote);
  };

  const agentLabel = (agentId?: string) => {
    if (!agentId) return "Analyst";
    const custom = agents.find((a) => a.id === agentId);
    if (custom) return custom.name;
    return agentId.charAt(0).toUpperCase() + agentId.slice(1);
  };

  const fieldError = (field: string) =>
    fieldErrors[field] ? (
      <p className="sv-field-error" role="alert">
        {fieldErrors[field]}
      </p>
    ) : null;

  return (
    <div className="sv-modal-overlay" onClick={onClose}>
      <div
        className="sv-modal-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="Persistent Jobs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sv-modal-header">
          <div className="sv-modal-title">
            <IconZap width={20} height={20} />
            <span>Persistent Jobs</span>
          </div>
          <button type="button" className="sv-modal-close" onClick={onClose} aria-label="Close jobs">
            ✕
          </button>
        </div>

        <div className="sv-modal-body">
          <div className="sv-routines-top">
            <p className="sv-section-desc">
              A job repeats on the server until its stop condition is met or you stop it. Each run goes through the same agents, risk checks and DRY_RUN rules as a normal goal. Use a{" "}
              <strong>Trade on phone</strong> job for MetaTrader 5; each job keeps its own conversation thread in Job Details.
              {llmConfigured === false && (
                <span className="sv-firstrun-inline"> No API key saved — jobs still run with the built-in heuristic; add a key in Settings for LLM steps.</span>
              )}
            </p>
            {!isFormOpen && (
              <button type="button" className="sv-btn-primary" onClick={startCreate}>
                + Create Job
              </button>
            )}
          </div>

          {loadError && (
            <p className="sv-panel-error" role="alert">
              {loadError}
            </p>
          )}

          {isFormOpen && (
            <form className="sv-routine-form sv-job-form" onSubmit={handleSubmit} noValidate>
              <h4 className="sv-form-title">{editingId ? "Edit Persistent Job" : "Create Persistent Job"}</h4>

              <div className="sv-field-group">
                <label className="sv-field-label">Job type</label>
                <select
                  className="sv-input-text"
                  value={form.jobType}
                  onChange={(e) => update("jobType", e.target.value === "trade" ? "trade" : "goal")}
                >
                  <option value="goal">Goal — free-text goal (current job)</option>
                  <option value="trade">Trade on phone (MetaTrader)</option>
                </select>
                {fieldError("jobType")}
              </div>

              <div className="sv-field-group">
                <label className="sv-field-label">Job Name</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder={form.jobType === "trade" ? "e.g. Gold buy 0.01" : "e.g. Keep Wi-Fi on"}
                  value={form.name}
                  onChange={(e) => update("name", e.target.value)}
                  maxLength={80}
                />
                {fieldError("name")}
              </div>

              {form.jobType === "goal" ? (
                <div className="sv-field-group">
                  <label className="sv-field-label">
                    Goal <span className="sv-field-hint">({form.goal.trim().length} / {GOAL_MAX_LENGTH})</span>
                  </label>
                  <textarea
                    className="sv-input-text sv-job-goal-input"
                    rows={3}
                    placeholder="e.g. Open Settings and turn on Wi-Fi"
                    value={form.goal}
                    onChange={(e) => update("goal", e.target.value)}
                    maxLength={GOAL_MAX_LENGTH}
                  />
                  {fieldError("goal")}
                </div>
              ) : (
                <div className="sv-trade-box">
                  <div className="sv-trade-warning" role="note">
                    Demo account warning: use a MetaTrader demo account. SwarmView reads the screen and taps the order ticket; it cannot guarantee fills or prices. Every tap still goes through DRY_RUN, risk checks, the executor lock and the kill switch.
                  </div>
                  <div className="sv-field-row">
                    <div className="sv-field-group">
                      <label className="sv-field-label">App</label>
                      <input
                        type="text"
                        className="sv-input-text"
                        value={form.app}
                        onChange={(e) => update("app", e.target.value)}
                      />
                      {fieldError("trade.app")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Symbol</label>
                      <input
                        type="text"
                        className="sv-input-text"
                        placeholder="XAUUSD"
                        value={form.symbol}
                        onChange={(e) => update("symbol", e.target.value)}
                      />
                      {fieldError("trade.symbol")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Direction</label>
                      <select
                        className="sv-input-text"
                        value={form.direction}
                        onChange={(e) => update("direction", e.target.value as TradeDirection)}
                      >
                        <option value="buy">Buy</option>
                        <option value="sell">Sell</option>
                        <option value="both">Both</option>
                      </select>
                      {fieldError("trade.direction")}
                    </div>
                  </div>
                  <div className="sv-field-row">
                    <div className="sv-field-group">
                      <label className="sv-field-label">Lot size</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={0.01}
                        max={100}
                        step={0.01}
                        value={form.lotSize}
                        onChange={(e) => update("lotSize", e.target.value)}
                      />
                      {fieldError("trade.lotSize")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Stop loss ($ risk · 0 = off)</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={0}
                        step={0.01}
                        value={form.stopLoss}
                        onChange={(e) => update("stopLoss", e.target.value)}
                      />
                      {fieldError("trade.stopLoss")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Take profit ($ reward · 0 = off)</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={0}
                        step={0.01}
                        value={form.takeProfit}
                        onChange={(e) => update("takeProfit", e.target.value)}
                      />
                      {fieldError("trade.takeProfit")}
                    </div>
                  </div>
                  <div className="sv-field-row">
                    <div className="sv-field-group">
                      <label className="sv-field-label">Max open trades</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={1}
                        max={100}
                        step={1}
                        value={form.maxOpenTrades}
                        onChange={(e) => update("maxOpenTrades", e.target.value)}
                      />
                      {fieldError("trade.maxOpenTrades")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Cooldown between trades (seconds)</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={0}
                        max={86400}
                        step={1}
                        value={form.cooldownSeconds}
                        onChange={(e) => update("cooldownSeconds", e.target.value)}
                      />
                      {fieldError("trade.cooldownSeconds")}
                    </div>
                    <div className="sv-field-group sv-field-check">
                      <label className="sv-check-label">
                        <input
                          type="checkbox"
                          checked={form.onlyOpenWhenNone}
                          onChange={(e) => update("onlyOpenWhenNone", e.target.checked)}
                        />
                        Only open a trade when no trade is open
                      </label>
                      {fieldError("trade.onlyOpenWhenNone")}
                    </div>
                  </div>
                  <div className="sv-field-row">
                    <div className="sv-field-group">
                      <label className="sv-field-label">Max trades per day (optional)</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={1}
                        max={1000}
                        step={1}
                        placeholder="No cap"
                        value={form.maxTradesPerDay}
                        onChange={(e) => update("maxTradesPerDay", e.target.value)}
                      />
                      {fieldError("trade.maxTradesPerDay")}
                    </div>
                    <div className="sv-field-group">
                      <label className="sv-field-label">Max daily loss $ (optional)</label>
                      <input
                        type="number"
                        className="sv-input-text"
                        min={0}
                        step={0.01}
                        placeholder="No cap"
                        value={form.maxDailyLoss}
                        onChange={(e) => update("maxDailyLoss", e.target.value)}
                      />
                      {fieldError("trade.maxDailyLoss")}
                    </div>
                    <div className="sv-field-group sv-field-check">
                      <label className="sv-check-label">
                        <input
                          type="checkbox"
                          checked={form.closeOpenPositions}
                          onChange={(e) => update("closeOpenPositions", e.target.checked)}
                        />
                        Close an open position first
                      </label>
                      {fieldError("trade.closeOpenPositions")}
                    </div>
                  </div>
                  <p className="sv-panel-help sv-panel-help--dim">
                    Safety caps: when a daily cap is reached the job pauses and says why. The kill switch and risk checks still run on every tap.
                  </p>
                  <p className="sv-panel-help sv-panel-help--dim">
                    Each run: read the screen, check open {form.symbol.trim().toUpperCase() || "XAUUSD"} positions, skip if at the limit, then fill Volume, Stop Loss and Take Profit, tap {form.direction === "sell" ? "Sell" : form.direction === "buy" ? "Buy" : "Buy or Sell"} and confirm.
                  </p>
                </div>
              )}

              <div className="sv-field-row">
                <div className="sv-field-group">
                  <label className="sv-field-label">Assign to Agent</label>
                  <select className="sv-input-text" value={form.agentId} onChange={(e) => update("agentId", e.target.value)}>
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
                  <label className="sv-field-label">Wait between runs (seconds, min 5)</label>
                  <input
                    type="number"
                    className="sv-input-text"
                    min={5}
                    max={86400}
                    step={1}
                    value={form.delaySeconds}
                    onChange={(e) => update("delaySeconds", e.target.value)}
                  />
                  {fieldError("delaySeconds")}
                </div>
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Stop condition</label>
                <select className="sv-input-text" value={form.stopType} onChange={(e) => update("stopType", e.target.value as JobStopType)}>
                  <option value="never">Never — runs until you stop it or the kill switch fires</option>
                  <option value="duration">After a set duration</option>
                  <option value="until">At a set date/time</option>
                  <option value="when_done">When the goal reports done</option>
                </select>
                <p className="sv-panel-help sv-panel-help--dim">Current choice: {STOP_LABELS[form.stopType]}</p>
                {fieldError("stopType")}
              </div>
              {form.stopType === "duration" && (
                <div className="sv-field-row">
                  <div className="sv-field-group">
                    <label className="sv-field-label">Duration</label>
                    <input
                      type="number"
                      className="sv-input-text"
                      min={1}
                      step={1}
                      value={form.duration}
                      onChange={(e) => update("duration", e.target.value)}
                    />
                    {fieldError("durationSeconds")}
                  </div>
                  <div className="sv-field-group">
                    <label className="sv-field-label">Unit</label>
                    <select
                      className="sv-input-text"
                      value={form.durationUnit}
                      onChange={(e) => update("durationUnit", e.target.value === "hours" ? "hours" : "minutes")}
                    >
                      <option value="minutes">Minutes</option>
                      <option value="hours">Hours</option>
                    </select>
                  </div>
                </div>
              )}
              {form.stopType === "until" && (
                <div className="sv-field-group">
                  <label className="sv-field-label">Stop at (your local time)</label>
                  <input
                    type="datetime-local"
                    className="sv-input-text"
                    value={form.stopAt}
                    onChange={(e) => update("stopAt", e.target.value)}
                  />
                  {fieldError("stopAt")}
                </div>
              )}

              {formError && (
                <p className="sv-panel-error" role="alert">
                  {formError}
                </p>
              )}
              <div className="sv-form-actions">
                <button type="button" className="sv-btn-cancel" onClick={closeForm}>
                  Cancel
                </button>
                {!editingId ? (
                  <button
                    type="submit"
                    className="sv-btn-cancel"
                    disabled={saving}
                    onClick={() => {
                      submitModeRef.current = "paused";
                    }}
                  >
                    Save paused
                  </button>
                ) : null}
                <button
                  type="submit"
                  className="sv-btn-primary"
                  disabled={saving}
                  onClick={() => {
                    submitModeRef.current = "run";
                  }}
                >
                  {saving ? "Saving…" : editingId ? "Save Changes" : "Create & Run"}
                </button>
              </div>
            </form>
          )}

          {jobs.length === 0 ? (
            <div className="sv-empty-state">
              <p>No jobs yet.</p>
              <p className="sv-empty-hint">Create a job to repeat a goal or trade on MetaTrader 5, with a stop condition of Never or a set time.</p>
            </div>
          ) : (
            <div className="sv-jobs-list">
              {jobs.map((job) => {
                const status = statusLabel(job, nowMs);
                const statusNow = job.status ?? "paused";
                const busy = busyId === job.id;
                const nextMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
                const waiting = statusNow === "running" && Number.isFinite(nextMs) && nextMs > nowMs;
                const badges = tradeBadges(job);
                return (
                  <div key={job.id} className="sv-job-card">
                    <div className="sv-job-head">
                      <div className="sv-job-title">
                        <span className="sv-job-name">{job.name}</span>
                        {job.jobType === "trade" ? <span className="sv-job-type-badge">Trade</span> : null}
                        <span className={`sv-job-status sv-job-status--${status.tone}`}>{status.text}</span>
                      </div>
                      <div className="sv-job-actions">
                        <button type="button" className="sv-ghost-btn sv-job-btn" disabled={busy} onClick={() => openEdit(job)}>
                          Edit
                        </button>
                        {statusNow === "running" && (
                          <button type="button" className="sv-ghost-btn sv-job-btn" disabled={busy} onClick={() => void runAction(job.id, "pause")}>
                            Pause
                          </button>
                        )}
                        {statusNow !== "running" && (
                          <button type="button" className="sv-ghost-btn sv-job-btn" disabled={busy} onClick={() => void runAction(job.id, "start")}>
                            <IconPlay width={12} height={12} /> Start
                          </button>
                        )}
                        {(statusNow === "running" || statusNow === "paused") && (
                          <button type="button" className="sv-ghost-btn sv-job-btn" disabled={busy} onClick={() => void runAction(job.id, "stop")}>
                            Stop
                          </button>
                        )}
                        <button
                          type="button"
                          className="sv-routine-del-btn"
                          disabled={busy}
                          onClick={() => void handleDelete(job.id)}
                          title="Delete Job"
                          aria-label={`Delete job ${job.name}`}
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                    {job.jobType === "trade" && job.trade ? (
                      <>
                        <div className="sv-job-goal">Trade on {job.trade.app} · {job.trade.symbol}</div>
                        <div className="sv-job-trade-badges">
                          {badges.map((badge) => (
                            <span key={badge.label} className="sv-routine-badge">
                              {badge.label}: {badge.value}
                            </span>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="sv-job-goal">Goal: &ldquo;{job.goal}&rdquo;</div>
                    )}
                    <div className="sv-routine-meta">
                      <span className="sv-routine-badge">{agentLabel(job.agentId)}</span>
                      <span className="sv-routine-badge">Wait {job.delaySeconds}s</span>
                      <span className="sv-routine-badge">{stopSummary(job)}</span>
                    </div>
                    <div className="sv-job-stats">
                      <span>Runs: {job.runs ?? 0}</span>
                      <span>Last run: {formatClock(job.lastRunAt)}</span>
                      {waiting ? (
                        <span className="sv-job-next">
                          Next run: {formatClock(job.nextRunAt ?? undefined)} (in {Math.max(1, Math.ceil((nextMs - nowMs) / 1000))}s)
                        </span>
                      ) : null}
                    </div>
                    <div className="sv-job-result">
                      {job.lastResult ? job.lastResult : statusNow === "running" ? "Waiting for the first run…" : "No result yet."}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="sv-modal-footer">
          <button type="button" className="sv-btn-cancel" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
