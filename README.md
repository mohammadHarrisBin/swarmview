<div align="center">

<img src="docs/banner.jpg" alt="SwarmView banner — a glowing globe with agent cards" width="100%" />

# SwarmView

**Give an Android phone a goal. Watch four agents get it done.**

A local AI agent swarm that reads a phone screen, decides the next step, checks it against safety rules, and acts — on a simulated phone in your browser or on a real Android device through an overlay bridge. It can also run repeating jobs, including MetaTrader 5 trades on a demo account.

[![CI](https://github.com/mohammadHarrisBin/swarmview/actions/workflows/ci.yml/badge.svg)](https://github.com/mohammadHarrisBin/swarmview/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-10-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)

⭐ **If SwarmView is useful to you, a star helps more people find it.**

[![♥ Donate via email](https://img.shields.io/badge/%E2%99%A5_Donate-via_email-F59E0B?style=for-the-badge&logo=gmail&logoColor=white)](mailto:harrishero2003@gmail.com?subject=SwarmView%20donation)

</div>

## What it does

SwarmView is a control room for an agent swarm that operates a phone the way a person does: it looks at the screen, picks one control, checks it, and taps it. Four agents share one event log:

| Agent | Job |
| --- | --- |
| **Scanner** | Reads the current screen and registers every control as a target. |
| **Analyst** | Picks the one next step toward the goal (LLM or built-in heuristic). |
| **Risk** | Runs deterministic rules on that step before anything happens. |
| **Executor** | Sends the step to the device under a single lock, then waits for the result. |

Every step is a validated event. The web UI shows live cursors, target boxes, ripples and plain-English reasoning notes as the swarm works.

## Screenshots

| Simple mode — the swarm at `/stage` | Jobs — routines and MetaTrader 5 trades |
| --- | --- |
| ![Simple mode with the agent globe](docs/screenshots/stage.png) | ![Persistent jobs modal](docs/screenshots/jobs.png) |

| Phone controls and bridge status | Landing page |
| --- | --- |
| ![Android bridge panel](docs/screenshots/phone.png) | ![Landing page](docs/screenshots/landing.png) |

## Features

- **Simple mode with a live globe** at `/stage` — one goal box, a Play button, a conversation thread, and one plain next-step hint. No setup needed: it runs with the simulated phone and no API key.
- **Developer mode** — event rail, raw JSON inspector, recorded-run replay, stage modes for the phone workspace and the Android bridge, routines, custom agents.
- **Trading on MetaTrader 5** — a "Trade on phone" job opens the ticket, sets symbol, volume, SL and TP, taps Buy/Sell, confirms, and checks the open positions. A second run skips when a trade for that symbol is already open.
- **Jobs with pause, stop and never** — repeat on a delay until a stop time, a run count, or forever. Each job keeps its own thread and last result.
- **Routines and custom agents** — manual, on-start, interval and daily schedules; per-agent model and endpoint overrides.
- **Any OpenAI-compatible LLM** — set base URL, key and model in Settings or `.env`. Without a key, the Analyst falls back to a deterministic heuristic.
- **Phone over LAN** — the Android overlay app finds the server by UDP discovery or a typed address, then streams targets and runs guarded gestures.
- **Safety by design** — DRY_RUN on by default, a kill switch, a single executor lock, a deterministic risk gate, blocked apps, and a demo-account-only trading guard.

## Quick start

**Requirements:** Node.js 20+, pnpm 10 (`corepack enable`). For the Android app: JDK 17, Android SDK 34, and a phone with USB debugging or a file manager.

```bash
pnpm install
pnpm dev
```

- Landing page: <http://127.0.0.1:5173/>
- Control room (simple mode): <http://127.0.0.1:5173/stage>
- Server health: <http://127.0.0.1:8787/health>

The server starts in DRY_RUN mode. The simulated phone in the browser works at once. Copy `.env.example` to `apps/server/.env` to change the port, add an LLM key, or turn DRY_RUN off for a real device.

```bash
pnpm -r typecheck                    # all packages
pnpm -r test                         # protocol + server tests
pnpm --filter web build              # production web build
```

### Build the Android APK

```bash
cd apps/android-overlay
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Or open `apps/android-overlay` in Android Studio and press Run. The module uses OkHttp only and does not use AndroidX. See [`apps/android-overlay/README.md`](apps/android-overlay/README.md) for build details and device limits.

### Connect the phone over LAN

1. Run the server on your computer and keep the phone on the same Wi-Fi.
2. Open **SwarmView Overlay** on the phone. It finds the server by itself through UDP discovery (port `47899`). If it does not, paste the address shown on the web page, for example `ws://192.168.1.50:8787/stream?client=android`, and tap **Save & reconnect bridge**.
3. Tap **Open accessibility settings** and enable **SwarmView Overlay Bridge**.
4. Allow SwarmView Server through your firewall on private networks (UDP `47899`, TCP `8787`).
5. Open `/stage` → **Open phone controls** and follow the real-tap checklist. Keep Device DRY_RUN on for the first run.

## Architecture

```
apps/
  web/              React + Vite control room, simple mode, jobs, settings
  server/           Node + WebSocket engine: agents, planner, risk gate, executor,
                    trade job planner, persistence, LAN discovery
  android-overlay/  Kotlin accessibility service + non-touchable overlay (separate Gradle build)
packages/
  protocol/         Shared Zod schemas for events, commands and the bridge protocol
```

- **One event log.** The server owns every event (`seq`, `ts`, `id`). The web UI and the Android overlay only draw what they receive.
- **Deterministic gate.** The Risk agent checks every proposed step against fixed rules. The Executor holds a single lock and waits for a device ACK before the next step.
- **Web simulator or real phone.** On a real device the bridge registers `source: "android"` targets and the server prefers them. In the browser, the web workspace registers simulated targets and shows a phone you can click.
- **Jobs and trading.** Jobs run on a server timer. The trade planner reads the MetaTrader 5 screen and maps it to steps: open app → new order → volume → stop loss → take profit → buy/sell → confirm → read open positions.

## Safety

SwarmView touches real phones and real trading apps, so it ships with strict guards:

- **DRY_RUN is on by default.** The server plans and draws ripples only. Real gestures need `DRY_RUN=false`, a connected Android bridge, Device DRY_RUN off on the phone, and the kill switch clear.
- **Kill switch.** One click stops automation at once and blocks new steps until you reset it.
- **Single executor lock.** Only one physical gesture runs at a time, checked on the server and on the device.
- **Risk gate.** High-stakes targets (factory reset, uninstall, delete, payments, password or lock changes) are blocked before any gesture. Unknown targets and unreadable screens fail safe.
- **Demo-only trading guard.** The trade planner refuses to trade on a real or live account. Live trading is always vetoed. Trading is for demo accounts only.
- **Secrets stay local.** API keys live in `apps/server/.env` or `data/settings.json`; both are gitignored and the API masks keys in responses.

Use it only on devices and accounts you own or have permission to control.

## Support

SwarmView is free and open source. If it helped you, you can donate by email: [harrishero2003@gmail.com](mailto:harrishero2003@gmail.com?subject=SwarmView%20donation).

[![♥ Donate via email](https://img.shields.io/badge/%E2%99%A5_Donate-via_email-F59E0B?style=for-the-badge&logo=gmail&logoColor=white)](mailto:harrishero2003@gmail.com?subject=SwarmView%20donation)

## License

[MIT](LICENSE) © Mohammad Harris
