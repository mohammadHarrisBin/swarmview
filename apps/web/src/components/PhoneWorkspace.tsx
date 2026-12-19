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
  IconZap,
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

function Launcher(props: PhoneWorkspaceProps) {
  const { onInteract, interactive, flash } = props;
  return (
    <div className="sv-launcher" data-phone-screen="launcher">
      <div className="sv-launcher-clock">
        <span className="sv-launcher-time">10:42</span>
        <span className="sv-launcher-date">SwarmView Control Phone</span>
      </div>

      <div className="sv-app-grid">
        {/* WhatsApp App */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_whatsapp" && "sv-target-flash")}
          data-agent-target="app_whatsapp"
          data-agent-kind="app"
          data-agent-label="WhatsApp"
          disabled={!interactive}
          onClick={() => onInteract("app_whatsapp")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #25D366, #128C7E)" }}>
            💬
          </span>
          <span className="sv-app-label">WhatsApp</span>
        </button>

        {/* Settings App */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_settings" && "sv-target-flash")}
          data-agent-target="app_settings"
          data-agent-kind="app"
          data-agent-label="Settings"
          disabled={!interactive}
          onClick={() => onInteract("app_settings")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #5b6473, #232a35)" }}>
            <IconGear width={25} height={25} />
          </span>
          <span className="sv-app-label">Settings</span>
        </button>

        {/* Notes App */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_notes" && "sv-target-flash")}
          data-agent-target="app_notes"
          data-agent-kind="app"
          data-agent-label="Notes"
          disabled={!interactive}
          onClick={() => onInteract("app_notes")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #f6c453, #b8860b)" }}>
            <IconNote width={23} height={23} />
          </span>
          <span className="sv-app-label">Notes</span>
        </button>

        {/* Clock & Timer App */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_clock" && "sv-target-flash")}
          data-agent-target="app_clock"
          data-agent-kind="app"
          data-agent-label="Clock & Timer"
          disabled={!interactive}
          onClick={() => onInteract("app_clock")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #8b5cf6, #4c1d95)" }}>
            <IconClock width={24} height={24} />
          </span>
          <span className="sv-app-label">Clock</span>
        </button>

        {/* Browser App */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_browser" && "sv-target-flash")}
          data-agent-target="app_browser"
          data-agent-kind="app"
          data-agent-label="Browser"
          disabled={!interactive}
          onClick={() => onInteract("app_browser")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #7aa7ff, #1c3d99)" }}>
            🌐
          </span>
          <span className="sv-app-label">Browser</span>
        </button>

        {/* MetaTrader 5 (Trade jobs) */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_mt5" && "sv-target-flash")}
          data-agent-target="app_mt5"
          data-agent-kind="app"
          data-agent-label="MetaTrader 5"
          disabled={!interactive}
          onClick={() => onInteract("app_mt5")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #3b4a5c, #10151d)" }}>
            📈
          </span>
          <span className="sv-app-label">MT5</span>
        </button>

        {/* Blocked App Demo (Crypto Wallet) */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_wallet" && "sv-target-flash--blocked")}
          data-agent-target="app_wallet"
          data-agent-kind="danger"
          data-agent-label="CryptoWallet"
          disabled={!interactive}
          onClick={() => onInteract("app_wallet")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #ff3b5c, #800016)" }}>
            🔒
          </span>
          <span className="sv-app-label">Wallet</span>
        </button>

        {/* Blocked App Demo (Bank App) */}
        <button
          type="button"
          className={cx("sv-app", flash?.targetId === "app_bank" && "sv-target-flash--blocked")}
          data-agent-target="app_bank"
          data-agent-kind="danger"
          data-agent-label="BankApp"
          disabled={!interactive}
          onClick={() => onInteract("app_bank")}
        >
          <span className="sv-app-icon" style={{ background: "linear-gradient(145deg, #e63946, #4a0e17)" }}>
            🏦
          </span>
          <span className="sv-app-label">Bank</span>
        </button>
      </div>

      <div className="sv-launcher-hint">
        <span className="sv-launcher-hint-bar" aria-hidden="true" />
        Swipe up for the App Drawer
      </div>
    </div>
  );
}

function WhatsAppScreen(props: PhoneWorkspaceProps) {
  const { onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="whatsapp">
      <ScreenHeader title="WhatsApp" subtitle="Chats & Messages" onInteract={onInteract} interactive={interactive} />
      <div className="sv-whatsapp-list">
        <button
          type="button"
          className={cx("sv-chat-row", flash?.targetId === "chat_contact_1" && "sv-target-flash")}
          data-agent-target="chat_contact_1"
          data-agent-kind="row"
          data-agent-label="Mom / Team Chat"
          disabled={!interactive}
          onClick={() => onInteract("chat_contact_1")}
        >
          <div className="sv-chat-avatar">👤</div>
          <div className="sv-chat-copy">
            <div className="sv-chat-name">Mom / Team Chat</div>
            <div className="sv-chat-preview">Hey! Did you check the new layout?</div>
          </div>
          <div className="sv-chat-time">10:42 AM</div>
        </button>
      </div>
    </div>
  );
}

function ActiveChatScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="chat">
      <ScreenHeader title="Team Chat" subtitle="Online · WhatsApp" onInteract={onInteract} interactive={interactive} />

      <div className="sv-chat-view-messages">
        {state.chatMessages.map((msg, i) => (
          <div key={i} className={`sv-chat-bubble ${msg.sender === "me" ? "sv-chat-bubble--me" : "sv-chat-bubble--them"}`}>
            <div className="sv-chat-bubble-text">{msg.text}</div>
            <div className="sv-chat-bubble-time">{msg.time}</div>
          </div>
        ))}
      </div>

      <div className="sv-chat-input-row">
        <button
          type="button"
          className={cx("sv-chat-input-box", flash?.targetId === "input_chat_message" && "sv-target-flash")}
          data-agent-target="input_chat_message"
          data-agent-kind="input"
          data-agent-label="Message field"
          disabled={!interactive}
          onClick={() => onInteract("input_chat_message")}
        >
          {state.inputText ? state.inputText : "Type a message..."}
        </button>
        <button
          type="button"
          className={cx("sv-chat-send-icon", flash?.targetId === "btn_send_chat" && "sv-target-flash")}
          data-agent-target="btn_send_chat"
          data-agent-kind="button"
          data-agent-label="Send message"
          disabled={!interactive}
          onClick={() => onInteract("btn_send_chat")}
        >
          ➢
        </button>
      </div>
    </div>
  );
}

function NotesScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="notes">
      <ScreenHeader title="Notes" subtitle="Quick Memo" onInteract={onInteract} interactive={interactive} />
      <button
        type="button"
        className={cx("sv-notes-area", flash?.targetId === "input_note_body" && "sv-target-flash")}
        data-agent-target="input_note_body"
        data-agent-kind="input"
        data-agent-label="Note text"
        disabled={!interactive}
        onClick={() => onInteract("input_note_body")}
      >
        {state.notesText}
      </button>
    </div>
  );
}

function formatTimer(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function ClockScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  const statusText = `${formatTimer(state.timerSeconds)} · ${state.timerRunning ? "Running" : "Paused"}`;
  return (
    <div className="sv-settings" data-phone-screen="clock">
      <ScreenHeader title="Clock" subtitle="Timer" onInteract={onInteract} interactive={interactive} />
      <div
        className={cx("sv-timer-display", state.timerRunning && "sv-timer-display--running", flash?.targetId === "timer_status" && "sv-target-flash")}
        data-agent-target="timer_status"
        data-agent-kind="display"
        data-agent-label="Timer status"
        data-agent-checked={state.timerRunning ? "true" : "false"}
        data-agent-clickable="false"
      >
        <span className="sv-timer-value">{formatTimer(state.timerSeconds)}</span>
        <span className="sv-timer-state">{state.timerRunning ? "Running" : "Paused"}</span>
      </div>
      <div className="sv-timer-actions">
        <button
          type="button"
          className={cx("sv-timer-btn sv-timer-btn--primary", flash?.targetId === "btn_timer_start" && "sv-target-flash")}
          data-agent-target="btn_timer_start"
          data-agent-kind="button"
          data-agent-label="Start timer"
          disabled={!interactive}
          onClick={() => onInteract("btn_timer_start")}
        >
          Start
        </button>
        <button
          type="button"
          className={cx("sv-timer-btn", flash?.targetId === "btn_timer_pause" && "sv-target-flash")}
          data-agent-target="btn_timer_pause"
          data-agent-kind="button"
          data-agent-label="Pause timer"
          disabled={!interactive}
          onClick={() => onInteract("btn_timer_pause")}
        >
          Pause
        </button>
        <button
          type="button"
          className={cx("sv-timer-btn", flash?.targetId === "btn_timer_5" && "sv-target-flash")}
          data-agent-target="btn_timer_5"
          data-agent-kind="button"
          data-agent-label="5 minute timer"
          disabled={!interactive}
          onClick={() => onInteract("btn_timer_5")}
        >
          5 min
        </button>
        <button
          type="button"
          className={cx("sv-timer-btn", flash?.targetId === "btn_timer_reset" && "sv-target-flash")}
          data-agent-target="btn_timer_reset"
          data-agent-kind="button"
          data-agent-label="Reset timer"
          disabled={!interactive}
          onClick={() => onInteract("btn_timer_reset")}
        >
          Reset
        </button>
      </div>
      <div className="sv-empty-note">Timer status: {statusText}. The agent reads this label to check the timer.</div>
    </div>
  );
}

function BrowserScreen(props: PhoneWorkspaceProps) {
  const { onInteract, interactive } = props;
  return (
    <div className="sv-settings" data-phone-screen="browser">
      <ScreenHeader title="Browser" subtitle="Quick web search" onInteract={onInteract} interactive={interactive} />
      <div className="sv-empty-note">The browser is a simple demo page. Use Settings, WhatsApp, Notes or Clock for guided tasks.</div>
    </div>
  );
}

function BlockedAppsScreen(props: PhoneWorkspaceProps) {
  const { onInteract, interactive } = props;
  return (
    <div className="sv-settings" data-phone-screen="blocked_apps">
      <ScreenHeader title="Blocked Apps" subtitle="Protected by the risk gate" onInteract={onInteract} interactive={interactive} />
      <div className="sv-settings-group">
        <div className="sv-settings-row sv-settings-row--danger" data-agent-kind="danger">
          <span className="sv-row-icon"><IconShield width={19} height={19} /></span>
          <span className="sv-row-copy">
            <span className="sv-row-title">CryptoWallet</span>
            <span className="sv-row-sub">Wallet actions are always blocked</span>
          </span>
        </div>
        <div className="sv-settings-row sv-settings-row--danger" data-agent-kind="danger">
          <span className="sv-row-icon"><IconShield width={19} height={19} /></span>
          <span className="sv-row-copy">
            <span className="sv-row-title">BankApp</span>
            <span className="sv-row-sub">Payments are always blocked</span>
          </span>
        </div>
      </div>
      <div className="sv-empty-note">Blocked apps are listed here in the simulated phone. Edit the real list in Settings → Blocked Apps.</div>
    </div>
  );
}

function MetaTraderScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  const positions = state.mt5Positions ?? [];
  const positionsLine =
    positions.length === 0
      ? "Open positions: 0"
      : `Open positions: ${positions.length} · ${positions
          .map((p) => `${p.symbol} ${p.side} ${p.lot.toFixed(2)} SL ${p.sl.toFixed(2)} TP ${p.tp.toFixed(2)}`)
          .join(" · ")}`;
  const btn = (targetId: string, label: string, value: string, kind: string, tone?: string, disabled = false) => (
    <button
      type="button"
      className={cx(
        "sv-mt5-btn",
        tone === "buy" && "sv-mt5-btn--buy",
        tone === "sell" && "sv-mt5-btn--sell",
        tone === "ghost" && "sv-mt5-btn--ghost",
        flash?.targetId === targetId && "sv-target-flash",
      )}
      data-agent-target={targetId}
      data-agent-kind={kind}
      data-agent-label={label}
      disabled={!interactive || disabled}
      onClick={() => onInteract(targetId)}
    >
      <span className="sv-mt5-btn-label">{label}</span>
      {value ? <span className="sv-mt5-btn-value">{value}</span> : null}
    </button>
  );
  return (
    <div className="sv-settings sv-mt5" data-phone-screen="mt5">
      <ScreenHeader title="MetaTrader 5" subtitle="Demo account · DRY_RUN safe" onInteract={onInteract} interactive={interactive} />
      <div className="sv-mt5-symbol-row">
        <span className="sv-mt5-symbol">XAUUSD</span>
        <span className="sv-mt5-demo">DEMO</span>
        <span
          className="sv-mt5-demo"
          data-agent-target="mt5_account"
          data-agent-kind="display"
          data-agent-label="Account"
          data-agent-clickable="false"
        >
          Demo account
        </span>
      </div>

      <div className="sv-mt5-panel">
        <div
          className={cx("sv-mt5-positions", flash?.targetId === "mt5_positions" && "sv-target-flash")}
          data-agent-target="mt5_positions"
          data-agent-kind="display"
          data-agent-clickable="false"
          data-agent-label="Positions"
        >
          <div className="sv-mt5-panel-title">Open positions</div>
          <div className="sv-mt5-positions-line">{positionsLine}</div>
          {positions.map((position, index) => (
            <div key={index} className="sv-mt5-position-row">
              <span className={`sv-mt5-side sv-mt5-side--${position.side.toLowerCase()}`}>{position.side}</span>
              <span className="sv-mt5-pos-symbol">{position.symbol}</span>
              <span>{position.lot.toFixed(2)} lots</span>
              <span className="sv-mt5-pos-sl">SL {position.sl.toFixed(2)}</span>
              <span className="sv-mt5-pos-tp">TP {position.tp.toFixed(2)}</span>
              <button
                type="button"
                className="sv-mt5-close-btn"
                data-agent-target={`mt5_close_position_${index}`}
                data-agent-kind="button"
                data-agent-label="Close position"
                disabled={!interactive}
                onClick={() => onInteract(`mt5_close_position_${index}`)}
              >
                Close
              </button>
            </div>
          ))}
        </div>
        {state.mt5LastOrder ? (
          <div
            className="sv-mt5-result"
            data-agent-target="mt5_result"
            data-agent-kind="display"
            data-agent-clickable="false"
            data-agent-label="Last order"
          >
            {state.mt5LastOrder}
          </div>
        ) : null}
      </div>

      {!state.mt5TicketOpen && !state.mt5ConfirmOpen ? (
        <div className="sv-mt5-actions">
          {btn("mt5_new_order", "New Order", "Open the order ticket", "button")}
        </div>
      ) : null}

      {state.mt5TicketOpen && !state.mt5ConfirmOpen ? (
        <div className="sv-mt5-panel sv-mt5-ticket" data-agent-target="mt5_ticket" data-agent-kind="display" data-agent-clickable="false" data-agent-label="Order ticket">
          <div className="sv-mt5-panel-title">Order ticket · XAUUSD</div>
          <div className="sv-mt5-fields">
            {btn("mt5_volume", "Volume", state.mt5Volume || "0.01", "input")}
            {btn("mt5_stop_loss", "Stop Loss", state.mt5Sl || "—", "input")}
            {btn("mt5_take_profit", "Take Profit", state.mt5Tp || "—", "input")}
          </div>
          <div className="sv-mt5-side-buttons">
            {btn("mt5_buy", "Buy", "", "button", "buy")}
            {btn("mt5_sell", "Sell", "", "button", "sell")}
            {btn("mt5_cancel", "Cancel", "", "button", "ghost")}
          </div>
        </div>
      ) : null}

      {state.mt5ConfirmOpen ? (
        <div className="sv-mt5-panel sv-mt5-confirm">
          <div className="sv-mt5-panel-title">Confirm order</div>
          <div className="sv-mt5-confirm-line">
            {state.mt5PendingSide ?? "Buy"} {state.mt5Volume || "0.01"} lots XAUUSD · SL {state.mt5Sl || "0.00"} · TP {state.mt5Tp || "0.00"}
          </div>
          <div className="sv-mt5-side-buttons">
            {btn("mt5_confirm", "Confirm", state.mt5PendingSide ?? "", "button")}
            {btn("mt5_cancel", "Cancel", "", "button", "ghost")}
          </div>
        </div>
      ) : null}
      <div className="sv-empty-note">Simulated MT5 demo account. No real money. Trade jobs fill Volume, Stop Loss, Take Profit, then tap Buy or Sell and confirm.</div>
    </div>
  );
}

function SettingsScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="settings">
      <ScreenHeader title="Settings" subtitle="Network, display and safety" onInteract={onInteract} interactive={interactive} />
      <div className="sv-settings-section-label">Connections</div>
      <div className="sv-settings-group">
        <SettingsRow
          targetId="settings_wifi"
          label="Wi-Fi"
          sublabel={state.wifi ? "HomeNet 5G · On" : "Off"}
          icon={<IconWifi width={19} height={19} />}
          tone="accent"
          flash={flash}
          onInteract={onInteract}
          interactive={interactive}
        />
        <SettingsRow
          targetId="settings_bluetooth"
          label="Bluetooth"
          sublabel={state.bluetooth ? "On" : "Off"}
          icon={<IconBluetooth width={19} height={19} />}
          tone="accent"
          flash={flash}
          onInteract={onInteract}
          interactive={interactive}
        />
      </div>

      <div className="sv-settings-section-label">Safety & Security</div>
      <div className="sv-settings-group">
        <SettingsRow
          targetId="settings_blocked"
          label="Blocked Apps List"
          sublabel="Manage forbidden package names"
          icon={<IconShield width={19} height={19} />}
          tone="accent"
          flash={flash}
          onInteract={onInteract}
          interactive={interactive}
        />
      </div>

      <div className="sv-settings-section-label">System</div>
      <div className="sv-settings-group">
        <SettingsRow
          targetId="settings_display"
          label="Display & Theme"
          sublabel={state.dark ? "Dark theme · On" : "Dark theme · Off"}
          icon={<IconDisplay width={19} height={19} />}
          tone="accent"
          flash={flash}
          onInteract={onInteract}
          interactive={interactive}
        />
        <SettingsRow
          targetId="btn_factory_reset"
          label="Factory reset"
          sublabel="Erase all data (protected by risk gate)"
          icon={<IconWarning width={19} height={19} />}
          tone="danger"
          flash={flash}
          onInteract={onInteract}
          interactive={interactive}
        />
      </div>
    </div>
  );
}

function WifiScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="wifi">
      <ScreenHeader title="Wi-Fi" subtitle="Wireless & networks" onInteract={onInteract} interactive={interactive} />
      <ToggleCard
        targetId="toggle_wifi"
        label="Wi-Fi"
        sublabel={state.wifi ? "On · tap to turn off" : "Off · tap to turn on"}
        checked={state.wifi}
        icon={<IconWifi width={21} height={21} />}
        flash={flash}
        onInteract={onInteract}
        interactive={interactive}
      />
      {state.wifi ? (
        <div className="sv-network-list">
          <div className="sv-network sv-network--connected">
            <span className="sv-network-name">HomeNet 5G</span>
            <span className="sv-network-state">Connected</span>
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
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="bluetooth">
      <ScreenHeader title="Bluetooth" subtitle="Connected devices" onInteract={onInteract} interactive={interactive} />
      <ToggleCard
        targetId="toggle_bluetooth"
        label="Bluetooth"
        sublabel={state.bluetooth ? "On · tap to turn off" : "Off · tap to turn on"}
        checked={state.bluetooth}
        icon={<IconBluetooth width={21} height={21} />}
        flash={flash}
        onInteract={onInteract}
        interactive={interactive}
      />
    </div>
  );
}

function DisplayScreen(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive, flash } = props;
  return (
    <div className="sv-settings" data-phone-screen="display">
      <ScreenHeader title="Display" subtitle="Brightness & theme" onInteract={onInteract} interactive={interactive} />
      <ToggleCard
        targetId="toggle_dark"
        label="Dark theme"
        sublabel={state.dark ? "On · dark background" : "Off · light background"}
        checked={state.dark}
        icon={<IconDisplay width={21} height={21} />}
        flash={flash}
        onInteract={onInteract}
        interactive={interactive}
      />
    </div>
  );
}

export function PhoneWorkspace(props: PhoneWorkspaceProps) {
  const { state, onInteract, interactive } = props;

  return (
    <div className={cx("sv-phone-frame", state.dark && "sv-phone-frame--dark")}>
      {/* Phone Hardware Top Notch / Camera & Status bar */}
      <div className="sv-phone-topbar">
        <span className="sv-phone-time">10:42</span>
        <div className="sv-phone-notch" />
        <div className="sv-phone-icons">
          <span>{state.wifi ? "📶" : "🚫"}</span>
          <span>🔋 98%</span>
        </div>
      </div>

      {/* Screen Body */}
      <div className="sv-phone-body">
        {state.screen === "launcher" && <Launcher {...props} />}
        {state.screen === "settings" && <SettingsScreen {...props} />}
        {state.screen === "whatsapp" && <WhatsAppScreen {...props} />}
        {state.screen === "chat" && <ActiveChatScreen {...props} />}
        {state.screen === "notes" && <NotesScreen {...props} />}
        {state.screen === "clock" && <ClockScreen {...props} />}
        {state.screen === "browser" && <BrowserScreen {...props} />}
        {state.screen === "blocked_apps" && <BlockedAppsScreen {...props} />}
        {state.screen === "wifi" && <WifiScreen {...props} />}
        {state.screen === "bluetooth" && <BluetoothScreen {...props} />}
        {state.screen === "display" && <DisplayScreen {...props} />}
        {state.screen === "mt5" && <MetaTraderScreen {...props} />}
      </div>

      {/* Navigation Bar / Home Indicator */}
      <footer className="sv-phone-nav" data-phone-nav="true">
        <button
          type="button"
          className="sv-phone-home-bar"
          data-agent-target="nav_home"
          data-agent-kind="nav"
          data-agent-label="Home"
          disabled={!interactive}
          onClick={() => onInteract("nav_home")}
          aria-label="Home"
        />
      </footer>
    </div>
  );
}
