import { useCallback, useEffect, useRef, useState } from "react";
import type { HealthResponse, NetworkResponse } from "@swarmview/protocol";
import { fetchNetwork, getServerBaseUrl } from "../lib/api";
import type { ConnectionState } from "../lib/useSwarmSocket";

export interface AndroidBridgePanelProps {
  health: HealthResponse | null;
  connection: ConnectionState;
  onSetDryRun: (value: boolean) => void;
  onResetKill?: () => void;
}

/** Base address shown to the user, e.g. ws://192.168.1.10:8787 (never localhost/127.0.0.1). */
function pickAddress(network: NetworkResponse | null): string | null {
  if (network?.primary) return network.primary;
  return null;
}

export function AndroidBridgePanel({ health, connection, onSetDryRun, onResetKill }: AndroidBridgePanelProps) {
  const [confirmLive, setConfirmLive] = useState(false);
  const [network, setNetwork] = useState<NetworkResponse | null>(null);
  const [networkError, setNetworkError] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const dryRun = health?.dryRun ?? true;
  const connected = health?.androidBridgeConnected ?? false;
  const device = health?.androidDevice ?? null;
  const wsConnected = connection === "connected";
  const killSwitch = health?.killSwitch ?? false;
  const liveDeviceDryRun =
    typeof health?.deviceDryRun === "boolean"
      ? health.deviceDryRun
      : typeof device?.deviceDryRun === "boolean"
        ? device.deviceDryRun
        : null;
  const deviceReportsDryRun = liveDeviceDryRun !== null;
  const deviceDryRunOn = liveDeviceDryRun === true || device?.localStop === true;
  const deviceDryRunOff = connected && deviceReportsDryRun && !deviceDryRunOn;
  const checklist: Array<{
    ok: boolean;
    label: string;
    fix: string;
    actionLabel?: string;
    onAction?: () => void;
    actionDisabled?: boolean;
  }> = [
    {
      ok: !dryRun,
      label: "Server DRY_RUN is OFF",
      fix: dryRun ? "Server is in safe dry-run mode. Flip it off to allow real taps." : "Server allows real gestures.",
      actionLabel: dryRun ? "Turn DRY_RUN OFF" : "Turn DRY_RUN ON",
      onAction: () => onSetDryRun(!dryRun),
      actionDisabled: !wsConnected,
    },
    {
      ok: deviceDryRunOff,
      label: "Phone Device DRY_RUN is OFF",
      fix: !connected
        ? "Connect the phone first."
        : !deviceReportsDryRun
          ? "The phone app is an old build. Install the new APK so it reports its Device DRY_RUN state."
          : deviceDryRunOn
            ? device?.localStop
              ? "On the phone: turn Local stop OFF and Device DRY_RUN OFF."
              : "On the phone: flip Device DRY_RUN OFF in the SwarmView app."
            : "Phone allows real taps.",
    },
    {
      ok: !killSwitch,
      label: "Kill switch is clear",
      fix: killSwitch ? "Global kill switch is engaged and blocks all actions." : "Kill switch is off.",
      ...(killSwitch && onResetKill
        ? { actionLabel: "Reset Kill Switch", onAction: onResetKill, actionDisabled: !wsConnected }
        : {}),
    },
    {
      ok: connected,
      label: "Phone is connected",
      fix: connected
        ? `Connected to ${device?.model ?? "Android device"}${device?.packageName ? ` (${device.packageName})` : ""}.`
        : "Open the SwarmView app on your phone and tap Connect.",
    },
  ];
  const allReady = checklist.every((item) => item.ok);

  useEffect(() => {
    if (dryRun) setConfirmLive(false);
  }, [dryRun]);

  // Refresh the LAN address while the panel is open (Wi-Fi can change at any time).
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const info = await fetchNetwork();
        if (cancelled) return;
        setNetwork(info);
        setNetworkError(false);
      } catch {
        if (!cancelled) setNetworkError(true);
      }
    };
    void load();
    const timer = window.setInterval(load, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const primary = pickAddress(network);
  const emulatorUrl = `ws://10.0.2.2:${network?.port ?? 8787}`;

  const copyAddress = useCallback(async () => {
    if (!primary) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(primary);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const area = document.createElement("textarea");
        area.value = primary;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand("copy");
        document.body.removeChild(area);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    }
  }, [primary]);

  return (
    <div className="sv-panel-stack">
      <section className="sv-panel-block sv-phone-connect">
        <div className="sv-panel-kicker">PHONE CONNECTION</div>
        {connected ? (
          <div className="sv-bridge-state sv-bridge-state--online sv-phone-connected">
            <span className="sv-bridge-dot" />
            <div>
              <strong>Phone connected</strong>
              <p>
                {device?.model ?? "Android device"} · Android {device?.androidVersion ?? "?"} · {health?.targets.android ?? 0} screen nodes
                {device?.packageName ? ` · ${device.packageName}` : ""}
              </p>
            </div>
          </div>
        ) : (
          <div className="sv-bridge-state">
            <span className="sv-bridge-dot" />
            <div>
              <strong>No phone connected</strong>
              <p>
                Open the SwarmView app on your phone and tap <strong>Connect</strong>. It finds this computer by itself when both are on the same Wi-Fi.
              </p>
            </div>
          </div>
        )}

        {network ? (
          primary ? (
            <>
              <div className="sv-phone-address-row">
                <code className="sv-phone-address" aria-label="Address for the phone">
                  {primary}
                </code>
                <button
                  type="button"
                  className={`sv-ghost-btn sv-copy-btn ${copied ? "sv-copy-btn--done" : ""}`}
                  onClick={() => void copyAddress()}
                  title="Copy this address"
                >
                  {copied ? "Copied" : "Copy address"}
                </button>
              </div>
              <p className="sv-panel-help">
                The app normally finds this address by itself. If it does not, paste it into the <strong>Server address</strong> field in the app.
              </p>
              {network.addresses.length > 1 ? (
                <p className="sv-panel-help sv-panel-help--dim">
                  Other network addresses: {network.addresses.slice(1).map((ip) => `ws://${ip}:${network.port}`).join(", ")}
                </p>
              ) : null}
            </>
          ) : (
            <p className="sv-panel-help">
              This computer has no Wi-Fi or LAN address right now. Connect it to the same Wi-Fi as the phone. For the Android emulator use <code>{emulatorUrl}</code>.
            </p>
          )
        ) : (
          <p className="sv-panel-help">
            {networkError
              ? `Could not read this computer's address from the server (${getServerBaseUrl()}). Check that the server is running.`
              : "Reading this computer's network address…"}
          </p>
        )}

        {!connected ? (
          <p className="sv-panel-help sv-panel-help--dim">
            If the phone still does not connect: check that both devices use the same Wi-Fi (not a guest network), and allow SwarmView Server through the Windows Firewall on private networks (UDP {network?.discoveryPort ?? 47899} and TCP {network?.port ?? 8787}).
          </p>
        ) : null}
      </section>

      <section className="sv-panel-block">
        <div className="sv-panel-kicker">REAL-TAP CHECKLIST</div>
        <p className="sv-panel-help">
          {allReady
            ? "All four checks pass. The phone can make real taps when the executor runs a step."
            : "Real taps need all four checks. Each red line tells you exactly what to change."}
        </p>
        <ul className="sv-steps" style={{ listStyle: "none", paddingLeft: 0, margin: "8px 0" }}>
          {checklist.map((item) => (
            <li
              key={item.label}
              style={{
                marginBottom: 8,
                padding: "8px 10px",
                borderRadius: 8,
                background: item.ok ? "#EAF7EF" : "#FFF4D6",
                borderLeft: `4px solid ${item.ok ? "#0B7A3E" : "#B45309"}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ color: item.ok ? "#0B7A3E" : "#8A4B08", fontSize: "0.98em" }}>
                  {item.ok ? "✓" : "!"} {item.label}
                </strong>
                {item.actionLabel && item.onAction ? (
                  <button
                    type="button"
                    className={item.ok ? "sv-ghost-btn" : "sv-ghost-btn sv-ghost-btn--warn"}
                    style={{ padding: "3px 8px", fontSize: "0.82em", whiteSpace: "nowrap", width: "auto", flex: "0 0 auto" }}
                    disabled={item.actionDisabled}
                    onClick={item.onAction}
                  >
                    {item.actionLabel}
                  </button>
                ) : null}
              </div>
              <div style={{ color: "#334155", fontSize: "0.92em", marginTop: 2 }}>{item.fix}</div>
            </li>
          ))}
        </ul>
        {health ? (
          <p className="sv-panel-help sv-panel-help--dim">
            Server v{health.version ?? "?"}
            {health.startedAt ? ` · started ${health.startedAt}` : " · start time unknown (old build)"}
            {typeof health.uptimeSec === "number" ? ` · up ${health.uptimeSec}s` : ""}
            {health.pid ? ` · PID ${health.pid}` : ""}
            {device?.overlayReady === false ? " · phone overlay NOT attached" : ""}
          </p>
        ) : null}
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
                  The executor may then dispatch real taps on your phone while it holds the single lock. Kill switch still aborts everything.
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
        <div className="sv-panel-kicker">FIRST-TIME SETUP</div>
        <ol className="sv-steps">
          <li>Install the app once on the phone: <code>adb install -r app-debug.apk</code>. On Android 13+, allow <em>Restricted settings</em> for the app before you turn on Accessibility.</li>
          <li>Open <strong>SwarmView Overlay</strong>. If Accessibility is off, tap the big <strong>Turn on Accessibility</strong> button and switch on <strong>SwarmView Overlay</strong>.</li>
          <li>Tap <strong>Connect</strong>. The app finds this computer and connects. The status at the top of the app shows each step.</li>
        </ol>
        <p className="sv-panel-help sv-panel-help--dim">
          Google Play restricts apps that use Accessibility for autonomous control; this bridge is a sideloaded developer build, not a Play-distributed product.
        </p>
      </section>
    </div>
  );
}
