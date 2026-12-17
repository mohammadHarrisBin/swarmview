# SwarmView Android overlay bridge

Native Kotlin accessibility service that lets the SwarmView `executor` agent control a real Android phone's foreground UI — with event-driven cursors, target boxes, reasoning pills and ripples drawn on a non-touchable `TYPE_ACCESSIBILITY_OVERLAY`. It is built **separately** from the pnpm workspace (not a pnpm package).

> **Build status:** the Kotlin sources are complete against the protocol in `packages/protocol/src/index.ts`, but this APK has **not been compiled** in the current environment (no JDK / Android SDK installed here). Build it on a machine with JDK 17 + Android SDK 34 (or Android Studio Ladybug+).

## What it does

| Piece | File | Responsibility |
| --- | --- | --- |
| Accessibility service | `app/src/main/java/com/swarmview/overlay/SwarmAccessibilityService.kt` | Reads `rootInActiveWindow`, registers interactive nodes as normalized Set-of-Mark targets (`REGISTER_TARGETS`, `source:"android"`), owns the overlay, and dispatches one guarded gesture at a time for `BRIDGE_EXECUTE`. |
| Overlay view | `app/src/main/java/com/swarmview/overlay/AgentOverlayView.kt` | Draws targets, per-role cursors, boxes, reasoning chips and ripples strictly from validated `AgentEvent`s received over the WebSocket. No animation loop, no synthetic cursor motion: when the bridge is offline or killed, cursors freeze and ripples/boxes are cleared. |
| WebSocket client | `app/src/main/java/com/swarmview/overlay/WsBridgeClient.kt` | Connects to `ws://<server>:8787/stream?client=android`, sends `BRIDGE_HELLO` on open, parses `BRIDGE_STATE`, `BRIDGE_EXECUTE`, `HELLO` and broadcast `AgentEvent`s, forwards `REGISTER_TARGETS` / `BRIDGE_ACK`, reconnects with backoff. |
| Setup / safety panel | `app/src/main/java/com/swarmview/overlay/MainActivity.kt` | Server URL, device DRY_RUN switch (default **ON**), local stop switch (default OFF), accessibility-service status and live bridge status. |
| Manifest / config | `AndroidManifest.xml`, `res/xml/accessibility_service_config.xml` | `BIND_ACCESSIBILITY_SERVICE`, `canPerformGestures`, `canRetrieveWindowContent`, `flagReportViewIds`, `flagRetrieveInteractiveWindows`, `flagIncludeNotImportantViews`, `INTERNET`. |

## Server → device protocol

- `BRIDGE_EXECUTE { signalId, eventId, seq, role:"executor", action, targetId, x, y, text?, dryRun:false, killSwitch:false }` — actions: `TAP`, `SCROLL`, `TEXT_INPUT`, `BACK`, `OPEN_APP`.
- `BRIDGE_STATE { killSwitch, dryRun, scenario, goal, paused }` — pushed on connect and on every server state/lock change.
- Broadcast `AgentEvent`s are drawn by the overlay.

## Local safety guards (re-checked on the device before every gesture)

`handleExecute` answers `BRIDGE_ACK FAIL` with a reason and never touches the screen unless **all** of these hold:

1. `role === "executor"`, `dryRun === false`, `killSwitch === false` on the execute message;
2. latest server `BRIDGE_STATE` has `killSwitch === false`, `dryRun === false`, `paused === false`, `scenario === "phone"`;
3. device **DRY_RUN** switch is off (`device_dry_run`), device **local stop** is off (`local_stop`);
4. WebSocket is connected;
5. the local single-gesture mutex is free (`gesture_in_flight` otherwise) — only one physical gesture runs at a time even if the server misbehaves.

With device DRY_RUN on (the default), the server's dry-run already stops before dispatch; even if it did send `BRIDGE_EXECUTE`, the device rejects it.

## Build

Requirements: JDK 17, Android SDK Platform 34 + Build-Tools, Gradle 8.7+ (or Android Studio). `local.properties` should point `sdk.dir` at your SDK.

```bash
cd apps/android-overlay
# Option A — Android Studio: open the folder, let it sync, Run ▶
# Option B — CLI (needs a Gradle 8.7+ installation; wrapper jar is not committed):
gradle assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The module does not use AndroidX (`android.useAndroidX=false`); its only dependency is OkHttp 4.12.

## First run

1. Install and open **SwarmView Overlay**, set the server URL (emulator: `ws://10.0.2.2:8787/stream?client=android`; physical phone: `ws://<your-computer-LAN-IP>:8787/stream?client=android`) and tap **Save & reconnect bridge**.
2. Tap **Open accessibility settings** → enable **SwarmView Overlay Bridge**. The overlay status chip appears and the panel shows `Connected · …`.
3. Start the server (`pnpm --filter server start`, or `pnpm dev`) and web stage (`/stage`). `/health` reports `androidBridgeConnected: true` and `androidDevice`.
4. Keep device DRY_RUN on for the first run: the server's dry-run draws ripples only; nothing is tapped. For live gestures, turn server DRY_RUN off (`SET_DRY_RUN false`), switch device DRY_RUN off, make sure the kill switch is clear and the goal is set — only then does the executor's `BRIDGE_EXECUTE` pass the device guards.

The switch to the Android target source is automatic on the server: while the bridge is connected and has registered at least one target, `engine.activePhoneSource()` prefers `android` over the web simulated phone.

## Known limitations

- **`FLAG_SECURE` / restricted views** (banking, payments, DRM video, some password screens) are not visible to accessibility services: the scanner simply sees no nodes there and the loop safely holds (`UNKNOWN_TARGET` / no target found); it does not try to bypass the restriction.
- **One physical gesture at a time** — enforced by the server executor lock *and* the device `gestureBusy` mutex; concurrent requests are ACKed `FAIL gesture_in_flight`.
- **Sideloading**: install via `adb` or a file manager. Android 13+ may block sideloaded apps from enabling accessibility until you allow **Restricted Settings** for the app (App info → ⋮ → Allow restricted settings).
- **Screen coordinates**: normalized `[0, 1]` relative to the full screen (`resources.displayMetrics`); gesture paths use the same normalized→pixel mapping.
- **Destructive targets**: any node whose label matches the high-stakes pattern (factory reset, wipe, uninstall, pay/send money, delete, remove account, change password/PIN, lock screen) or whose view id looks destructive is classified `kind:"danger"` and is vetoed by the server's deterministic Risk worker (`FORBIDDEN_TARGET`) before any `BRIDGE_EXECUTE` is sent.
- **`OPEN_APP`** resolves `targetId` as a package name or by matching the launcher label (e.g. `app_settings` → Settings); it needs the `<queries>` launcher intent block in the manifest (included).
- **`TEXT_INPUT`** dispatches a focus tap, waits briefly, then uses `ACTION_SET_TEXT` on the focused/found editable node using a background worker thread.
