import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  AGENT_ROLES,
  ROLE_COLORS,
  ROLE_LABELS,
  summarizeEvent,
  type AgentEvent,
  type AgentRole,
  type Box,
  type TargetBox,
} from "@swarmview/protocol";

interface Ripple {
  id: string;
  role: AgentRole;
  x: number;
  y: number;
  color: string;
  box?: Box;
}

function isRippleEvent(event: AgentEvent): boolean {
  return event.action === "CLICK" || event.action === "TAP" || event.action === "EXECUTE";
}

function toRipple(event: AgentEvent): Ripple {
  return {
    id: event.id,
    role: event.role,
    x: event.x,
    y: event.y,
    color: ROLE_COLORS[event.role],
    ...(event.box ? { box: event.box } : {}),
  };
}

function pillMeta(event: AgentEvent): string | null {
  const payload = event.payload ?? {};
  if (typeof payload.confidence === "number") return `${Math.round(payload.confidence * 100)}%`;
  if (event.action === "APPROVE") return "PASS";
  if (event.action === "VETO") return "VETO";
  if (event.action === "LOCK" || event.action === "UNLOCK") return "LOCK";
  if (event.action === "EXECUTE" && typeof payload.side === "string") return String(payload.side);
  if (typeof payload.action === "string" && (event.action === "PROPOSE" || event.action === "HOLD")) return String(payload.action);
  return null;
}

function cssVars(vars: Record<string, string | number>): CSSProperties {
  return vars as CSSProperties;
}

export interface AgentOverlayProps {
  /** Events to display. In replay this is the slice up to the selected seq. */
  events: AgentEvent[];
  /** Live registered targets for Set-of-Mark outlines. Empty in replay. */
  targets?: TargetBox[];
  mode: "live" | "replay";
  /** True when the stage is live and a KILL has frozen all cursor motion. */
  frozen?: boolean;
  /** False when another mode (e.g. Android status) is covering the stage. */
  active?: boolean;
  showRegistryTargets?: boolean;
  emptyMessage?: string;
}

/**
 * The foreground overlay. Every cursor position, target box highlight and
 * click ripple on this layer is computed ONLY from AgentEvent messages or
 * from recorded events during replay. There is no animation loop here.
 */
export function AgentOverlay({
  events,
  targets = [],
  mode,
  frozen = false,
  active = true,
  showRegistryTargets = true,
  emptyMessage = "Waiting for WebSocket events…",
}: AgentOverlayProps) {
  const [ripples, setRipples] = useState<Ripple[]>([]);
  const processedSeqRef = useRef<number>(events.length > 0 ? (events[events.length - 1]?.seq ?? 0) : 0);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const timer of timersRef.current) window.clearTimeout(timer);
      timersRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (mode !== "live") {
      setRipples([]);
      return;
    }
    const latestSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? 0) : processedSeqRef.current;
    if (frozen || !active) {
      // KILL freezes instantly: drop all ripples and skip any events that
      // arrive while frozen so they can never animate retroactively.
      processedSeqRef.current = Math.max(processedSeqRef.current, latestSeq);
      setRipples([]);
      for (const timer of timersRef.current) window.clearTimeout(timer);
      timersRef.current = [];
      return;
    }
    const fresh = events.filter((event) => event.seq > processedSeqRef.current && event.action !== "STREAM");
    if (fresh.length === 0) return;
    processedSeqRef.current = Math.max(processedSeqRef.current, latestSeq);
    const freshRipples = fresh.filter(isRippleEvent).map(toRipple);
    if (freshRipples.length === 0) return;
    setRipples((prev) => [...prev, ...freshRipples]);
    for (const ripple of freshRipples) {
      const timer = window.setTimeout(() => {
        setRipples((prev) => prev.filter((item) => item.id !== ripple.id));
      }, 900);
      timersRef.current.push(timer);
    }
  }, [events, mode, frozen, active]);

  const lastByRole: Partial<Record<AgentRole, AgentEvent>> = {};
  for (const event of events) {
    if (event.action === "STREAM") continue;
    lastByRole[event.role] = event;
  }

  // Replay: show a static ring on the latest ripple event when scrubbed onto
  // it (or within two events after it) so the tap is visible at that seq.
  let replayRipple: Ripple | null = null;
  if (mode === "replay") {
    for (let i = events.length - 1; i >= Math.max(0, events.length - 3); i -= 1) {
      const event = events[i];
      if (event && isRippleEvent(event)) {
        replayRipple = toRipple(event);
        break;
      }
    }
  }

  const visibleRipples = mode === "replay" ? (replayRipple ? [replayRipple] : []) : ripples;

  const highlightBoxes: Array<{ role: AgentRole; event: AgentEvent; box: Box }> = [];
  for (const role of AGENT_ROLES) {
    const event = lastByRole[role];
    if (event?.box) highlightBoxes.push({ role, event, box: event.box });
  }

  return (
    <div
      className={`sv-overlay ${mode === "replay" ? "sv-replay" : ""} ${frozen ? "sv-frozen" : ""}`}
      aria-hidden="true"
      data-overlay-mode={mode}
      data-frozen={frozen ? "true" : "false"}
    >
      {/* Set-of-Mark outlines of currently registered live targets */}
      {mode === "live" && showRegistryTargets && active
        ? targets.map((target, index) => (
            <div
              key={`${target.source ?? "web"}:${target.targetId}`}
              className="sv-target-outline"
              style={cssVars({
                "--x": target.x,
                "--y": target.y,
                "--w": target.w,
                "--h": target.h,
              })}
              data-target-outline={target.targetId}
            >
              <span className="sv-target-index">{String(index + 1).padStart(2, "0")}</span>
            </div>
          ))
        : null}

      {/* Strong bounding-box highlights from the latest event per role */}
      {highlightBoxes.map(({ role, event, box }) => (
        <div
          key={`box-${role}`}
          className="sv-event-box"
          style={cssVars({
            "--box-color": ROLE_COLORS[role],
            "--x": box.x,
            "--y": box.y,
            "--w": box.w,
            "--h": box.h,
          })}
          data-event-box-role={role}
          data-event-box-target={event.targetId ?? ""}
        >
          <span className="sv-event-box-label">{event.targetId ?? ROLE_LABELS[role]}</span>
        </div>
      ))}

      {/* Click / tap / execute ripples */}
      {visibleRipples.map((ripple) => (
        <div
          key={`${ripple.id}-${mode}`}
          className="sv-ripple-anchor"
          style={{ left: `${ripple.x * 100}%`, top: `${ripple.y * 100}%` }}
          data-ripple-role={ripple.role}
        >
          <span className="sv-ripple-ring" style={{ borderColor: ripple.color, boxShadow: `0 0 28px ${ripple.color}66` }} />
          <span className="sv-ripple-ring sv-ripple-ring--delayed" style={{ borderColor: ripple.color }} />
          <span className="sv-ripple-core" style={{ background: ripple.color, boxShadow: `0 0 18px ${ripple.color}` }} />
        </div>
      ))}

      {/* Cursors */}
      {AGENT_ROLES.map((role) => {
        const event = lastByRole[role];
        if (!event) return null;
        const flipX = event.x > 0.58;
        const flipY = event.y > 0.74;
        const meta = pillMeta(event);
        return (
          <div
            key={role}
            className={`sv-cursor-anchor ${flipX ? "sv-cursor-anchor--flip-x" : ""} ${flipY ? "sv-cursor-anchor--flip-y" : ""}`}
            style={cssVars({ "--x": event.x, "--y": event.y, "--role-color": ROLE_COLORS[role] })}
            data-cursor-role={role}
            data-cursor-seq={event.seq}
            data-cursor-x={event.x}
            data-cursor-y={event.y}
          >
            <svg className="sv-cursor-arrow" width="26" height="28" viewBox="0 0 22 24" fill="none">
              <path
                d="M2.2 1.8 L2.2 20.6 L7.4 15.9 L10.8 23.1 L14.4 21.4 L11 14.3 L18.2 14.3 Z"
                fill={ROLE_COLORS[role]}
                stroke="#04070c"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
            </svg>
            <span className="sv-cursor-dot" style={{ background: ROLE_COLORS[role], boxShadow: `0 0 14px ${ROLE_COLORS[role]}` }} />
            <div
              className={`sv-pill ${event.status === "error" || event.status === "blocked" ? "sv-pill--alert" : ""}`}
              style={cssVars({ "--role-color": ROLE_COLORS[role] })}
              data-pill-role={role}
            >
              <span className="sv-pill-role">
                <span className="sv-pill-dot" style={{ background: ROLE_COLORS[role] }} />
                {ROLE_LABELS[role]}
              </span>
              {meta ? <span className="sv-pill-meta">{meta}</span> : null}
              <span className="sv-pill-text">{summarizeEvent(event)}</span>
            </div>
          </div>
        );
      })}

      {events.length === 0 && mode === "live" && active ? (
        <div className="sv-stage-empty">
          <span className="sv-stage-empty-dot" />
          {emptyMessage}
        </div>
      ) : null}
    </div>
  );
}
