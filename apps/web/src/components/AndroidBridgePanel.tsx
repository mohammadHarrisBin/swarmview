import { useEffect, useState } from "react";
import type { HealthResponse } from "@swarmview/protocol";
import type { ConnectionState } from "../lib/useSwarmSocket";

export interface AndroidBridgePanelProps {
  health: HealthResponse | null;
  connection: ConnectionState;
  onSetDryRun: (value: boolean) => void;
}

export function AndroidBridgePanel({ health, connection, onSetDryRun }: AndroidBridgePanelProps) {
  const [confirmLive, setConfirmLive] = useState(false);
  const dryRun = health?.dryRun ?? true;
  const connected = health?.androidBridgeConnected ?? false;
  const device = health?.androidDevice ?? null;
  const wsConnected = connection === "connected";
  const wsHost = typeof window !== "undefined" ? window.location.hostname : "localhost";

  useEffect(() => {
    if (dryRun) setConfirmLive(false);
  }, [dryRun]);

  return (
    <div className="sv-panel-stack">
      <section className="sv-panel-block">
        <div className="sv-panel-kicker">ANDROID BRIDGE</div>
        <div className={`sv-bridge-state ${connected ? "sv-bridge-state--online" : ""}`}>
          <span className="sv-bridge-dot" />
          <div>
            <strong>{connected ? "Bridge connected" : "No Android bridge connected"}</strong>
            <p>
              {connected
                ? `${device?.model ?? "Android device"} · Android ${device?.androidVersion ?? "?"}`
                : "Open the SwarmView overlay app on your phone and connect it to this server."}
            </p>
          </div>
        </div>
        <dl className="sv-kv">
          <div><dt>Server</dt><dd className="sv-mono">ws://{wsHost}:8787/stream?client=android</dd></div>
          <div><dt>Bridge targets</dt><dd>{health?.targets.android ?? 0} screen nodes</dd></div>
          <div><dt>Web targets</dt><dd>{health?.targets.web ?? 0} (ignored while Android targets exist)</dd></div>
          <div><dt>Last screen</dt><dd>{device?.packageName ?? "—"}</dd></div>
        </dl>
      </section>

      <section className="sv-panel-block">
        <div className="sv-panel-kicker">GESTURE SAFETY</div>
        {dryRun ? (
          <>
            <p className="sv-panel-help">
              DRY_RUN is ON. Incoming executor events draw the cursors and ripples on your phone, but <code>dispatchGesture()</code> is never called.
            </p>
            {!confirmLive ? (
              <button type="button" className="sv-ghost-btn sv-ghost-btn--warn" disabled={!wsConnected} onClick={() => setConfirmLive(true)}>
                Arm live gestures…
              </button>
            ) : (
              <div className="sv-confirm-box">
                <strong>Set DRY_RUN = false on the server?</strong>
                <p>
                  The executor may then dispatch real taps on your phone while it holds the single lock. Kill switch still aborts everything. Trading never goes live.
                </p>
                <div className="sv-confirm-actions">
                  <button type="button" className="sv-danger-btn" disabled={!wsConnected} onClick={() => onSetDryRun(false)}>
                    Confirm live gestures
                  </button>
                  <button type="button" className="sv-ghost-btn" onClick={() => setConfirmLive(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="sv-confirm-box sv-confirm-box--live">
            <strong>LIVE gestures armed · DRY_RUN = false</strong>
            <p>
              Real taps require: connected Android bridge, executor lock held, killSwitch false and the phone&apos;s local gesture mutex free. Local device DRY_RUN toggle must also be off.
            </p>
            <button type="button" className="sv-ghost-btn" disabled={!wsConnected} onClick={() => onSetDryRun(true)}>
              Re-enable DRY_RUN
            </button>
          </div>
        )}
      </section>

      <section className="sv-panel-block">
        <div className="sv-panel-kicker">CONNECT A PHONE</div>
        <ol className="sv-steps">
          <li>Install the overlay APK on the phone: <code>adb install -r app-debug.apk</code>. Sideloaded APKs on Android 13+ need <em>Allow restricted settings</em> before enabling the accessibility service.</li>
          <li>Open <strong>SwarmView Overlay</strong>, enter <code>ws://{wsHost}:8787/stream</code> (your computer&apos;s LAN IP), keep <strong>Dry-Run</strong> ON and press Connect.</li>
          <li>Tap <strong>Open Accessibility Settings</strong> and enable <strong>SwarmView Overlay</strong>. The transparent overlay and screen-tree scanner start automatically.</li>
          <li>Come back here: bridge status turns online and the Scanner reads real screen nodes. Press <strong>Run goal</strong> to watch the four agents work.</li>
        </ol>
        <p className="sv-panel-help sv-panel-help--dim">
          Google Play restricts apps that use Accessibility for autonomous control; this bridge is a sideloaded developer build, not a Play-distributed product.
        </p>
      </section>
    </div>
  );
}
