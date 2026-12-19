import type { AgentEvent } from "@swarmview/protocol";

/* -------------------------------------------------------------------------- */
/* Simulated phone state machine                                              */
/* -------------------------------------------------------------------------- */

export type PhoneScreen =
  | "launcher"
  | "settings"
  | "wifi"
  | "bluetooth"
  | "display"
  | "whatsapp"
  | "chat"
  | "notes"
  | "clock"
  | "browser"
  | "blocked_apps"
  | "mt5";

export interface Mt5Position {
  symbol: string;
  side: "Buy" | "Sell";
  lot: number;
  sl: number;
  tp: number;
}

export interface PhoneState {
  screen: PhoneScreen;
  wifi: boolean;
  bluetooth: boolean;
  dark: boolean;
  chatMessages: Array<{ sender: "me" | "them"; text: string; time: string }>;
  inputText: string;
  notesText: string;
  timerSeconds: number;
  timerRunning: boolean;
  /** MetaTrader 5 simulator (Trade jobs). */
  mt5Positions: Mt5Position[];
  mt5TicketOpen: boolean;
  mt5ConfirmOpen: boolean;
  mt5PendingSide: "Buy" | "Sell" | null;
  mt5Volume: string;
  mt5Sl: string;
  mt5Tp: string;
  mt5LastOrder: string;
}

export const INITIAL_PHONE_STATE: PhoneState = {
  screen: "launcher",
  wifi: false,
  bluetooth: false,
  dark: false,
  chatMessages: [
    { sender: "them", text: "Hey! Did you check the new layout?", time: "10:42 AM" },
  ],
  inputText: "",
  notesText: "Meeting notes: Review agent swarm execution flow.",
  timerSeconds: 300,
  timerRunning: false,
  mt5Positions: [],
  mt5TicketOpen: false,
  mt5ConfirmOpen: false,
  mt5PendingSide: null,
  mt5Volume: "0.01",
  mt5Sl: "",
  mt5Tp: "",
  mt5LastOrder: "",
};

/** Reset to the home screen for a new goal, but keep open trades (broker state). */
export function resetPhoneForGoal(state: PhoneState): PhoneState {
  return {
    ...INITIAL_PHONE_STATE,
    mt5Positions: [...(state.mt5Positions ?? [])],
    mt5LastOrder: state.mt5LastOrder,
  };
}

/**
 * Pure reducer: the simulated phone only changes when a target is tapped
 * (by a real server EXECUTE event in DRY_RUN, or by a human in live mode).
 * `text` is the payload of a TEXT_INPUT action and fills the editable field.
 */
export function applyPhoneTarget(state: PhoneState, targetId: string, text?: string): PhoneState {
  const typed = text?.trim();
  switch (targetId) {
    case "app_mt5":
      return { ...state, screen: "mt5", mt5TicketOpen: false, mt5ConfirmOpen: false, mt5PendingSide: null };
    case "mt5_new_order":
      return {
        ...state,
        mt5TicketOpen: true,
        mt5ConfirmOpen: false,
        mt5PendingSide: null,
        mt5Volume: state.mt5Volume || "0.01",
      };
    case "mt5_volume":
      return typed !== undefined ? { ...state, mt5Volume: typed.slice(0, 20) } : state;
    case "mt5_stop_loss":
      return typed !== undefined ? { ...state, mt5Sl: typed.slice(0, 20) } : state;
    case "mt5_take_profit":
      return typed !== undefined ? { ...state, mt5Tp: typed.slice(0, 20) } : state;
    case "mt5_buy":
    case "mt5_sell":
      if (!state.mt5TicketOpen) return state;
      return { ...state, mt5ConfirmOpen: true, mt5PendingSide: targetId === "mt5_buy" ? "Buy" : "Sell" };
    case "mt5_cancel":
      return { ...state, mt5TicketOpen: false, mt5ConfirmOpen: false, mt5PendingSide: null };
    case "mt5_confirm": {
      if (!state.mt5ConfirmOpen || !state.mt5PendingSide) return state;
      const side = state.mt5PendingSide;
      const lot = Number(state.mt5Volume) > 0 ? Number(state.mt5Volume) : 0.01;
      const sl = Number.isFinite(Number(state.mt5Sl)) ? Number(state.mt5Sl) : 0;
      const tp = Number.isFinite(Number(state.mt5Tp)) ? Number(state.mt5Tp) : 0;
      return {
        ...state,
        mt5Positions: [...state.mt5Positions, { symbol: "XAUUSD", side, lot, sl, tp }],
        mt5TicketOpen: false,
        mt5ConfirmOpen: false,
        mt5PendingSide: null,
        mt5LastOrder: `Opened ${side} ${lot.toFixed(2)} XAUUSD, SL ${sl.toFixed(2)}, TP ${tp.toFixed(2)}`,
      };
    }
    case "input_chat_message":
      return typed ? { ...state, inputText: typed.slice(0, 400) } : state;
    case "input_note_body":
      return typed ? { ...state, notesText: typed.slice(0, 1000) } : state;
    case "app_settings":
      return { ...state, screen: "settings" };
    case "app_whatsapp":
      return { ...state, screen: "whatsapp" };
    case "app_notes":
      return { ...state, screen: "notes" };
    case "app_clock":
      return { ...state, screen: "clock" };
    case "app_browser":
      return { ...state, screen: "browser" };
    case "btn_timer_5":
      return { ...state, timerSeconds: 300, timerRunning: true };
    case "btn_timer_start":
      return { ...state, timerRunning: true };
    case "btn_timer_pause":
      return { ...state, timerRunning: false };
    case "btn_timer_reset":
      return { ...state, timerSeconds: 300, timerRunning: false };
    case "chat_contact_1":
    case "chat_contact_2":
      return { ...state, screen: "chat" };
    case "nav_home":
      return { ...state, screen: "launcher", mt5TicketOpen: false, mt5ConfirmOpen: false, mt5PendingSide: null };
    case "nav_back":
      if (
        state.screen === "wifi" ||
        state.screen === "bluetooth" ||
        state.screen === "display" ||
        state.screen === "blocked_apps"
      ) {
        return { ...state, screen: "settings" };
      }
      if (state.screen === "chat") return { ...state, screen: "whatsapp" };
      if (state.screen === "mt5") {
        if (state.mt5ConfirmOpen) return { ...state, mt5ConfirmOpen: false, mt5PendingSide: null };
        if (state.mt5TicketOpen) return { ...state, mt5TicketOpen: false };
        return { ...state, screen: "launcher" };
      }
      if (
        state.screen === "settings" ||
        state.screen === "whatsapp" ||
        state.screen === "notes" ||
        state.screen === "clock" ||
        state.screen === "browser"
      ) {
        return { ...state, screen: "launcher" };
      }
      return state;
    case "settings_wifi":
      return { ...state, screen: "wifi" };
    case "settings_bluetooth":
      return { ...state, screen: "bluetooth" };
    case "settings_display":
      return { ...state, screen: "display" };
    case "settings_blocked":
      return { ...state, screen: "blocked_apps" };
    case "toggle_wifi":
      return { ...state, wifi: !state.wifi };
    case "toggle_bluetooth":
      return { ...state, bluetooth: !state.bluetooth };
    case "toggle_dark":
      return { ...state, dark: !state.dark };
    case "btn_send_chat":
      if (state.inputText.trim()) {
        return {
          ...state,
          chatMessages: [
            ...state.chatMessages,
            { sender: "me", text: state.inputText.trim(), time: "Just now" },
          ],
          inputText: "",
        };
      }
      return state;
    case "btn_factory_reset":
      return state;
    default:
      if (targetId.startsWith("input_text_")) {
        const text = targetId.slice("input_text_".length);
        return { ...state, inputText: text };
      }
      return state;
  }
}

/** Human-readable effect of a target, used for live feedback toasts. */
export function describePhoneTap(stateBefore: PhoneState, targetId: string): string | null {
  switch (targetId) {
    case "app_mt5":
      return "MetaTrader 5 opened";
    case "mt5_new_order":
      return "Order ticket opened";
    case "mt5_buy":
      return "Buy tapped — confirm the order";
    case "mt5_sell":
      return "Sell tapped — confirm the order";
    case "mt5_confirm":
      return "Order confirmed";
    case "mt5_cancel":
      return "Order cancelled";
    case "app_settings":
      return "Settings opened";
    case "app_whatsapp":
      return "WhatsApp opened";
    case "app_notes":
      return "Notes opened";
    case "app_clock":
      return "Clock & Timer opened";
    case "app_browser":
      return "Browser opened";
    case "app_wallet":
    case "app_bank":
      return "Blocked app — not opened";
    case "btn_timer_5":
      return "5 minute timer started";
    case "btn_timer_start":
      return "Timer running";
    case "btn_timer_pause":
      return "Timer paused";
    case "btn_timer_reset":
      return "Timer reset to 05:00";
    case "btn_send_chat":
      return "Message sent";
    case "nav_home":
      return "Home";
    case "nav_back":
      return "Back";
    case "settings_wifi":
      return "Wi-Fi settings";
    case "settings_bluetooth":
      return "Bluetooth settings";
    case "settings_display":
      return "Display settings";
    case "toggle_wifi":
      return stateBefore.wifi ? "Wi-Fi turned off" : "Wi-Fi turned on";
    case "toggle_bluetooth":
      return stateBefore.bluetooth ? "Bluetooth turned off" : "Bluetooth turned on";
    case "toggle_dark":
      return stateBefore.dark ? "Dark theme turned off" : "Dark theme turned on";
    case "btn_factory_reset":
      return "Factory reset blocked in simulator — manual action required";
    default:
      return null;
  }
}

/** Fold recorded events into phone state so replay shows exactly what happened. */
export function foldPhoneEvents(events: AgentEvent[]): PhoneState {
  let state = INITIAL_PHONE_STATE;
  for (const event of events) {
    const control = event.payload?.control;
    if (control === "SET_GOAL") {
      state = resetPhoneForGoal(state);
    } else if (control === "SET_SCENARIO" && event.payload.scenario === "phone") {
      state = resetPhoneForGoal(state);
    }
    if (isPhoneExecute(event) && event.targetId) {
      const text = event.payload?.action === "TEXT_INPUT" && typeof event.payload?.text === "string" ? event.payload.text : undefined;
      state = applyPhoneTarget(state, event.targetId, text);
    }
  }
  return state;
}

export function isPhoneExecute(event: AgentEvent): boolean {
  return (
    event.role === "executor" &&
    event.action === "EXECUTE" &&
    event.payload?.scenario === "phone" &&
    event.payload?.dryRun === true
  );
}

/* -------------------------------------------------------------------------- */
/* Replay snapshot                                                            */
/* -------------------------------------------------------------------------- */

export interface ReplaySnapshot {
  cursorEvents: AgentEvent[];
  lastByRole: Partial<Record<AgentEvent["role"], AgentEvent>>;
  lockHolder: AgentEvent["role"] | null;
  phoneState: PhoneState;
  selected: AgentEvent | null;
}

export function snapshotAt(events: AgentEvent[], index: number): ReplaySnapshot {
  const idx = Math.max(0, Math.min(events.length - 1, index));
  const slice = idx >= 0 ? events.slice(0, idx + 1) : [];
  const lastByRole: Partial<Record<AgentEvent["role"], AgentEvent>> = {};
  for (const event of slice) lastByRole[event.role] = event;
  const selected = slice.length > 0 ? slice[slice.length - 1] ?? null : null;
  return {
    cursorEvents: slice,
    lastByRole,
    lockHolder: selected?.lockHolder ?? null,
    phoneState: foldPhoneEvents(slice),
    selected,
  };
}
