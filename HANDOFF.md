# HANDOFF — SwarmView build status

> Living handoff note. If the build stops mid-way, read this first, then `git log --oneline`.

## Direction (changed from original brief)

The main product is **AI control of an Android phone in any app**: give a goal like "Open Settings and turn on Wi-Fi", and four agents (Scanner, Analyst, Risk, Executor) read the screen, propose a step, risk-check it, and tap — with live glowing cursors, target boxes, ripples and reasoning pills drawn as an overlay.

- Web `/stage` is the control room + **simulated phone workspace** (demo with no device) + **Paper Trading** optional scenario + **Android Bridge Status**.
- Real taps on a device stay behind `DRY_RUN` (default true), the kill switch, the executor single lock, and a local Android gesture mutex.
- Trading is now an optional paper-only scenario (no real trading integrations).

## Progress

- [x] Stage 1 — monorepo scaffold, AGENTS.md, shared protocol (`pnpm install`, `pnpm typecheck` pass)
- [ ] Stage 2 — WebSocket event bus + deterministic dev emitter
- [ ] Stage 3 — live cursor canvas (web)
- [ ] Stage 4 — interactive workspace target surface
- [ ] Stage 5 — scanner + deterministic risk workers
- [ ] Stage 6 — real analyst LLM worker + heuristic fallback
- [ ] Stage 7 — single-lock executor + paper ledger + tests
- [ ] Stage 8 — session recording, replay bar, clean record mode
- [ ] Stage 9 — native Android overlay bridge (Kotlin; cannot compile without JDK/Android SDK on this machine)
- [ ] Stage 10 — landing page, waitlist, mode switcher, smoke test, README

## Environment notes

- pnpm is installed at `%APPDATA%\npm\pnpm.cmd`; PowerShell blocks `.ps1` shims, so call `pnpm.cmd` (or use Git Bash/WSL).
- No JDK / Android SDK on this machine — Android module is source-complete and documented, APK build must be run on a machine with Android Studio / JDK 17.
- `browse` is installed and paired with Chrome for visual verification.
