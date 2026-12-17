import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_ROLES,
  ROLE_COLORS,
  ROLE_LABELS,
  summarizeEvent,
  type AgentEvent,
  type AgentRole,
  type TargetBox,
} from "@swarmview/protocol";
import { AgentOverlay } from "../components/AgentOverlay";
import { AndroidBridgePanel } from "../components/AndroidBridgePanel";
import { EventRail } from "../components/EventRail";
import { IconGear, IconShield, IconWifi, IconWarning } from "../components/Icons";
import { PhoneWorkspace } from "../components/PhoneWorkspace";
import { TopBar } from "../components/TopBar";
import { TradingWorkspace, type RiskBadgeState, type TradingFlash } from "../components/TradingWorkspace";
import {
  INITIAL_PHONE_STATE,
  applyPhoneTarget,
  deriveMarket,
  describePhoneTap,
  extractTradingFills,
  isPhoneExecute,
  type PhoneState,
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

type ViewMode = "workspace" | "android";
type Scenario = "phone" | "trading";

interface PhoneFlash {
  targetId: string;
  nonce: number;
  tone: "auto" | "human" | "blocked";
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
  const { connection, health, events, displayEvents, sendCommand, sendRegisterTargets, sendManualTrade } = socket;

  const [viewMode, setViewMode] = useState<ViewMode>("workspace");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [cleanMode, setCleanMode] = useState(false);
  const [goalInput, setGoalInput] = useState(DEFAULT_GOAL);
  const [controlNote, setControlNote] = useState<string | null>(null);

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

  /* --------------------------- Target registration -------------------------- */

  const registrationEnabled = wsConnected && viewMode === "workspace";
  const phoneLayoutKey = `${phone.screen}|${phone.wifi ? 1 : 0}|${phone.bluetooth ? 1 : 0}|${phone.dark ? 1 : 0}`;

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

  const lastByRole = useMemo(() => {
    const map: Partial<Record<AgentRole, AgentEvent>> = {};
    for (const event of displayEvents) map[event.role] = event;
    return map;
  }, [displayEvents]);

  const liveMarket = useMemo(() => deriveMarket(events), [events]);
  const liveFills = useMemo(() => extractTradingFills(events), [events]);
  const liveRisk = useMemo<RiskBadgeState>(() => {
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
  }, [events]);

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
    [goalInput, health?.killSwitch, scenario, sendCommand, showNote, wsConnected],
  );

  const switchScenario = useCallback(
    (next: Scenario) => {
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
    [scenario, sendCommand, sendRegisterTargets, wsConnected],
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
    if (scenario === "trading") {
      return (
        <TradingWorkspace
          market={liveMarket}
          fills={liveFills}
          risk={liveRisk}
          orderSizeUsd={ORDER_SIZE_USD}
          onHumanTrade={handleHumanTrade}
          interactive={wsConnected}
          flash={tradeFlash}
        />
      );
    }
    if (viewMode === "android") {
      return (
        <AndroidBackdrop
          connected={health?.androidBridgeConnected ?? false}
          deviceLabel={health?.androidDevice ? `${health.androidDevice.model} · Android ${health.androidDevice.androidVersion}` : null}
          targetCount={health?.targets.android ?? 0}
        />
      );
    }
    return <PhoneWorkspace state={phone} onInteract={handlePhoneInteract} interactive flash={phoneFlash} />;
  }, [health, handleHumanTrade, handlePhoneInteract, liveFills, liveMarket, liveRisk, phone, phoneFlash, scenario, tradeFlash, viewMode, wsConnected]);

  const badgeLabel = killSwitch ? "KILLED · FROZEN" : `LIVE WS · ${health?.dryRun === false ? "LIVE GESTURES" : "DRY_RUN"}`;
  const badgeCount = displayEvents.length > 0 ? `SEQ #${displayEvents[displayEvents.length - 1]?.seq ?? 0}` : "SEQ #0";

  const stage = (
    <div className={`sv-stage-fit ${cleanMode ? "sv-stage-fit--clean" : ""}`}>
      <div className={`sv-stage-frame ${cleanMode ? "sv-stage-frame--clean" : ""}`} ref={frameRef} data-stage-frame="true">
        <div className="sv-stage-grid" aria-hidden="true" />
        <div className="sv-stage-workspace">{stageWorkspace}</div>
        <AgentOverlay
          events={displayEvents}
          targets={webTargets}
          mode="live"
          frozen={killSwitch}
          active
          showRegistryTargets={!cleanMode}
          emptyMessage={wsConnected ? "Waiting for the first validated AgentEvent…" : "WebSocket offline — cursors frozen, no fallback animation"}
        />
        {phoneNotice && scenario === "phone" && viewMode === "workspace" ? <div className="sv-stage-toast">{phoneNotice}</div> : null}
        {cleanMode ? (
          <div className="sv-clean-badge" data-clean-badge="true">
            <span className={`sv-clean-dot ${killSwitch ? "sv-clean-dot--killed" : wsConnected ? "sv-clean-dot--live" : "sv-clean-dot--off"}`} />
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
      <TopBar connection={connection} health={health} lockHolder={health?.lockHolder ?? null} onKill={handleKill} onResetKill={handleResetKill} />

      <main className="sv-main">
        <aside className="sv-left">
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
                    onClick={() => switchScenario("phone")}
                  >
                    <IconWifi width={14} height={14} /> Phone Control
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scenario === "trading"}
                    className={scenario === "trading" ? "is-active" : ""}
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
                    />
                  </div>
                  <div className="sv-example-chips">
                    {GOAL_EXAMPLES.map((example) => (
                      <button
                        key={example}
                        type="button"
                        className={`sv-chip ${goalInput === example ? "is-active" : ""}`}
                        disabled={!wsConnected || killSwitch}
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
                    disabled={!wsConnected || killSwitch || goalInput.trim().length === 0}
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
                  <button type="button" className="sv-ghost-btn" onClick={handleStart} disabled={!wsConnected || killSwitch}>
                    {paused ? "▶ Start" : "▶ Running"}
                  </button>
                  <button type="button" className="sv-ghost-btn" onClick={handlePause} disabled={!wsConnected || paused || killSwitch}>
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

        <section className="sv-stage-area" aria-label="Live 9:16 stage">
          {stage}
        </section>

        <aside className={`sv-right ${railCollapsed ? "sv-right--collapsed" : ""}`} aria-label="Event observability">
          {railCollapsed ? (
            <button type="button" className="sv-rail-expand" onClick={() => setRailCollapsed(false)} title="Show raw event rail">
              <span>EVENTS</span>
              <span className="sv-rail-expand-count">{events.length > 0 ? `#${events[events.length - 1]?.seq}` : "—"}</span>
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
              <EventRail mode="live" events={events} />
            </>
          )}
        </aside>
      </main>
    </div>
  );
}
