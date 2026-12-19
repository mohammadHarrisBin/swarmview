import type { AgentRole, HealthResponse } from "@swarmview/protocol";
import type { ConnectionState } from "../lib/useSwarmSocket";
import { IconGear, IconJobs, IconShield, IconZap } from "./Icons";

export type DashboardView = "simple" | "advanced";

export interface TopBarProps {
  viewMode?: DashboardView;
  onViewChange?: (view: DashboardView) => void;
  connection: ConnectionState;
  health: HealthResponse | null;
  lockHolder: AgentRole | null;
  onKill: () => void;
  onResetKill: () => void;
  onResetRun?: () => void;
  replayActive?: boolean;
  onOpenSettings?: () => void;
  onOpenRoutines?: () => void;
  onOpenJobs?: () => void;
  onOpenAgents?: () => void;
}

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: "WS CONNECTING",
  connected: "WS LIVE",
  reconnecting: "WS RECONNECTING",
  offline: "WS OFFLINE",
};

export function TopBar({
  connection,
  health,
  lockHolder,
  onKill,
  onResetKill,
  onResetRun,
  replayActive = false,
  viewMode = "simple",
  onViewChange,
  onOpenSettings,
  onOpenRoutines,
  onOpenJobs,
  onOpenAgents,
}: TopBarProps) {
  const dryRun = health?.dryRun ?? true;
  const killSwitch = health?.killSwitch ?? false;
  const paused = health?.paused ?? false;
  const killDisabled = connection !== "connected";
  const engineState: "PAUSED" | "RUNNING" | "IDLE" =
    paused || killSwitch ? "PAUSED" : health && connection === "connected" && !health.goalDone ? "RUNNING" : "IDLE";

  return (
    <header className="sv-topbar">
      <a className="sv-brand" href="/" aria-label="SwarmView home">
        <span className="sv-brand-mark" aria-hidden="true">
          <i style={{ background: "var(--sv-cyan)" }} />
          <i style={{ background: "var(--sv-yellow)" }} />
          <i style={{ background: "var(--sv-red)" }} />
          <i style={{ background: "var(--sv-green)" }} />
        </span>
        <span className="sv-brand-name">SWARM<span>VIEW</span></span>
        <span className="sv-brand-tag">CONTROL ROOM</span>
      </a>

      {onViewChange ? (
        <div className="sv-view-switch" role="group" aria-label="Dashboard view">
          <button
            type="button"
            className={viewMode === "simple" ? "is-active" : ""}
            aria-pressed={viewMode === "simple"}
            onClick={() => onViewChange("simple")}
          >
            Simple
          </button>
          <button
            type="button"
            className={viewMode === "advanced" ? "is-active" : ""}
            aria-pressed={viewMode === "advanced"}
            onClick={() => onViewChange("advanced")}
          >
            Advanced
          </button>
        </div>
      ) : null}

      <div className="sv-topbar-status">
        <span className={`sv-status-pill sv-conn-pill sv-conn-pill--${connection}`} title="WebSocket connection to ws://<host>:8787/stream">
          <span className="sv-conn-dot" />
          {CONNECTION_LABEL[connection]}
        </span>
        <span className={`sv-status-pill sv-lock-pill ${lockHolder ? "sv-lock-pill--held" : ""}`} title="Single action/tap lock">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2" />
            <path d={lockHolder ? "M8 11V8a4 4 0 0 1 8 0" : "M8 11V8a4 4 0 0 1 7.4-2"} />
          </svg>
          LOCK · {lockHolder ?? "free"}
        </span>
        <span className={`sv-status-pill sv-dryrun-pill ${dryRun ? "sv-dryrun-pill--on" : "sv-dryrun-pill--live"}`} title="DRY_RUN is on by default. Real gestures require it to be switched off explicitly.">
          <span className="sv-dryrun-dot" />
          {dryRun ? "DRY_RUN" : "LIVE · DRY_RUN OFF"}
        </span>
        {health ? (
          <span
            className={`sv-status-pill sv-phone-pill ${health.androidBridgeConnected ? "sv-phone-pill--on" : ""}`}
            title={health.androidBridgeConnected ? "Android phone bridge connected" : "No Android phone connected — open the Android Bridge Status tab to connect one"}
          >
            <span className="sv-conn-dot" />
            {health.androidBridgeConnected ? "PHONE CONNECTED" : "NO PHONE"}
          </span>
        ) : null}
        <span className={`sv-status-pill sv-state-pill sv-state-pill--${engineState.toLowerCase()}`} title="Engine state">
          <span className="sv-state-dot" />
          {engineState}
        </span>
        {replayActive ? <span className="sv-status-pill sv-replay-pill">REPLAY</span> : null}
      </div>

      <div className="sv-topbar-actions">
        {onOpenRoutines && (
          <button type="button" className="sv-topbar-btn" onClick={onOpenRoutines} title="Routines Library">
            <IconZap width={15} height={15} />
            <span>Routines</span>
          </button>
        )}
        {onOpenJobs && (
          <button type="button" className="sv-topbar-btn" onClick={onOpenJobs} title="Persistent Jobs">
            <IconJobs width={15} height={15} />
            <span>Jobs</span>
          </button>
        )}
        {onOpenAgents && (
          <button type="button" className="sv-topbar-btn" onClick={onOpenAgents} title="Agents Swarm">
            <IconShield width={15} height={15} />
            <span>Agents</span>
          </button>
        )}
        {onOpenSettings && (
          <button type="button" className="sv-topbar-btn" onClick={onOpenSettings} title="Settings & LLM API Keys">
            <IconGear width={15} height={15} />
            <span>Settings</span>
          </button>
        )}
        {onResetRun ? (
          <button
            type="button"
            className="sv-topbar-btn"
            onClick={onResetRun}
            disabled={killDisabled}
            title="Start a brand-new run from 0 (clears events, steps, repeat history, and jobs)"
          >
            <span>Reset (0)</span>
          </button>
        ) : null}
        {killSwitch ? (
          <button type="button" className="sv-reset-btn" onClick={onResetKill} disabled={killDisabled} title="Clear killSwitch (automation stays paused until Start)">
            RESET KILL
          </button>
        ) : null}
        <button
          type="button"
          className={`sv-kill-btn ${killSwitch ? "sv-kill-btn--engaged" : ""}`}
          onClick={onKill}
          disabled={killDisabled}
          title="Send KILL ControlCommand over WebSocket"
        >
          <span className="sv-kill-icon" aria-hidden="true" />
          {killSwitch ? "KILLED" : "KILL SWITCH"}
        </button>
      </div>
    </header>
  );
}
