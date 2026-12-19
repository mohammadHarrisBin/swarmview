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
- `apps/server` — Node.js + TypeScript HTTP/WebSocket event bus, workers (`scanner`, `analyst`, `risk`, `executor`), lock coordinator, NDJSON run persistence, waitlist endpoint, settings/automation/chat storage (`config.ts`, `automation.ts`, `chats.ts`), routine scheduler (`engine.tickRoutines`). The paper ledger and `trading` scenario remain server-side only for tests; the UI has no trading screens.
- `apps/web` — Vite + React + TypeScript control room (`/stage`), landing page (`/`), light theme in `modern*.css`, shared modal hook `lib/useModalA11y.ts`.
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
- Default scenario is `phone` (control a simulated phone on web, or a real Android phone via the bridge). `trading` is an optional server-only scenario kept for tests.
- No secrets in git. LLM and server config live in `.env` (see `.env.example`). Saved settings (`data/settings.json`) may contain an API key in plain text; never commit `data/` (gitignored).
- Never return a real API key to the browser or write it to logs. Use `redactSettings` / `redactAgent` / `scrubSecrets` from `apps/server/src/redact.ts` at API and log boundaries.
- Browser origins are allowlisted (`isOriginAllowed`): localhost/127.0.0.1 plus `ALLOWED_ORIGINS`. Keep new HTTP/WS entry points behind this check and keep body/frame size limits.
- Server data files: `settings.json`, `automation.json` (routines + custom agents), `chats.json` (chat sessions), `runs/` (NDJSON recordings). All are validated with Zod on load and on write.
- Routines: `manual`, `on_start`, `interval` (`intervalMinutes` 1–1440), `daily` (`dailyAt` HH:MM server local). Scheduled routines run on the server timer even with no browser open.
- Blocked Apps are a hard guardrail in the risk gate for every phone action and on the Android device before gestures/app launch. Keep it that way when adding actions.
- See `README.md` for endpoints, storage and Android bridge notes.
