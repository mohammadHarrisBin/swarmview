# SwarmView

SwarmView is an event-driven multi-agent control layer for an Android phone. Give it a goal (for example "Open Settings and turn on Wi-Fi"). Four agents — Scanner, Analyst, Risk, Executor — read the screen, propose one step, risk-check it, and act. The web UI shows the live cursors, target boxes, reasoning notes, chat history and a simulated phone workspace. A native Android overlay bridge can run the same loop on a real device.

## Quick start

```bash
pnpm install
pnpm dev          # server on :8787, web on :5173
```

Open `http://127.0.0.1:5173/` for the landing page and `http://127.0.0.1:5173/stage` for the control room.

```bash
pnpm typecheck    # all packages
pnpm test         # protocol + server tests
pnpm --filter web build
```

## Environment

Copy `.env.example` to `apps/server/.env` (never commit `.env`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `DRY_RUN` | `true` | Real gestures need `false`, a connected Android bridge, kill switch off and the executor lock. |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | Server bind address. |
| `DATA_DIR` | `data` | Folder for `settings.json`, `automation.json`, `chats.json`, `runs/` and `waitlist.json`. |
| `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL` | model `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast`, URL `https://api.tokenfactory.eu-south1.nebius.com/v1` | Fallback LLM config when the saved settings leave a field empty. |
| `ANALYST_TIMEOUT_MS` | `8000` | LLM request timeout. |
| `ROUTINE_TICK_MS` | `15000` | How often the server checks scheduled routines. |
| `ALLOWED_ORIGINS` | — | Extra browser origins allowed to call the API (comma-separated). Localhost/127.0.0.1 are always allowed. |

## LLM defaults and model routing

- **Default endpoint and model:** Nebius Token Factory (`https://api.tokenfactory.eu-south1.nebius.com/v1`) with `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast`. The endpoint's `/v1/models` lists only `zai-org/GLM-5.4` and this model; GLM-5.4 is dropped as too expensive, and GLM-5.3-Flash / MiniMax-M3.1-Flash are not offered there. The cheapest offered model is the default in code, the Settings modal, docs and the saved settings.
- **Per-agent routing still works:** set a model, base URL or key per role under `llm.roleModels` in Settings, or give a custom agent its own model and base URL. The analyst role uses the custom agent's or per-role model when set, otherwise the default.
- **`/models/test` and `/models/verify`** reuse the saved endpoint and key when the request leaves the URL (and key) blank.

## Streaming replies

The analyst calls the OpenAI-compatible endpoint with `stream: true` (SSE). Text pieces are emitted as `STREAM` events (role `analyst`, payload `{ scenario, streamId, delta, provider, model }`) and the chat panel shows a live typing bubble that fills in as tokens arrive; the bubble is replaced by the final `PROPOSE`/`HOLD` message. If streaming fails or the endpoint answers with plain JSON, the analyst falls back to the non-streaming request. `STREAM` events are hidden from the event rail, replay counters and stage overlay, and are not stored as chat messages.

## Security and privacy

- **API keys are never sent back to the browser.** `GET /settings`, `POST /settings`, and `/agents` return a masked hint (`••••1234`) plus `hasApiKey: true`. The Settings modal shows "Saved key ••••1234 — leave blank to keep". A blank key input keeps the saved key; "Remove saved key" clears it. Sending a masked value back never overwrites the real key.
- **Keys are not logged.** Logs and provider error text pass through `scrubSecrets` (bearer tokens, `sk-...` shapes, JSON `apiKey` fields, and the known key).
- **Origin checks.** Browser requests and WebSocket upgrades with an `Origin` header are allowed only from localhost/127.0.0.1 (any port) or `ALLOWED_ORIGINS`. Other origins get `403 origin_not_allowed`. Requests without an `Origin` header (curl, the native Android app) are allowed.
- **Input limits.** HTTP bodies are capped per route (16 KB waitlist, 64 KB settings/routines/agents, 256 KB chats). WebSocket frames are capped at 256 KB; larger frames close the socket with code 1009.
- **Git ignores secrets and data.** `.env*` (except `.env.example`), `data/`, and `apps/server/data/` are gitignored, so `settings.json`, `chats.json`, `runs/` and `.env` cannot be committed.
- **Run failure messages.** LLM timeouts, bad keys, unknown models, network errors and invalid model output emit an `ERROR` event with a clear message in chat and the status log, then continue with the built-in heuristic. A bridge disconnect stops the live run, emits an `ERROR` event, and releases the executor lock.

## Storage (server side)

- `data/settings.json` — LLM provider, key, base URL, model, per-role model/endpoint overrides (`llm.roleModels`), `blockedApps`, `fastMode`. Written by `POST /settings` and the `UPDATE_SETTINGS` WebSocket message. It is written with owner-only mode (`0600`) where the OS supports POSIX permissions; Windows ignores POSIX mode bits, so there the file inherits the folder's ACLs — keep the folder private (it is gitignored). The API key is stored in plain text on disk.
- `data/automation.json` — `routines` and `customAgents`.
- `data/chats.json` — chat sessions with messages, per agent and session. Capped at 50 sessions and 200 messages per session.
- `data/runs/<runId>.ndjson` — recorded agent events for replay.

## HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Server, LLM, bridge and goal status. |
| GET | `/runs`, `/runs/:id` | Recorded run summaries and events. |
| POST | `/waitlist` | Landing page waitlist. |
| GET / POST | `/settings` | Read or update settings. `POST` validates with Zod (`invalid_settings` + `message` on error), trims values, turns empty strings into `null`, and removes duplicate blocked apps (case-insensitive). |
| GET / POST | `/routines` | List routines with computed `nextRunAt`, or save one (`invalid_routine` + `message` on error). |
| DELETE | `/routines/:id` | Delete a routine. |
| GET / POST | `/chats` | List chat sessions or upsert one (`invalid_chat_session` + `message` on error). |
| DELETE | `/chats/:id` | Delete a chat session. |
| GET / POST | `/agents` | List or save custom agents. |
| DELETE | `/agents/:id` | Delete a custom agent. Routines that used it fall back to the default analyst. |
| POST | `/models/test`, `/models/verify` | Detect models on an endpoint, or verify one model answers. Blank URL/key reuse the saved endpoint and key. |

WebSocket `/stream` carries the live event stream, control commands and the Android bridge protocol.

## Routines

Each routine has a `trigger`:

- `manual` — one-click run from the Routines modal.
- `on_start` — runs when automation starts with the default goal.
- `interval` — runs every `intervalMinutes` (1–1440).
- `daily` — runs at `dailyAt` (`HH:MM`, 24h, server local time).

Scheduled routines are checked by a server timer (`ROUTINE_TICK_MS`), so they fire even when no browser is open. The server stores `lastRunAt` and computes `nextRunAt` for the API and UI. Rules:

- Editing a routine keeps its `lastRunAt` unless the request sets a new one.
- A run missed while the server was off fires once when the server returns, then continues on schedule.
- While the kill switch is engaged, due routines are skipped and logged once; they fire after the kill switch is released.
- One due routine fires per timer tick, so two due routines never overwrite each other's goal.

## Chat history

The chat panel loads sessions from `GET /chats` and saves changes back to `POST /chats` (debounced). `localStorage` is only a cache and offline fallback. If the server is unreachable, the panel shows a small "Server offline" note and keeps working locally. Session picker, "+ New" and the per-agent filter work on top of the server data.

## Settings and safety

- Settings modal: provider presets, API key, base URL, model, "Fetch / Detect Models", "Test LLM Connection", per-agent model/endpoint routing, Blocked Apps list, fast input mode. Save errors are shown and the modal stays open.
- Blocked Apps are enforced in the deterministic risk gate for every phone action (goal start, routine run, app launch, text input) and again on the Android device before a gesture or app launch.
- Custom agents can set a model and base URL. For the analyst role, a custom agent's model is used unless a per-role setting overrides it.

## Android overlay bridge

`apps/android-overlay/` is a standalone Gradle project (not in the pnpm workspace). It is **not compiled** in this environment (no Android SDK/JDK). Recent changes:

- `SCROLL` accepts a `direction` (`up`, `down`, `left`, `right`). Left/right swipe between home screen pages; down opens the notification shade; up reveals lists and the App Drawer.
- `TEXT_INPUT` prefers the focused editable node and uses `ACTION_SET_TEXT` in fast mode (no keyboard tapping), with clipboard paste as fallback.
- `OPEN_APP` resolves generic `open_app` targets from the goal, tries a launcher intent first, and checks Blocked Apps before launching.
- The bridge re-checks Blocked Apps, kill switch, dry-run and role before every gesture.

See `apps/android-overlay/README.md` for build steps and device limits.

## Known limits

- Owner-only permissions on `data/settings.json` are enforced on POSIX systems only; Windows ignores them.

- Kotlin changes are not compiled here; a real device test is still needed.
- Scheduled routines fire within one timer tick (default 15 s) of their due time.
- Daily times use the server's local time zone.
- The UI has no paper-trading screens; the optional trading scenario exists only on the server for tests.
