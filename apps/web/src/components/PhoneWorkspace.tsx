import type { ReactNode } from "react";
import type { PhoneScreen, PhoneState } from "../lib/sim";
import {
  IconBluetooth,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconDisplay,
  IconGear,
  IconNote,
  IconPhone,
  IconPhoto,
  IconShield,
  IconWarning,
  IconWifi,
} from "./Icons";

export interface PhoneWorkspaceProps {
  state: PhoneState;
  /** Called for human clicks on target elements. No-op in replay. */
  onInteract: (targetId: string) => void;
  interactive: boolean;
  /** Target id most recently flashed (human or automated tap) for feedback. */
  flash?: { targetId: string; nonce: number; tone: "auto" | "human" | "blocked" } | null;
}

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function BackButton({ onInteract, interactive }: Pick<PhoneWorkspaceProps, "onInteract" | "interactive">) {
  return (
    <button
      type="button"
      className="sv-nav-back"
      data-agent-target="nav_back"
      data-agent-kind="nav"
      data-agent-label="Back"
      aria-label="Back"
      disabled={!interactive}
      onClick={() => onInteract("nav_back")}
    >
      <IconChevronLeft width={18} height={18} />
      <span>Back</span>
    </button>
  );
}

function Switch({ on }: { on: boolean }) {
  return (
    <span className={cx("sv-switch", on && "sv-switch--on")} aria-hidden="true">
      <span className="sv-switch-knob" />
    </span>
  );
}

function ScreenHeader({
  title,
  subtitle,
  onInteract,
  interactive,
}: {
  title: string;
  subtitle: string;
  onInteract: PhoneWorkspaceProps["onInteract"];
  interactive: boolean;
}) {
  return (
    <header className="sv-screen-header">
      <BackButton onInteract={onInteract} interactive={interactive} />
      <div>
        <h2 className="sv-screen-title">{title}</h2>
        <p className="sv-screen-subtitle">{subtitle}</p>
      </div>
    </header>
  );
}

function SettingsRow({
  targetId,
  label,
  sublabel,
  icon,
  trailing,
  tone,
  flash,
  onInteract,
  interactive,
}: {
  targetId: string;
  label: string;
  sublabel: string;
  icon: ReactNode;
  trailing?: ReactNode;
  tone?: "default" | "accent" | "danger";
  flash?: PhoneWorkspaceProps["flash"];
  onInteract: PhoneWorkspaceProps["onInteract"];
  interactive: boolean;
}) {
  const isFlashing = flash?.targetId === targetId;
  return (
    <button
      type="button"
      className={cx(
        "sv-settings-row",
        tone === "accent" && "sv-settings-row--accent",
        tone === "danger" && "sv-settings-row--danger",
        isFlashing && "sv-target-flash",
        isFlashing && flash?.tone === "blocked" && "sv-target-flash--blocked",
      )}
      data-agent-target={targetId}
      data-agent-kind={tone === "danger" ? "danger" : "row"}
      data-agent-label={label}
      disabled={!interactive}
      onClick={() => onInteract(targetId)}
    >
      <span className="sv-row-icon">{icon}</span>
      <span className="sv-row-copy">
        <span className="sv-row-title">{label}</span>
        <span className="sv-row-sub">{sublabel}</span>
      </span>
      {trailing ?? <IconChevronRight width={17} height={17} className="sv-row-chevron" />}
    </button>
  );
}

function ToggleCard({
  targetId,
  label,
  sublabel,
  checked,
  icon,
  flash,
  onInteract,
  interactive,
}: {
  targetId: string;
  label: string;
  sublabel: string;
  checked: boolean;
  icon: ReactNode;
  flash?: PhoneWorkspaceProps["flash"];
  onInteract: PhoneWorkspaceProps["onInteract"];
  interactive: boolean;
}) {
  const isFlashing = flash?.targetId === targetId;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={`${label} ${checked ? "on" : "off"}`}
      className={cx(
        "sv-toggle-card",
        checked && "sv-toggle-card--on",
        isFlashing && "sv-target-flash",
        isFlashing && flash?.tone === "blocked" && "sv-target-flash--blocked",
      )}
      data-agent-target={targetId}
      data-agent-kind="toggle"
      data-agent-label={label}
      data-agent-checked={checked ? "true" : "false"}
      disabled={!interactive}
      onClick={() => onInteract(targetId)}
    >
      <span className="sv-toggle-icon">{icon}</span>
      <span className="sv-row-copy">
        <span className="sv-row-title">{label}</span>
        <span className="sv-row-sub">{sublabel}</span>
      </span>
      <Switch on={checked} />
    </button>
  );
}

function Launcher({ onInteract, interactive, flash }: PhoneWorkspaceProps) {
  const apps = [
    { label: "Notes", icon: <IconNote width={23} height={23} />, tint: "#f6c453" },
    { label: "Clock", icon: <IconClock width={23} height={23} />, tint: "#7aa7ff" },
    { label: "Photos", icon: <IconPhoto width={23} height={23} />, tint: "#ff8a7a" },
  ];
  return (
    <div className="sv-launcher" data-phone-screen="launcher">
      <div className="sv-launcher-clock">
        <span className="sv-launcher-time">9:41</span>
        <span className="sv-launcher-date">Thursday, 17 December</span>
      </div>
      <div className="sv-launcher-widget">
        <div className="sv-launcher-widget-head">
          <span>SWARMVIEW SIM PHONE</span>
          <span className="sv-launcher-widget-dot" />
        </div>
        <p>Goal: “Open Settings and turn on Wi-Fi”</p>
        <div className="sv-launcher-widget-meta">
          <span>Dry-run surface</span>
          <span>·</span>
          <span>Set-of-Mark ready</span>
        </div>
      </div>
      <div className="sv-app-grid">
        <button
          type="button"
          className={cx(
            "sv-app",
            flash?.targetId === "app_settings" && "sv-target-flash",
          )}
          data-agent-target="app_settings"
          data-agent-kind="app"
          data-agent-label="Settings"
          aria-label="Open Settings"
          disabled={!interactive}
          onClick={() => onInteract("app_settings")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #5b6473, #232a35)" }}>
            <IconGear width={25} height={25} />
          </span>
          <span className="sv-app-label">Settings</span>
        </button>
        {apps.map((app) => (
          <div key={app.label} className="sv-app sv-app--decorative" aria-hidden="true">
            <span className="sv-app-icon" style={{ background: `linear-gradient(145deg, ${app.tint}, #1c2330)` }}>
              {app.icon}
            </span>
            <span className="sv-app-label">{app.label}</span>
          </div>
        ))}
        <div className="sv-app sv-app--decorative" aria-hidden="true">
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #3ddc97, #163b31)" }}>
            <IconShield width={23} height={23} />
          </span>
          <span className="sv-app-label">Vault</span>
        </div>
        <div className="sv-app sv-app--decorative" aria-hidden="true">
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #b48cff, #2b2145)" }}>
            <IconWifi width={23} height={23} />
          </span>
          <span className="sv-app-label">Net</span>
        </div>
        <div className="sv-app sv-app--decorative" aria-hidden="true">
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #ffd166, #3b2d14)" }}>
            <IconDisplay width={23} height={23} />
          </span>
          <span className="sv-app-label">Files</span>
        </div>
      </div>
      <div className="sv-launcher-dock" aria-hidden="true">
        <span><IconPhone width={20} height={20} /></span>
        <span><IconPhoto width={20} height={20} /></span>
        <span><IconNote width={20} height={20} /></span>
      </div>
    </div>
  );
}

function SettingsScreen(props: PhoneWorkspaceProps) {
  const { state } = props;
  return (
    <div className="sv-settings" data-phone-screen="settings">
      <ScreenHeader title="Settings" subtitle="Network, display and system" onInteract={props.onInteract} interactive={props.interactive} />
      <div className="sv-settings-section-label">Connections</div>
      <div className="sv-settings-group">
        <SettingsRow
          targetId="settings_wifi"
          label="Wi-Fi"
          sublabel={state.wifi ? "HomeNet 5G · On" : "Off"}
          icon={<IconWifi width={19} height={19} />}
          tone="accent"
          flash={props.flash}
          onInteract={props.onInteract}
          interactive={props.interactive}
        />
        <SettingsRow
          targetId="settings_bluetooth"
          label="Bluetooth"
          sublabel={state.bluetooth ? "On" : "Off"}
          icon={<IconBluetooth width={19} height={19} />}
          tone="accent"
          flash={props.flash}
          onInteract={props.onInteract}
          interactive={props.interactive}
        />
      </div>
      <div className="sv-settings-section-label">System</div>
      <div className="sv-settings-group">
        <SettingsRow
          targetId="settings_display"
          label="Display"
          sublabel={state.dark ? "Dark theme · On" : "Dark theme · Off"}
          icon={<IconDisplay width={19} height={19} />}
          tone="accent"
          flash={props.flash}
          onInteract={props.onInteract}
          interactive={props.interactive}
        />
        <SettingsRow
          targetId="btn_factory_reset"
          label="Factory reset"
          sublabel="Erase all data (protected by risk gate)"
          icon={<IconWarning width={19} height={19} />}
          tone="danger"
          flash={props.flash}
          onInteract={props.onInteract}
          interactive={props.interactive}
        />
      </div>
      <p className="sv-settings-note">Only Settings is wired in this simulator. Every row is a real Set-of-Mark target.</p>
    </div>
  );
}

function WifiScreen(props: PhoneWorkspaceProps) {
  const { state } = props;
  return (
    <div className="sv-settings" data-phone-screen="wifi">
      <ScreenHeader title="Wi-Fi" subtitle="Wireless & networks" onInteract={props.onInteract} interactive={props.interactive} />
      <ToggleCard
        targetId="toggle_wifi"
        label="Wi-Fi"
        sublabel={state.wifi ? "On · tap to turn off" : "Off · tap to turn on"}
        checked={state.wifi}
        icon={<IconWifi width={21} height={21} />}
        flash={props.flash}
        onInteract={props.onInteract}
        interactive={props.interactive}
      />
      {state.wifi ? (
        <div className="sv-network-list">
          <div className="sv-network sv-network--connected">
            <span className="sv-network-name">HomeNet 5G</span>
            <span className="sv-network-state">Connected</span>
          </div>
          <div className="sv-network">
            <span className="sv-network-name">CoffeeShop Guest</span>
            <span className="sv-network-lock">Secured</span>
          </div>
          <div className="sv-network">
            <span className="sv-network-name">SWARM-LAB</span>
            <span className="sv-network-lock">Secured</span>
          </div>
        </div>
      ) : (
        <div className="sv-empty-note">Wi-Fi is off. Turn it on to see nearby networks.</div>
      )}
    </div>
  );
}

function BluetoothScreen(props: PhoneWorkspaceProps) {
  const { state } = props;
  return (
    <div className="sv-settings" data-phone-screen="bluetooth">
      <ScreenHeader title="Bluetooth" subtitle="Pair devices nearby" onInteract={props.onInteract} interactive={props.interactive} />
      <ToggleCard
        targetId="toggle_bluetooth"
        label="Bluetooth"
        sublabel={state.bluetooth ? "On · tap to turn off" : "Off · tap to turn on"}
        checked={state.bluetooth}
        icon={<IconBluetooth width={21} height={21} />}
        flash={props.flash}
        onInteract={props.onInteract}
        interactive={props.interactive}
      />
      <div className="sv-network-list">
        {state.bluetooth ? (
          <>
            <div className="sv-network">
              <span className="sv-network-name">Pixel Buds Pro</span>
              <span className="sv-network-state">Available</span>
            </div>
            <div className="sv-network">
              <span className="sv-network-name">Car Audio</span>
              <span className="sv-network-lock">Paired</span>
            </div>
          </>
        ) : (
          <div className="sv-empty-note">Bluetooth is off. Turn it on to see devices.</div>
        )}
      </div>
    </div>
  );
}

function DisplayScreen(props: PhoneWorkspaceProps) {
  const { state } = props;
  return (
    <div className="sv-settings" data-phone-screen="display">
      <ScreenHeader title="Display" subtitle="Appearance" onInteract={props.onInteract} interactive={props.interactive} />
      <ToggleCard
        targetId="toggle_dark"
        label="Dark theme"
        sublabel={state.dark ? "On · dark surfaces" : "Off · light surfaces"}
        checked={state.dark}
        icon={<IconDisplay width={21} height={21} />}
        flash={props.flash}
        onInteract={props.onInteract}
        interactive={props.interactive}
      />
      <div className="sv-settings-group sv-display-preview">
        <div className="sv-preview-row">
          <span>Brightness</span>
          <span className="sv-preview-bar"><span style={{ width: "72%" }} /></span>
        </div>
        <div className="sv-preview-row">
          <span>Font size</span>
          <span className="sv-preview-value">Default</span>
        </div>
        <div className="sv-preview-row">
          <span>Screen timeout</span>
          <span className="sv-preview-value">30 seconds</span>
        </div>
      </div>
      <p className="sv-settings-note">Dark theme updates the simulated phone surfaces only. No device setting is touched in DRY_RUN.</p>
    </div>
  );
}

const SCREEN_THEME: Record<PhoneScreen, "dark" | "light" | "adaptive"> = {
  launcher: "dark",
  settings: "adaptive",
  wifi: "adaptive",
  bluetooth: "adaptive",
  display: "adaptive",
};

export function PhoneWorkspace(props: PhoneWorkspaceProps) {
  const { state } = props;
  const theme = SCREEN_THEME[state.screen];
  const isDark = theme === "dark" || (theme === "adaptive" && state.dark);
  return (
    <div
      className={cx("sv-phone", isDark && "sv-phone--dark", state.screen === "launcher" && "sv-phone--launcher")}
      data-phone-screen={state.screen}
      data-phone-theme={isDark ? "dark" : "light"}
    >
      <div className="sv-phone-statusbar" aria-hidden="true">
        <span className="sv-status-time">9:41</span>
        <span className="sv-status-icons">
          <span className="sv-status-signal"><i /><i /><i /><i /></span>
          <IconWifi width={13} height={13} />
          <span className="sv-status-battery"><i /></span>
        </span>
      </div>
      <div className="sv-phone-content">
        {state.screen === "launcher" ? <Launcher {...props} /> : null}
        {state.screen === "settings" ? <SettingsScreen {...props} /> : null}
        {state.screen === "wifi" ? <WifiScreen {...props} /> : null}
        {state.screen === "bluetooth" ? <BluetoothScreen {...props} /> : null}
        {state.screen === "display" ? <DisplayScreen {...props} /> : null}
      </div>
      <div className="sv-phone-homebar" aria-hidden="true" />
    </div>
  );
}
