import { useEffect, useMemo, useRef } from "react";
import { ROLE_COLORS, ROLE_LABELS, eventLabel, type AgentEvent } from "@swarmview/protocol";

export interface EventRailProps {
  mode: "live" | "replay";
  events: AgentEvent[];
  selectedEvent?: AgentEvent | null;
  onSelectSeq?: (seq: number) => void;
}

const LIVE_RENDER_LIMIT = 70;

function jsonPretty(event: AgentEvent): string {
  return JSON.stringify(event, null, 2);
}

function EventMeta({ event }: { event: AgentEvent }) {
  return (
    <div className="sv-rail-meta">
      <span className="sv-rail-seq">#{event.seq}</span>
      <span className="sv-rail-role" style={{ color: ROLE_COLORS[event.role] }}>
        <i style={{ background: ROLE_COLORS[event.role] }} />
        {ROLE_LABELS[event.role]}
      </span>
      <span className="sv-rail-action">{eventLabel(event)}</span>
      <span className="sv-rail-lock">{event.lockHolder ? `LOCK ${event.lockHolder}` : "no lock"}</span>
    </div>
  );
}

export function EventRail({ mode, events, selectedEvent, onSelectSeq }: EventRailProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const visibleLiveEvents = useMemo(() => events.slice(-LIVE_RENDER_LIMIT), [events]);
  const recentReplayEvents = useMemo(() => events.slice(-14), [events]);

  useEffect(() => {
    if (mode !== "live") return;
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [visibleLiveEvents.length, mode]);

  if (mode === "replay") {
    const current = selectedEvent ?? null;
    return (
      <div className="sv-rail sv-rail--replay">
        <div className="sv-rail-head">
          <div>
            <div className="sv-rail-title">EVENT INSPECTOR</div>
            <div className="sv-rail-sub">Scrubbed to exact recorded seq</div>
          </div>
          {current ? <span className="sv-rail-seq-big">SEQ #{current.seq}</span> : null}
        </div>

        {current ? (
          <>
            <div className="sv-inspector-card" style={{ borderColor: `${ROLE_COLORS[current.role]}55` }}>
              <EventMeta event={current} />
              <div className="sv-inspector-times">
                <span>ts {current.ts}</span>
                <span>id {current.id.slice(0, 8)}…</span>
              </div>
              <pre className="sv-json sv-json--inspector">{jsonPretty(current)}</pre>
            </div>

            <div className="sv-rail-subhead">Events up to this seq</div>
            <div className="sv-rail-list sv-rail-list--compact" ref={scrollRef}>
              {[...recentReplayEvents].reverse().map((event) => {
                const active = event.seq === current.seq;
                return (
                  <button
                    key={event.id}
                    type="button"
                    className={`sv-rail-row ${active ? "sv-rail-row--active" : ""}`}
                    style={active ? { borderColor: `${ROLE_COLORS[event.role]}88` } : undefined}
                    onClick={() => onSelectSeq?.(event.seq)}
                  >
                    <span className="sv-rail-row-seq">#{event.seq}</span>
                    <span className="sv-rail-row-dot" style={{ background: ROLE_COLORS[event.role] }} />
                    <span className="sv-rail-row-text">{event.action}{event.targetId ? ` → ${event.targetId}` : ""}</span>
                    {event.action === "VETO" || event.payload?.approved === false ? <span className="sv-rail-row-tag sv-rail-row-tag--veto">VETO</span> : null}
                    {event.role === "executor" && event.action === "EXECUTE" ? <span className="sv-rail-row-tag sv-rail-row-tag--exec">EXEC</span> : null}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div className="sv-rail-empty">No event selected.</div>
        )}
      </div>
    );
  }

  return (
    <div className="sv-rail sv-rail--live">
      <div className="sv-rail-head">
        <div>
          <div className="sv-rail-title">RAW EVENT RAIL</div>
          <div className="sv-rail-sub">1 JSON frame = 1 cursor state · no fake loops</div>
        </div>
        <span className="sv-rail-count">{events.length ? `#${events[events.length - 1]?.seq}` : "—"}</span>
      </div>
      <div className="sv-rail-list" ref={scrollRef}>
        {visibleLiveEvents.length === 0 ? (
          <div className="sv-rail-empty">Waiting for validated AgentEvent frames from the server…</div>
        ) : (
          visibleLiveEvents.map((event, index) => {
            const latest = index === visibleLiveEvents.length - 1;
            return (
              <article
                key={event.id}
                className={`sv-rail-card ${latest ? "sv-rail-card--latest" : ""}`}
                style={latest ? { borderColor: `${ROLE_COLORS[event.role]}77` } : undefined}
              >
                <EventMeta event={event} />
                <pre className="sv-json">{JSON.stringify(event)}</pre>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
