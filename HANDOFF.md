# HANDOFF — SwarmView build status

> Living handoff note. If the build stops mid-way, read this first, then `git log --oneline`.

## Direction (changed from original brief)

The main product is **AI control of an Android phone in any app**: give a goal like "Open Settings and turn on Wi-Fi", and four agents (Scanner, Analyst, Risk, Executor) read the screen, propose a step, risk-check it, and tap — with live glowing cursors, target boxes, ripples and reasoning pills drawn as an overlay.

- Web `/stage` is the control room + **simulated phone workspace** (demo with no device) + **Paper Trading** optional scenario + **Android Bridge Status**.
- Real taps on a device stay behind `DRY_RUN` (default true), the kill switch, the executor single lock, and a local Android gesture mutex.
- Trading is now an optional paper-only scenario (no real trading integrations).

## Progress

- [x] Stage 1 — monorepo scaffold, AGENTS.md, shared protocol (`pnpm install`, `pnpm typecheck` pass)
- [x] Stage 2 — WebSocket event bus + deterministic dev emitter
- [x] Stage 3 — live cursor canvas (web) — cursors/boxes/ripples/reasoning pills driven only by validated `AgentEvent`s
- [x] Stage 4 — interactive workspace target surface (simulated phone + optional paper trading)
- [x] Stage 5 — scanner + deterministic risk workers (phone policy + trading rules)
- [x] Stage 6 — real analyst LLM worker + heuristic fallback
- [x] Stage 7 — single-lock executor + paper ledger + tests (`pnpm test`: 85 server + 5 protocol passing)
- [x] Stage 8 — session recording (NDJSON + `/runs`), replay picker/transport/inspector, clean record mode
- [x] Stage 9 — native Android overlay bridge (Kotlin/Gradle sources complete; APK **not compiled** here — no JDK/Android SDK; protocol covered by `server/test/bridge.test.ts` with a fake device over WS)
- [ ] Stage 10 — landing page, waitlist, mode switcher, smoke test, README

### Stage 9 notes (Android overlay bridge)

- `apps/android-overlay/` is a standalone Gradle project (not in the pnpm workspace): `SwarmAccessibilityService.kt` (UI tree scan → `REGISTER_TARGETS`, overlay owner, guarded gesture dispatch), `AgentOverlayView.kt` (non-touchable `TYPE_ACCESSIBILITY_OVERLAY`; cursors/boxes/pills/ripples only from server `AgentEvent`s, no animation loop), `WsBridgeClient.kt` (`/stream?client=android`: `BRIDGE_HELLO`, `BRIDGE_ACK`, `REGISTER_TARGETS`, `BRIDGE_STATE`, `BRIDGE_EXECUTE`, broadcast events, reconnect backoff), `MainActivity.kt` (URL + device DRY_RUN switch default ON + local stop switch + status), manifest/accessibility XML.
- Device re-checks every guard before a gesture: `role=executor`, message `dryRun=false`/`killSwitch=false`, server state clear (not killed/dry-run/paused, scenario phone), device DRY_RUN off, local stop off, connected, and its own `gestureBusy` mutex. Failures answer `BRIDGE_ACK FAIL` with a reason and never dispatch.
- Build: JDK 17 + Android SDK 34, Gradle 8.7+ or Android Studio; `apps/android-overlay/README.md` documents build, first run, limitations (`FLAG_SECURE`, one gesture at a time, Android 13+ Restricted Settings).
- `apps/server/test/bridge.test.ts`: fake Android client connects to a real server on an ephemeral port; verifies `BRIDGE_STATE`, `BRIDGE_EXECUTE` fields/coordinates, `BRIDGE_ACK OK` → `GOAL_DONE`, and that a device reporting `dryRun:true` triggers Risk `VETO` (`NO_BRIDGE`) with zero `BRIDGE_EXECUTE` frames.

### Stage 8 notes (replay)

- Server appends every validated `AgentEvent` to `apps/server/data/runs/<runId>.ndjson`; `GET /runs` lists summaries, `GET /runs/:id` returns `{ run, events }`.
- `/stage` left column has **Recorded runs**; picking one enters replay: transport bar above the stage (play/pause, step, speed 1×/2×/4×, scrubber, counter), stage + workspace are folded from the recorded slice up to the selected seq only (`snapshotAt`), the right rail switches to the event inspector, and live controls are disabled. Space = play/pause, ←/→ = step, Esc = exit.
- Entering replay clears live web target registration; exiting re-registers the live workspace.
- Fixed a race on `SET_GOAL`: the server now clears stale web targets when the simulated phone resets to the launcher, and the web layout key includes the goal-reset seq so it always re-registers fresh targets. Regression test in `engine.test.ts` ("waits for fresh web targets after SET_GOAL").

## Environment notes

- pnpm is installed at `%APPDATA%\npm\pnpm.cmd`; PowerShell blocks `.ps1` shims, so call `pnpm.cmd` (or use Git Bash/WSL).
- No JDK / Android SDK on this machine — Android module is source-complete and documented, APK build must be run on a machine with Android Studio / JDK 17.
- `browse` is installed and paired with Chrome for visual verification.
