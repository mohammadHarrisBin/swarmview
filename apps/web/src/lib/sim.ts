import type { AgentEvent } from "@swarmview/protocol";

/* -------------------------------------------------------------------------- */
/* Simulated phone state machine                                              */
/* -------------------------------------------------------------------------- */

export type PhoneScreen = "launcher" | "settings" | "wifi" | "bluetooth" | "display";

export interface PhoneState {
  screen: PhoneScreen;
  wifi: boolean;
  bluetooth: boolean;
  dark: boolean;
}

export const INITIAL_PHONE_STATE: PhoneState = {
  screen: "launcher",
  wifi: false,
  bluetooth: false,
  dark: false,
};

/**
 * Pure reducer: the simulated phone only changes when a target is tapped
 * (by a real server EXECUTE event in DRY_RUN, or by a human in live mode).
 */
export function applyPhoneTarget(state: PhoneState, targetId: string): PhoneState {
  switch (targetId) {
    case "app_settings":
      return { ...state, screen: "settings" };
    case "nav_home":
      return { ...state, screen: "launcher" };
    case "nav_back":
      if (state.screen === "wifi" || state.screen === "bluetooth" || state.screen === "display") {
        return { ...state, screen: "settings" };
      }
      if (state.screen === "settings") return { ...state, screen: "launcher" };
      return state;
    case "settings_wifi":
      return { ...state, screen: "wifi" };
    case "settings_bluetooth":
      return { ...state, screen: "bluetooth" };
    case "settings_display":
      return { ...state, screen: "display" };
    case "toggle_wifi":
      return { ...state, wifi: !state.wifi };
    case "toggle_bluetooth":
      return { ...state, bluetooth: !state.bluetooth };
    case "toggle_dark":
      return { ...state, dark: !state.dark };
    case "btn_factory_reset":
      // Never executed by automation (risk veto) and never simulated for humans.
      return state;
    default:
      return state;
  }
}

/** Human-readable effect of a target, used for live feedback toasts. */
export function describePhoneTap(stateBefore: PhoneState, targetId: string): string | null {
  switch (targetId) {
    case "app_settings":
      return "Settings opened";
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
      state = INITIAL_PHONE_STATE;
    } else if (control === "SET_SCENARIO" && event.payload.scenario === "phone") {
      state = INITIAL_PHONE_STATE;
    }
    if (isPhoneExecute(event) && event.targetId) {
      state = applyPhoneTarget(state, event.targetId);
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
/* Paper trading derivations                                                  */
/* -------------------------------------------------------------------------- */

export interface PaperFillView {
  eventId: string;
  seq: number;
  ts: string;
  signalId: string;
  side: "BUY" | "SELL";
  price: number;
  sizeUsd: number;
  source: "analyst" | "human";
  origin?: string;
}

export interface MarketView {
  symbol: string;
  price: number;
  deltaPct: number;
  history: number[];
  feed: string;
  simulated: boolean;
  lastSeq: number;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractTradingFills(events: AgentEvent[]): PaperFillView[] {
  const fills: PaperFillView[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.role !== "executor" || event.action !== "EXECUTE") continue;
    if (event.payload?.scenario !== "trading") continue;
    const price = asNumber(event.payload.price);
    const sizeUsd = asNumber(event.payload.sizeUsd);
    const side = event.payload.side === "BUY" || event.payload.side === "SELL" ? event.payload.side : null;
    const signalId = typeof event.payload.signalId === "string" ? event.payload.signalId : event.targetId ?? event.id;
    if (price === null || sizeUsd === null || !side) continue;
    if (seen.has(`${signalId}:${event.id}`)) continue;
    seen.add(`${signalId}:${event.id}`);
    fills.push({
      eventId: event.id,
      seq: event.seq,
      ts: event.ts,
      signalId,
      side,
      price,
      sizeUsd,
      source: event.payload.source === "human" ? "human" : "analyst",
      ...(typeof event.payload.origin === "string" ? { origin: event.payload.origin } : {}),
    });
  }
  return fills;
}

/**
 * Market display state is derived from recorded scanner events only.
 * We never invent a fallback price — if no tick has arrived, this is null.
 */
export function deriveMarket(events: AgentEvent[]): MarketView | null {
  const prices: number[] = [];
  let latest: MarketView | null = null;
  for (const event of events) {
    if (event.role !== "scanner" || event.payload?.scenario !== "trading") continue;
    const price = asNumber(event.payload.price);
    if (price === null) continue;
    const payloadHistory = Array.isArray(event.payload.history)
      ? event.payload.history.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
      : [];
    if (payloadHistory.length > 0) {
      prices.splice(0, prices.length, ...payloadHistory);
    } else {
      prices.push(price);
      if (prices.length > 80) prices.shift();
    }
    latest = {
      symbol: typeof event.payload.symbol === "string" ? event.payload.symbol : "BTCUSDT",
      price,
      deltaPct: asNumber(event.payload.deltaPct) ?? 0,
      history: [...prices],
      feed: typeof event.payload.feed === "string" ? event.payload.feed : "unknown",
      simulated: event.payload.simulated === true,
      lastSeq: event.seq,
    };
  }
  return latest;
}

/* -------------------------------------------------------------------------- */
/* Replay snapshot                                                            */
/* -------------------------------------------------------------------------- */

export interface ReplaySnapshot {
  cursorEvents: AgentEvent[];
  lastByRole: Partial<Record<AgentEvent["role"], AgentEvent>>;
  lockHolder: AgentEvent["role"] | null;
  phoneState: PhoneState;
  fills: PaperFillView[];
  market: MarketView | null;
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
    fills: extractTradingFills(slice),
    market: deriveMarket(slice),
    selected,
  };
}
