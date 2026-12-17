# AGENTS.md — SwarmView build rules

SwarmView is an event-driven multi-agent control layer. Every cursor pixel in the UI must be justified by a real, validated event. Read this file before changing anything.

## Hard rules

1. **Never fake UI cursor animations independently of WebSocket events.** Cursor positions, target highlights, lock badges and ripples come from validated `AgentEvent` messages (live) or recorded events (replay). When disconnected, cursors freeze. No random walkers, no fallback loops.
2. **`DRY_RUN` is `true` by default.** Real Android gestures require an explicit `SET_DRY_RUN false`, a connected Android bridge, `killSwitch === false` and the executor's single lock. Trading is paper-only in this MVP; live trading is never implemented.
3. **Only one agent (`executor`) may hold the single action/tap lock at a time.** `acquireLock` / `releaseLock` live in `apps/server/src/lock.ts`. Nothing dispatches a tap/fill without the executor lock.
4. **Never bypass risk checks or the global kill switch.** The risk worker is deterministic (no LLM calls). Every proposal passes risk before the executor. `killSwitch === true` aborts new work, in-flight work before dispatch, and rejects manual orders.
5. **Only edit files required for the current stage; no speculative abstractions.** Small, boring, testable modules win.

## Repo map

- `packages/protocol` — shared Zod schemas and TypeScript types (single source of truth for events, commands and targets).
- `apps/server` — Node.js + TypeScript HTTP/WebSocket event bus, workers (`scanner`, `analyst`, `risk`, `executor`), lock coordinator, paper ledger, NDJSON run persistence, waitlist endpoint.
- `apps/web` — Vite + React + TypeScript + Tailwind control room (`/stage`) and landing page (`/`).
- `apps/android-overlay` — native Kotlin accessibility overlay bridge (built separately with Gradle; not part of the pnpm workspace).
- `scripts/smoke-test.ts` — end-to-end verification (`pnpm smoke`).

## Commands

```bash
pnpm install          # install workspace dependencies
pnpm dev              # server (8787) + web (5173)
pnpm typecheck        # all packages
pnpm test             # all unit tests
pnpm smoke            # spawns a throwaway server and verifies the full loop
```

## Conventions

- TypeScript strict mode, ESM everywhere, Zod validation at every transport boundary. Never silently swallow invalid messages — log structured errors.
- Normalized coordinates are floats in `[0, 1]` relative to the active viewport frame (the 9:16 stage on web, the full screen on Android).
- `seq` is strictly increasing and assigned only by the server. `ts` is a server ISO timestamp. `color` is derived from `role` on the server.
- Default scenario is `phone` (control a simulated phone on web, or a real Android phone via the bridge). `trading` is an optional paper-trading scenario.
- No secrets in git. LLM and server config live in `.env` (see `.env.example`).
