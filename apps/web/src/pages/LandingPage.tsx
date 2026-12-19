import { useState, type FormEvent } from "react";
import { WAITLIST_USE_CASES, type WaitlistUseCase } from "@swarmview/protocol";
import { ApiError, postWaitlist } from "../lib/api";

type LandingMode = "phone" | "android";

const MODES: Array<{
  id: LandingMode;
  tab: string;
  title: string;
  body: string;
  bullets: string[];
  cta: string;
  href: string;
  accent: string;
}> = [
  {
    id: "phone",
    tab: "Simulated phone",
    title: "General foreground phone control, no device required.",
    body: "The default scenario. A simulated 9:16 phone lives in the control room, registers its screen nodes as Set-of-Mark targets, and the four agents drive it from goal to GOAL_DONE.",
    bullets: [
      "Goals like “Open Settings and turn on Wi-Fi” or “Factory reset the phone”",
      "Targets re-register after every action so proposals never race a stale screen",
      "Destructive taps are vetoed by the deterministic Risk worker and end in a blocked HOLD",
    ],
    cta: "Open the control room →",
    href: "/stage",
    accent: "#0ea5e9",
  },
  {
    id: "android",
    tab: "Android overlay",
    title: "The same loop, pointed at a real Android phone.",
    body: "A native accessibility service reads the foreground UI tree, registers interactive nodes, and draws the event-driven overlay — cursors, boxes, reasoning pills and ripples — on top of any app.",
    bullets: [
      "TYPE_ACCESSIBILITY_OVERLAY + FLAG_NOT_TOUCHABLE: the overlay never intercepts touches",
      "Live gestures need DRY_RUN off on server and device, kill switch clear, executor lock and the device's own single-gesture mutex",
      "FLAG_SECURE and restricted views stay invisible to accessibility — the loop safely holds instead of bypassing them",
    ],
    cta: "Open the Android stage view →",
    href: "/stage?mode=android",
    accent: "#10b981",
  },
];

const ROLES = [
  {
    n: "01",
    role: "Scanner",
    color: "#0ea5e9",
    action: "READ",
    body: "Reads the current screen and registers real, bounded targets. Every read is an event with a normalized box and coordinates.",
  },
  {
    n: "02",
    role: "Analyst",
    color: "#f59e0b",
    action: "PROPOSE",
    body: "Chooses the next UI action — TAP, SCROLL, TEXT_INPUT, BACK, OPEN_APP or DONE — with an LLM when configured and a deterministic heuristic fallback otherwise.",
  },
  {
    n: "03",
    role: "Risk",
    color: "#f43f5e",
    action: "CHECK → APPROVE / VETO",
    body: "A deterministic worker with no LLM calls. Kill switch, forbidden targets, unknown targets, bridge armed, step caps — every proposal is checked, and every veto is explained.",
  },
  {
    n: "04",
    role: "Executor",
    color: "#10b981",
    action: "LOCK → EXECUTE → UNLOCK",
    body: "The only agent allowed to hold the single action lock. Dry-run draws a ripple only; live gestures require a connected, armed Android bridge.",
  },
];

const SAFETY_POINTS = [
  {
    title: "DRY_RUN is on by default",
    body: "Real Android gestures need an explicit SET_DRY_RUN false on the server, a device with its local DRY_RUN off, a connected bridge, the kill switch clear and the executor lock.",
  },
  {
    title: "One lock, one gesture at a time",
    body: "Only the executor can hold the single action lock. The Android bridge re-checks role, flags and its own gesture mutex before touching the screen.",
  },
  {
    title: "Risk never sleeps",
    body: "The risk worker is deterministic. Destructive targets — factory reset, wipe, uninstall, pay, delete, change PIN — are classified and vetoed before dispatch.",
  },
  {
    title: "Kill switch stops everything",
    body: "KILL aborts new work and in-flight work before dispatch, freezes the loop, drops ripples and rejects manual orders until RESET_KILL.",
  },
  {
    title: "Every pixel is an event",
    body: "Cursors, target boxes, lock badges, ripples and reasoning pills are rendered only from validated AgentEvents. Disconnected? The cursors freeze.",
  },
  {
    title: "Recorded, replayable runs",
    body: "Every event is appended to NDJSON. Pick a recorded run in the control room to scrub back and forth through the exact slice of history that produced it.",
  },
];

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return "Could not reach the server. Start it with `pnpm dev` and try again.";
    if (error.message === "invalid_waitlist" || error.message === "invalid_body") return "Enter a valid email address.";
    return `Could not join the waitlist (${error.message}).`;
  }
  return "Something went wrong. Try again in a moment.";
}

export default function LandingPage() {
  const [mode, setMode] = useState<LandingMode>("phone");
  const activeMode = MODES.find((item) => item.id === mode) ?? MODES[0]!;

  const [email, setEmail] = useState("");
  const [useCase, setUseCase] = useState<WaitlistUseCase>(WAITLIST_USE_CASES[0]);
  const [waitlistState, setWaitlistState] = useState<"idle" | "submitting" | "done">("idle");
  const [waitlistError, setWaitlistError] = useState<string | null>(null);
  const [position, setPosition] = useState<number | null>(null);

  async function handleWaitlist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (waitlistState === "submitting") return;
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setWaitlistError("Enter a valid email address.");
      return;
    }
    setWaitlistState("submitting");
    setWaitlistError(null);
    try {
      const result = await postWaitlist({ email: trimmed, useCase });
      setPosition(result.position ?? null);
      setWaitlistState("done");
    } catch (error) {
      setWaitlistError(errorMessage(error));
      setWaitlistState("idle");
    }
  }

  return (
    <div className="sv-landing">
      <header className="sv-landing-nav">
        <a className="sv-landing-brand" href="/">
          <span className="sv-brand-mark" aria-hidden="true">
            <i style={{ background: "var(--sv-cyan)" }} />
            <i style={{ background: "var(--sv-yellow)" }} />
            <i style={{ background: "var(--sv-red)" }} />
            <i style={{ background: "var(--sv-green)" }} />
          </span>
          <span className="sv-mono">SWARMVIEW</span>
        </a>
        <nav className="sv-landing-links" aria-label="Sections">
          <a href="#loop">The loop</a>
          <a href="#modes">Modes</a>
          <a href="#safety">Safety</a>
          <a href="#waitlist">Waitlist</a>
        </nav>
        <a className="sv-landing-nav-cta" href="/stage">
          Open control room →
        </a>
      </header>

      <main>
        {/* ------------------------------- Hero ------------------------------- */}
        <section className="sv-landing-hero">
          <div className="sv-landing-hero-copy">
            <p className="sv-landing-kicker sv-mono">EVENT-DRIVEN MULTI-AGENT CONTROL LAYER</p>
            <h1>
              Give an Android phone a goal.
              <span> Watch four agents get it done.</span>
            </h1>
            <p className="sv-landing-lead">
              SwarmView reads the current screen, proposes the next step, risk-checks it, and acts. Live cursors, target boxes,
              ripple feedback and reasoning notes follow every validated event — on a simulated phone in your browser,
              or on a real Android device through the overlay bridge.
            </p>
            <div className="sv-landing-actions">
              <a className="sv-landing-cta" href="/stage">
                Open the control room →
              </a>
              <a className="sv-landing-cta-ghost" href="#waitlist">
                Join the waitlist
              </a>
            </div>
            <p className="sv-landing-firstrun">
              First time? Open the control room — it works with no API key and no phone.
            </p>
            <ul className="sv-landing-facts sv-mono">
              <li>DRY_RUN by default</li>
              <li>single executor lock</li>
              <li>deterministic risk</li>
              <li>blocked apps guardrail</li>
            </ul>
          </div>

          <aside className="sv-landing-hero-panel" aria-label="Event contract preview">
            <div className="sv-landing-panel-head">
              <span className="sv-mono">AgentEvent · contract preview</span>
              <span className="sv-landing-panel-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </div>
            <div className="sv-landing-roles" aria-hidden="true">
              {ROLES.map((role) => (
                <div key={role.role} className="sv-landing-role-chip" style={{ borderColor: `${role.color}55` }}>
                  <span className="sv-landing-role-dot" style={{ background: role.color, boxShadow: `0 0 10px ${role.color}` }} />
                  <span className="sv-mono" style={{ color: role.color }}>
                    {role.role.toUpperCase()}
                  </span>
                </div>
              ))}
            </div>
            <pre className="sv-landing-code sv-mono" aria-label="Example risk veto event">
              <code>
                <span className="c-punc">{"{"}</span>
                {"\n  "}
                <span className="c-key">"seq"</span>
                <span className="c-punc">: </span>
                <span className="c-num">39</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"role"</span>
                <span className="c-punc">: </span>
                <span className="c-str">"risk"</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"color"</span>
                <span className="c-punc">: </span>
                <span className="c-str">"#F43F5E"</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"action"</span>
                <span className="c-punc">: </span>
                <span className="c-str">"VETO"</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"targetId"</span>
                <span className="c-punc">: </span>
                <span className="c-str">"btn_factory_reset"</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"x"</span>
                <span className="c-punc">: </span>
                <span className="c-num">0.5</span>
                <span className="c-punc">, </span>
                <span className="c-key">"y"</span>
                <span className="c-punc">: </span>
                <span className="c-num">0.86</span>
                <span className="c-punc">,</span>
                {"\n  "}
                <span className="c-key">"reasoning"</span>
                <span className="c-punc">: </span>
                <span className="c-str">"Target is forbidden by policy"</span>
                {"\n"}
                <span className="c-punc">{"}"}</span>
              </code>
            </pre>
            <p className="sv-landing-panel-note">
              One validated message shape for server, web stage and Android bridge. The server owns <code>seq</code>,{" "}
              <code>ts</code>, <code>id</code>, <code>color</code> and <code>lockHolder</code>. The UI only draws what it receives.
            </p>
          </aside>
        </section>

        {/* ------------------------------- Loop ------------------------------- */}
        <section id="loop" className="sv-landing-section">
          <p className="sv-landing-kicker sv-mono">THE LOOP</p>
          <h2>One validated event at a time.</h2>
          <p className="sv-landing-section-lead">
            A goal becomes a closed loop of four roles. Each hands the next one exact, schema-checked facts — no hidden
            state in the UI, no cursor movement that is not backed by a message.
          </p>
          <div className="sv-landing-roles-grid">
            {ROLES.map((role) => (
              <article key={role.role} className="sv-landing-card" style={{ ["--sv-card-accent" as string]: role.color }}>
                <div className="sv-landing-card-top">
                  <span className="sv-landing-card-n sv-mono">{role.n}</span>
                  <span className="sv-landing-card-role sv-mono" style={{ color: role.color }}>
                    {role.role.toUpperCase()}
                  </span>
                </div>
                <div className="sv-landing-card-action sv-mono">{role.action}</div>
                <p>{role.body}</p>
              </article>
            ))}
          </div>
          <p className="sv-landing-strip sv-mono">
            scanner:READ → analyst:PROPOSE → risk:CHECK → risk:APPROVE / VETO → executor:LOCK → executor:EXECUTE → executor:UNLOCK → next
            fresh scan or analyst:GOAL_DONE
          </p>
        </section>

        {/* ------------------------------- Modes ------------------------------ */}
        <section id="modes" className="sv-landing-section">
          <p className="sv-landing-kicker sv-mono">MODES</p>
          <h2>Start on a simulated phone. Move to a real one when you are ready.</h2>
          <p className="sv-landing-section-lead">
            Same agents, same event contract, three ways to run them. Switch any time in the control room.
          </p>
          <div className="sv-landing-modes">
            <div className="sv-landing-mode-tabs" role="tablist" aria-label="SwarmView modes">
              {MODES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === item.id}
                  className={mode === item.id ? "is-active" : ""}
                  style={mode === item.id ? { borderColor: `${item.accent}88`, color: item.accent } : undefined}
                  onClick={() => setMode(item.id)}
                >
                  {item.tab}
                </button>
              ))}
            </div>
            <div className="sv-landing-mode-panel" role="tabpanel" style={{ ["--sv-card-accent" as string]: activeMode.accent }}>
              <h3>{activeMode.title}</h3>
              <p>{activeMode.body}</p>
              <ul>
                {activeMode.bullets.map((bullet) => (
                  <li key={bullet}>{bullet}</li>
                ))}
              </ul>
              <a className="sv-landing-cta" href={activeMode.href} style={{ background: activeMode.accent }}>
                {activeMode.cta}
              </a>
            </div>
          </div>
        </section>

        {/* ------------------------------- Safety ----------------------------- */}
        <section id="safety" className="sv-landing-section">
          <p className="sv-landing-kicker sv-mono">SAFETY</p>
          <h2>Boring guardrails around every tap.</h2>
          <p className="sv-landing-section-lead">
            Autonomy over a phone is only useful if it is bounded. These invariants are enforced on the server and
            re-checked on the device — not left to the UI.
          </p>
          <div className="sv-landing-safety-grid">
            {SAFETY_POINTS.map((point) => (
              <article key={point.title} className="sv-landing-safety-card">
                <h3>{point.title}</h3>
                <p>{point.body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* ------------------------------ Waitlist ---------------------------- */}
        <section id="waitlist" className="sv-landing-section sv-landing-waitlist">
          <div className="sv-landing-waitlist-copy">
            <p className="sv-landing-kicker sv-mono">WAITLIST</p>
            <h2>Want this on your own Android phone?</h2>
            <p className="sv-landing-section-lead">
              The simulation runs right now in the browser. Leave your email and the use case you care about — we will
              reach out when the overlay bridge is ready to sideload.
            </p>
          </div>
          <div className="sv-landing-waitlist-card">
            {waitlistState === "done" ? (
              <div className="sv-landing-waitlist-done" role="status">
                <span className="sv-landing-done-dot" aria-hidden="true" />
                <div>
                  <strong>You are on the list{position !== null ? ` — #${position}` : ""}.</strong>
                  <p>We saved {email.trim()} for {useCase}. No spam, just a heads-up when the bridge opens up.</p>
                </div>
              </div>
            ) : (
              <form onSubmit={handleWaitlist} noValidate>
                <label htmlFor="waitlist-email">Email</label>
                <input
                  id="waitlist-email"
                  type="email"
                  name="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    if (waitlistError) setWaitlistError(null);
                  }}
                  aria-invalid={waitlistError ? true : undefined}
                  disabled={waitlistState === "submitting"}
                />
                <label htmlFor="waitlist-use-case">What would you use it for?</label>
                <select
                  id="waitlist-use-case"
                  name="useCase"
                  value={useCase}
                  onChange={(event) => setUseCase(event.target.value as WaitlistUseCase)}
                  disabled={waitlistState === "submitting"}
                >
                  {WAITLIST_USE_CASES.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
                {waitlistError ? (
                  <p className="sv-landing-waitlist-error" role="alert">
                    {waitlistError}
                  </p>
                ) : null}
                <button type="submit" disabled={waitlistState === "submitting"}>
                  {waitlistState === "submitting" ? "Joining…" : "Join the waitlist →"}
                </button>
                <p className="sv-landing-waitlist-note">No account needed. Stored locally by your own SwarmView server.</p>
              </form>
            )}
          </div>
        </section>
      </main>

      <footer className="sv-landing-footer">
        <span className="sv-mono">SWARMVIEW · v0.1.0</span>
        <span>Every cursor is a real event.</span>
        <span className="sv-landing-footer-links">
          <a href="/stage">Control room</a>
          <a href="#safety">Safety model</a>
          <a href="#waitlist">Waitlist</a>
        </span>
      </footer>
    </div>
  );
}
