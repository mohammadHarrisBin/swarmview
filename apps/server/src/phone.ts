import type { Box, BridgeAction, TargetBox } from "@swarmview/protocol";

/* -------------------------------------------------------------------------- */
/* Simulated phone model (server side)                                        */
/* -------------------------------------------------------------------------- */

export const PHONE_SCREENS = [
  "launcher",
  "settings",
  "wifi",
  "bluetooth",
  "display",
  "whatsapp",
  "chat",
  "notes",
  "clock",
  "browser",
  "blocked_apps",
  "mt5",
] as const;
export type PhoneScreen = (typeof PHONE_SCREENS)[number];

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
  /** Text typed into the WhatsApp message field (simulated phone). */
  chatInput?: string;
  /** Messages already sent in the Team Chat conversation. */
  chatMessages?: string[];
  /** Text in the Notes body (simulated phone). */
  notesText?: string;
  /** Clock & Timer app state. */
  timerSeconds?: number;
  timerRunning?: boolean;
  /** MetaTrader 5 simulator state (trade jobs). */
  mt5Positions?: Mt5Position[];
  mt5TicketOpen?: boolean;
  mt5ConfirmOpen?: boolean;
  mt5PendingSide?: "Buy" | "Sell" | null;
  mt5Volume?: string;
  mt5Sl?: string;
  mt5Tp?: string;
  mt5LastOrder?: string;
}

export const INITIAL_PHONE_STATE: PhoneState = {
  screen: "launcher",
  wifi: false,
  bluetooth: false,
  dark: false,
  mt5Positions: [],
};

/** Reset to the home screen for a new goal, but keep open trades (broker state). */
export function resetPhoneForGoal(state: PhoneState): PhoneState {
  return {
    ...INITIAL_PHONE_STATE,
    mt5Positions: [...(state.mt5Positions ?? [])],
    mt5LastOrder: state.mt5LastOrder,
  };
}

export function isPhoneScreen(value: unknown): value is PhoneScreen {
  return typeof value === "string" && (PHONE_SCREENS as readonly string[]).includes(value);
}

/**
 * Applied whenever the server emits a DRY_RUN phone EXECUTE. The web workspace
 * folds the exact same events with the same rules, so the server's model and
 * the visible phone stay in sync. `text` is the payload of a TEXT_INPUT action.
 */
export function applyPhoneTarget(state: PhoneState, targetId: string, text?: string): PhoneState {
  const typed = text?.trim();
  if (targetId.startsWith("mt5_close_position_")) {
    const index = Number(targetId.slice("mt5_close_position_".length));
    if (!Number.isInteger(index) || index < 0) return state;
    const positions = [...(state.mt5Positions ?? [])];
    const removed = positions.splice(index, 1)[0];
    if (!removed) return state;
    return {
      ...state,
      mt5Positions: positions,
      mt5LastOrder: `Closed ${removed.side} ${removed.lot.toFixed(2)} ${removed.symbol}`,
    };
  }
  switch (targetId) {
    case "app_mt5":
      return { ...state, screen: "mt5", mt5TicketOpen: false, mt5ConfirmOpen: false, mt5PendingSide: null };
    case "mt5_new_order":
      return {
        ...state,
        mt5TicketOpen: true,
        mt5ConfirmOpen: false,
        mt5PendingSide: null,
        mt5Volume: state.mt5Volume ?? "0.01",
        mt5Sl: state.mt5Sl ?? "",
        mt5Tp: state.mt5Tp ?? "",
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
      const positions = [
        ...(state.mt5Positions ?? []),
        { symbol: "XAUUSD", side, lot, sl, tp },
      ];
      return {
        ...state,
        mt5Positions: positions,
        mt5TicketOpen: false,
        mt5ConfirmOpen: false,
        mt5PendingSide: null,
        mt5LastOrder: `Opened ${side} ${lot.toFixed(2)} XAUUSD, SL ${sl.toFixed(2)}, TP ${tp.toFixed(2)}`,
      };
    }
    case "app_settings":
      return { ...state, screen: "settings" };
    case "app_whatsapp":
      return { ...state, screen: "whatsapp" };
    case "chat_contact_1":
    case "chat_contact_2":
      return { ...state, screen: "chat" };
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
    case "input_chat_message":
      return typed ? { ...state, chatInput: typed.slice(0, 400) } : state;
    case "btn_send_chat": {
      const message = (state.chatInput ?? "").trim();
      if (!message) return state;
      return { ...state, chatMessages: [...(state.chatMessages ?? []), message], chatInput: "" };
    }
    case "input_note_body":
      return typed ? { ...state, notesText: typed.slice(0, 1000) } : state;
    case "nav_home":
      return { ...state, screen: "launcher", mt5TicketOpen: false, mt5ConfirmOpen: false, mt5PendingSide: null };
    case "nav_back":
    case "system_back":
      if (state.screen === "wifi" || state.screen === "bluetooth" || state.screen === "display") {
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
    case "toggle_wifi":
      return { ...state, wifi: !state.wifi };
    case "toggle_bluetooth":
      return { ...state, bluetooth: !state.bluetooth };
    case "toggle_dark":
      return { ...state, dark: !state.dark };
    default:
      return state;
  }
}

/**
 * Resynchronise the server's phone model with the surface's registered targets
 * (includes `checked` state and the screen key). This keeps the planner honest
 * even when a human taps the simulated phone directly.
 */
export function syncPhoneFromTargets(
  state: PhoneState,
  targets: TargetBox[],
  screen: string | undefined,
): PhoneState {
  let next: PhoneState = isPhoneScreen(screen) ? { ...state, screen } : state;
  for (const target of targets) {
    if (typeof target.checked !== "boolean") continue;
    if (target.targetId === "toggle_wifi") next = { ...next, wifi: target.checked };
    else if (target.targetId === "toggle_bluetooth") next = { ...next, bluetooth: target.checked };
    else if (target.targetId === "toggle_dark") next = { ...next, dark: target.checked };
    else if (target.targetId === "timer_status") next = { ...next, timerRunning: target.checked };
  }
  return next;
}

/* -------------------------------------------------------------------------- */
/* Synthetic action boxes (viewport-level actions without a DOM node)          */
/* -------------------------------------------------------------------------- */

export const SYSTEM_BACK_TARGET_ID = "system_back";
export const SYSTEM_SCROLL_TARGET_ID = "system_scroll";
export const OPEN_APP_TARGET_ID = "open_app";

export function syntheticPhoneBox(targetId: string): Box | null {
  switch (targetId) {
    case SYSTEM_BACK_TARGET_ID:
    case "nav_back":
      return { x: 0.4, y: 0.94, w: 0.2, h: 0.05 };
    case SYSTEM_SCROLL_TARGET_ID:
      return { x: 0.2, y: 0.3, w: 0.6, h: 0.4 };
    case OPEN_APP_TARGET_ID:
      return { x: 0.44, y: 0.46, w: 0.12, h: 0.07 };
    default:
      return null;
  }
}

export function actionForTargetId(targetId: string): BridgeAction {
  if (targetId === SYSTEM_BACK_TARGET_ID) return "BACK";
  if (targetId === SYSTEM_SCROLL_TARGET_ID) return "SCROLL";
  if (targetId === OPEN_APP_TARGET_ID) return "OPEN_APP";
  return "TAP";
}

/* -------------------------------------------------------------------------- */
/* Goal parsing (simulated phone model)                                       */
/* -------------------------------------------------------------------------- */

export type SimApp = "whatsapp" | "notes" | "clock" | "browser";

export type PhoneTask =
  | { kind: "open_settings" }
  | { kind: "wifi"; on: boolean }
  | { kind: "bluetooth"; on: boolean }
  | { kind: "dark"; on: boolean }
  | { kind: "send_message"; text: string }
  | { kind: "open_app"; app: SimApp }
  | { kind: "timer"; running: boolean; reset: boolean; seconds: number }
  | { kind: "factory_reset" };

const SIM_APP_SCREENS: Record<SimApp, PhoneScreen> = {
  whatsapp: "whatsapp",
  notes: "notes",
  clock: "clock",
  browser: "browser",
};

function normalizeAppName(raw: string): SimApp | null {
  const name = raw.trim().toLowerCase();
  if (name === "whatsapp") return "whatsapp";
  if (name === "notes" || name === "note") return "notes";
  if (name === "clock" || name === "timer" || name === "alarm") return "clock";
  if (name === "browser" || name === "chrome") return "browser";
  return null;
}

/** Parses "start a 5 minute timer" / "set a 30 second timer" / "pause the timer". */
function parseTimerGoal(goal: string): { running: boolean; reset: boolean; seconds: number } {
  const text = goal.toLowerCase();
  const reset = /\breset\b/.test(text);
  const paused = /\b(pause|stop|cancel|turn off|freeze)\b/.test(text);
  const minMatch = /(\d+)\s*(?:minutes?|mins?|m)\b/.exec(text);
  const secMatch = /(\d+)\s*(?:seconds?|secs?|s)\b/.exec(text);
  const seconds = minMatch ? Number(minMatch[1]) * 60 : secMatch ? Number(secMatch[1]) : 300;
  return {
    running: reset ? false : !paused,
    reset,
    seconds: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86_400) : 300,
  };
}

const WANTS_OFF = /\b(off|disable|disconnect|deactivate|stop)\b[^.]{0,24}$/i;
const WANTS_ON = /\b(on|enable|connect|activate|start)\b[^.]{0,24}$/i;

function desiredState(goal: string, index: number): boolean {
  const before = goal.slice(Math.max(0, index - 32), index);
  // The nearest state keyword wins; "turn off" / "turn on".
  const offMatch = WANTS_OFF.exec(before);
  const onMatch = WANTS_ON.exec(before);
  if (offMatch && onMatch) return (onMatch.index ?? -1) > (offMatch.index ?? -1);
  if (offMatch) return false;
  return true;
}

interface Mention {
  index: number;
  task: PhoneTask;
}

/**
 * Turns a natural-language phone goal into an ordered list of deterministic
 * tasks. Unknown goals yield an empty list (the analyst then holds / uses the
 * generic label matcher / asks the LLM).
 */
export function parsePhoneGoal(goal: string): PhoneTask[] {
  const text = goal.toLowerCase();
  const mentions: Mention[] = [];

  const push = (match: RegExpExecArray | null, make: (index: number) => PhoneTask) => {
    if (match) mentions.push({ index: match.index, task: make(match.index) });
  };

  push(/\bopen\s+(the\s+)?settings(\s+app)?\b/i.exec(text), () => ({ kind: "open_settings" }));
  push(/\bwi-?fi\b/i.exec(text), (index) => ({ kind: "wifi", on: desiredState(text, index) }));
  push(/\bbluetooth\b/i.exec(text), (index) => ({ kind: "bluetooth", on: desiredState(text, index) }));
  push(/\bdark(\s+(theme|mode))?\b/i.exec(text), (index) => ({ kind: "dark", on: desiredState(text, index) }));
  push(
    /\b(factory\s*reset|reset\s+(the\s+|my\s+)?phone|wipe(\s+the)?\s+(phone|device|data)|erase\s+all\s+data)\b/i.exec(text),
    () => ({ kind: "factory_reset" }),
  );
  push(goalMessageText(goal) ? /\bsend\b/i.exec(text) : null, () => ({ kind: "send_message", text: goalMessageText(goal) ?? "" }));

  // "Open the Clock app", "Launch Timer", "Open WhatsApp" — but not "start a 5 minute timer".
  const timerMatch = /\b(?:start|set|begin|run|pause|stop|cancel|reset)\b[^.]{0,30}\btimer\b|\btimer\b[^.]{0,30}\b(?:start|set|begin|run|pause|stop|cancel|reset)\b/i.exec(text);
  if (timerMatch) {
    push(timerMatch, () => ({ kind: "timer", ...parseTimerGoal(text) }));
  }
  const openAppMatch = /\b(?:open|launch|start)\s+(?:the\s+)?(whatsapp|notes?|clock|timer|alarm|browser|chrome)(?:\s+app)?\b/i.exec(text);
  if (openAppMatch) {
    const app = normalizeAppName(openAppMatch[1] ?? "");
    // Dedicated tasks already open their app (send_message opens WhatsApp, timer opens Clock).
    const covered = (app === "whatsapp" && goalMessageText(goal) !== null) || (app === "clock" && timerMatch !== null);
    if (app && !covered) push(openAppMatch, () => ({ kind: "open_app", app }));
  }

  mentions.sort((a, b) => a.index - b.index);
  const tasks: PhoneTask[] = [];
  const seen = new Set<string>();
  for (const mention of mentions) {
    const key = mention.task.kind === "open_app" ? `open_app:${mention.task.app}` : mention.task.kind;
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push(mention.task);
  }
  return tasks;
}

/* -------------------------------------------------------------------------- */
/* Plans                                                                      */
/* -------------------------------------------------------------------------- */

export type PhonePlan =
  | {
      kind: "propose";
      action: BridgeAction;
      targetId: string;
      box?: Box;
      text?: string;
      direction?: "up" | "down" | "left" | "right";
      reason: string;
      confidence: number;
    }
  | { kind: "done"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "unknown"; reason: string };

/* -------------------------------------------------------------------------- */
/* Heuristic planner (deterministic, used as fallback and for completion)     */
/* -------------------------------------------------------------------------- */

interface StepNeeds {
  targetId: string | null;
  reason: string;
  satisfied?: boolean;
  /** Defaults to TAP; TEXT_INPUT is used when a field must be typed into. */
  action?: "TAP" | "TEXT_INPUT";
  text?: string;
}

function needsForTask(task: PhoneTask, state: PhoneState): StepNeeds {
  switch (task.kind) {
    case "open_settings":
      if (state.screen === "launcher") {
        return { targetId: "app_settings", reason: "Settings is closed — open it first" };
      }
      return { targetId: null, reason: "Settings is open", satisfied: true };
    case "wifi": {
      if (state.screen === "launcher") return { targetId: "app_settings", reason: "Settings is closed — open it first" };
      if (state.screen === "settings") return { targetId: "settings_wifi", reason: "Open Wi-Fi settings" };
      if (state.screen !== "wifi") return { targetId: "nav_back", reason: "Go back to Settings first" };
      if (state.wifi === task.on) return { targetId: null, reason: `Wi-Fi is already ${task.on ? "on" : "off"}`, satisfied: true };
      return {
        targetId: "toggle_wifi",
        reason: `Wi-Fi is ${state.wifi ? "on" : "off"} — turn it ${task.on ? "on" : "off"}`,
      };
    }
    case "bluetooth": {
      if (state.screen === "launcher") return { targetId: "app_settings", reason: "Settings is closed — open it first" };
      if (state.screen === "settings") return { targetId: "settings_bluetooth", reason: "Open Bluetooth settings" };
      if (state.screen !== "bluetooth") return { targetId: "nav_back", reason: "Go back to Settings first" };
      if (state.bluetooth === task.on) {
        return { targetId: null, reason: `Bluetooth is already ${task.on ? "on" : "off"}`, satisfied: true };
      }
      return {
        targetId: "toggle_bluetooth",
        reason: `Bluetooth is ${state.bluetooth ? "on" : "off"} — turn it ${task.on ? "on" : "off"}`,
      };
    }
    case "dark": {
      if (state.screen === "launcher") return { targetId: "app_settings", reason: "Settings is closed — open it first" };
      if (state.screen === "settings") return { targetId: "settings_display", reason: "Open Display settings" };
      if (state.screen !== "display") return { targetId: "nav_back", reason: "Go back to Settings first" };
      if (state.dark === task.on) return { targetId: null, reason: `Dark theme is already ${task.on ? "on" : "off"}`, satisfied: true };
      return {
        targetId: "toggle_dark",
        reason: `Dark theme is ${state.dark ? "on" : "off"} — turn it ${task.on ? "on" : "off"}`,
      };
    }
    case "send_message": {
      if (state.screen === "launcher") return { targetId: "app_whatsapp", reason: "WhatsApp is closed — open it first" };
      if (state.screen === "whatsapp") return { targetId: "chat_contact_1", reason: "Open the Team Chat conversation" };
      if (state.screen !== "chat") return { targetId: "nav_back", reason: "Go back to WhatsApp first" };
      if ((state.chatMessages ?? []).includes(task.text)) {
        return { targetId: null, reason: `Message "${task.text}" is sent`, satisfied: true };
      }
      if ((state.chatInput ?? "").trim() !== task.text) {
        return {
          targetId: "input_chat_message",
          reason: `Type "${task.text}" into the message field`,
          action: "TEXT_INPUT",
          text: task.text,
        };
      }
      return { targetId: "btn_send_chat", reason: "The message is typed — tap Send" };
    }
    case "open_app": {
      const appScreen = SIM_APP_SCREENS[task.app];
      const appTarget = `app_${task.app}`;
      if (state.screen === appScreen) return { targetId: null, reason: `${task.app} is open`, satisfied: true };
      if (state.screen === "launcher") return { targetId: appTarget, reason: `Open the ${task.app} app` };
      return { targetId: "nav_home", reason: `Go to the home screen to open ${task.app}` };
    }
    case "timer": {
      if (state.screen !== "clock") {
        if (state.screen === "launcher") return { targetId: "app_clock", reason: "Open the Clock & Timer app" };
        return { targetId: "nav_home", reason: "Go to the home screen to open Clock" };
      }
      if (task.reset) {
        if (!state.timerRunning && (state.timerSeconds ?? 300) === 300) {
          return { targetId: null, reason: "Timer is reset to 05:00", satisfied: true };
        }
        return { targetId: "btn_timer_reset", reason: "Reset the timer to 05:00" };
      }
      if (task.seconds === 300 && (state.timerSeconds ?? 300) !== 300) {
        return { targetId: "btn_timer_5", reason: "Pick the 5 minute timer preset" };
      }
      if (state.timerRunning !== task.running) {
        return task.running
          ? { targetId: "btn_timer_start", reason: "Start the timer" }
          : { targetId: "btn_timer_pause", reason: "Pause the timer" };
      }
      return { targetId: null, reason: `Timer is ${task.running ? "running" : "paused"}`, satisfied: true };
    }
    case "factory_reset": {
      if (state.screen === "launcher") return { targetId: "app_settings", reason: "Settings is closed — open it first" };
      if (state.screen !== "settings") return { targetId: "nav_back", reason: "Go back to Settings first" };
      return { targetId: "btn_factory_reset", reason: "Factory reset row is on this screen" };
    }
  }
}

function taskSummary(task: PhoneTask, state: PhoneState): string {
  switch (task.kind) {
    case "open_settings":
      return "Settings open";
    case "wifi":
      return `Wi-Fi ${task.on ? "on" : "off"}`;
    case "bluetooth":
      return `Bluetooth ${task.on ? "on" : "off"}`;
    case "dark":
      return `Dark theme ${task.on ? "on" : "off"}`;
    case "send_message":
      return `message "${task.text}" sent`;
    case "open_app":
      return `${task.app} open`;
    case "timer":
      return task.reset ? "timer reset" : `timer ${task.running ? "started" : "paused"} (${Math.round(task.seconds / 60) || 1} min)`;
    case "factory_reset":
      return "Factory reset";
  }
}

export interface PhonePlanInput {
  goal: string;
  state: PhoneState;
  /** Targets whose proposal was already vetoed for this goal. */
  vetoedTargets?: ReadonlySet<string>;
}

/**
 * Deterministic planner for the simulated phone workspace. Walks the parsed
 * tasks against the current phone state and returns exactly one next action, a
 * completion signal, `blocked` when the needed target was vetoed, or `unknown`.
 */
export function planPhoneStep(input: PhonePlanInput): PhonePlan {
  const tasks = parsePhoneGoal(input.goal);
  if (tasks.length === 0) {
    return { kind: "unknown", reason: "Goal does not map to a known screen element" };
  }
  const vetoed = input.vetoedTargets ?? new Set<string>();

  for (const task of tasks) {
    const need = needsForTask(task, input.state);
    if (need.satisfied || need.targetId === null) continue;
    if (vetoed.has(need.targetId)) {
      if (task.kind === "factory_reset" || need.targetId === "btn_factory_reset") {
        return { kind: "blocked", reason: "Factory reset is blocked by risk policy" };
      }
      return { kind: "blocked", reason: `Next step "${need.targetId}" was vetoed by risk` };
    }
    const confidence = need.targetId.startsWith("toggle_") ? 0.93 : 0.96;
    return {
      kind: "propose",
      action: need.action ?? "TAP",
      targetId: need.targetId,
      reason: need.reason,
      confidence,
      ...(need.text !== undefined ? { text: need.text } : {}),
    };
  }

  const summary = tasks.map((task) => taskSummary(task, input.state)).join(", ");
  return { kind: "done", reason: `Goal complete — ${summary}` };
}

/* -------------------------------------------------------------------------- */
/* Generic label-matching planner (Android bridge targets or unknown goals)   */
/* -------------------------------------------------------------------------- */

const ANDROID_STOPWORDS = new Set([
  "the", "and", "then", "turn", "open", "close", "on", "off", "enable", "disable",
  "connect", "disconnect", "activate", "deactivate", "go", "to", "in", "into", "my",
  "phone", "please", "tap", "click", "switch", "toggle", "set", "change", "make",
]);

/** Common app-name aliases so goals and launcher labels match across OEM launchers. */
const APP_ALIASES: Record<string, string[]> = {
  mt5: ["mt5", "metatrader", "meta trader", "metaquotes"],
  metatrader: ["metatrader", "meta trader", "mt5", "metaquotes"],
  metaquotes: ["metaquotes", "metatrader", "meta trader", "mt5"],
  tradingview: ["tradingview", "trading view"],
  settings: ["settings", "system settings"],
  chrome: ["chrome", "google chrome", "browser"],
  youtube: ["youtube", "yt"],
  whatsapp: ["whatsapp", "whats app"],
  telegram: ["telegram", "tg"],
  twitter: ["twitter", "x"],
  calculator: ["calculator", "calc"],
  clock: ["clock", "timer", "alarm"],
  camera: ["camera"],
  "play store": ["play store", "google play"],
  gmail: ["gmail", "mail"],
  maps: ["maps", "google maps"],
};

/** Direct Android package mapping for common apps on real launchers (Nothing OS, Pixel, etc.). */
export const KNOWN_APP_PACKAGES: Record<string, string> = {
  mt5: "net.metaquotes.metatrader5",
  metatrader: "net.metaquotes.metatrader5",
  "metatrader 5": "net.metaquotes.metatrader5",
  metatrader5: "net.metaquotes.metatrader5",
  "meta trader 5": "net.metaquotes.metatrader5",
  metaquotes: "net.metaquotes.metatrader5",
  tradingview: "com.tradingview.tradingviewapp",
  "trading view": "com.tradingview.tradingviewapp",
  settings: "com.android.settings",
  chrome: "com.android.chrome",
  "google chrome": "com.android.chrome",
  youtube: "com.google.android.youtube",
  whatsapp: "com.whatsapp",
  "whats app": "com.whatsapp",
  telegram: "org.telegram.messenger",
  twitter: "com.twitter.android",
  x: "com.twitter.android",
  calculator: "com.google.android.calculator",
  clock: "com.google.android.deskclock",
  camera: "com.android.camera2",
  "play store": "com.android.vending",
  "google play": "com.android.vending",
  gmail: "com.google.android.gm",
  maps: "com.google.android.apps.maps",
  "google maps": "com.google.android.apps.maps",
};

/** Resolves a visible app label or goal fragment to a known Android package name, or null. */
export function resolveKnownPackage(labelOrGoal: string): string | null {
  const lower = labelOrGoal.trim().toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, "");
  for (const [key, pkg] of Object.entries(KNOWN_APP_PACKAGES)) {
    const keyCompact = key.replace(/[^a-z0-9]/g, "");
    if (lower === key || compact === keyCompact || lower.includes(key) || (keyCompact.length >= 3 && compact.includes(keyCompact))) {
      return pkg;
    }
  }
  return null;
}

/**
 * Returns true if `currentPackage` belongs to `expectedPackageOrLabel`
 * (exact match OR sub-package such as `com.android.settings.intelligence`
 * inside `com.android.settings`).
 */
export function isInsideAppPackage(
  currentPackage: string | null | undefined,
  expectedPackageOrLabel: string | null | undefined,
): boolean {
  const cur = (currentPackage ?? "").trim().toLowerCase();
  const raw = (expectedPackageOrLabel ?? "").trim().toLowerCase();
  if (!cur || !raw) return false;
  const expectedPkg = raw.includes(".") ? raw : (resolveKnownPackage(raw) ?? "");
  if (expectedPkg) {
    return cur === expectedPkg || cur.startsWith(`${expectedPkg}.`);
  }
  return cur.split(".").includes(raw);
}

/** Finds a clickable parent/sibling container overlapping or sitting right above a non-clickable TextView label. */
export function findClickableContainerForLabel(targets: TargetBox[], labelNode: TargetBox): TargetBox | null {
  const lc = boxCenterOf(labelNode);
  let best: { target: TargetBox; score: number } | null = null;
  for (const candidate of targets) {
    if (candidate.targetId === labelNode.targetId || candidate.clickable === false) continue;
    const overlaps =
      candidate.x <= lc.x &&
      candidate.x + candidate.w >= lc.x &&
      candidate.y <= lc.y &&
      candidate.y + candidate.h >= lc.y;
    const cc = boxCenterOf(candidate);
    const dx = Math.abs(cc.x - lc.x);
    const dy = lc.y - cc.y;
    const iconAbove = dx < 0.08 && dy > -0.02 && dy < 0.14;
    const score = overlaps ? 4 : iconAbove ? 3 : 0;
    if (score > 0 && (!best || score > best.score)) best = { target: candidate, score };
  }
  return best?.target ?? null;
}

/** Alias strings for any app named in the goal (lowercase). */
export function appAliasesForGoal(goal: string): string[] {
  const lower = goal.toLowerCase();
  const out = new Set<string>();
  for (const [key, aliases] of Object.entries(APP_ALIASES)) {
    if (lower.includes(key)) for (const alias of aliases) out.add(alias);
  }
  return [...out];
}

export function goalKeywords(goal: string): string[] {
  return [
    ...new Set(
      goal
        .toLowerCase()
        .replace(/\bwi-?fi\b/g, "wifi")
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 3 && !ANDROID_STOPWORDS.has(token)),
    ),
  ];
}

function inferredDesired(goal: string): boolean | undefined {
  const text = goal.toLowerCase();
  if (/\b(turn off|disable|disconnect|deactivate|switch off)\b/.test(text)) return false;
  if (/\b(turn on|enable|connect|activate|switch on|open)\b/.test(text)) return true;
  return undefined;
}

function isBackGoal(goal: string): boolean {
  return /\b(go|navigate|press|tap)\s+back\b|\bback\s+(button|to|out)\b/i.test(goal);
}

function isScrollGoal(goal: string): boolean {
  return /\bscroll\b|\bswipe\s+(up|down|left|right)\b|\bnext\s+page\b|\bprevious\s+page\b/i.test(goal);
}

/** Swipe direction for SCROLL goals; "scroll down" still swipes up (content moves up). */
export function scrollDirectionFromGoal(goal: string): "up" | "down" | "left" | "right" {
  if (/\bswipe\s+down\b/i.test(goal)) return "down";
  if (/\bswipe\s+left\b|\bnext\s+page\b/i.test(goal)) return "left";
  if (/\bswipe\s+right\b|\bprevious\s+page\b/i.test(goal)) return "right";
  return "up";
}

/**
 * Extracts the app name from goals like "Open WhatsApp and send a message",
 * "Launch the Notes app" or "Open app Settings". Returns a lowercase name, or
 * null when the goal does not name an app (e.g. "Open the App Drawer").
 */
export function extractAppNameFromGoal(goal: string): string | null {
  const match = /\b(?:open|launch|start)\s+(?:the\s+)?(?:app\s+)?([a-z0-9][a-z0-9 .&+'-]{0,32}?)(?:\s+app)?(?:\s+and\b|\s+to\b|\s+then\b|[,.]|$)/i.exec(
    goal.trim(),
  );
  if (!match?.[1]) return null;
  const name = match[1].trim().replace(/\s+/g, " ").toLowerCase();
  if (!name) return null;
  if (/^(app drawer|drawer|home screen|home|launcher|app|phone)$/.test(name)) return null;
  return name;
}

/** Text after "send a message …" (e.g. `Open WhatsApp and send a message hello`). */
export function goalMessageText(goal: string): string | null {
  const match = /\bsend\s+(?:a\s+|the\s+)?(?:message|msg|text)\s+["']?([^"']{1,160}?)["']?(?:\s+to\s+.*)?$/i.exec(goal.trim());
  const value = match?.[1]?.trim();
  return value ? value : null;
}

/** Extracts the literal to type for goals like `search for "coffee"` or `type hello`. */
export function extractTextInput(goal: string): string | null {
  const message = goalMessageText(goal);
  if (message) return message;
  const match = /\b(?:type|enter|write|search(?:\s+for)?|fill(?:\s+in)?)\s+["']?([^"']{1,200}?)["']?\s*$/i.exec(
    goal.trim(),
  );
  if (!match) return null;
  const value = match[1]?.trim();
  if (!value) return null;
  return value;
}

/**
 * Generic heuristic for targets whose labels we can read but whose app state
 * we do not model (e.g. a real Android screen): match goal keywords to labels
 * and propose the best action. Supports TAP, BACK, SCROLL and TEXT_INPUT.
 */
export function planFromTargetLabels(input: {
  goal: string;
  targets: TargetBox[];
  vetoedTargets?: ReadonlySet<string>;
  packageName?: string | null;
}): PhonePlan {
  const vetoed = input.vetoedTargets ?? new Set<string>();
  const targets = input.targets;

  if (isBackGoal(input.goal)) {
    const backTarget = targets.find(
      (target) => target.clickable !== false && (target.targetId === "nav_back" || /\bback\b/i.test(target.label ?? "")),
    );
    if (backTarget) {
      if (vetoed.has(backTarget.targetId)) {
        return { kind: "blocked", reason: `"${backTarget.label ?? backTarget.targetId}" was vetoed by risk` };
      }
      return {
        kind: "propose",
        action: "TAP",
        targetId: backTarget.targetId,
        reason: "Tap Back to return to the previous screen",
        confidence: 0.88,
      };
    }
    return {
      kind: "propose",
      action: "BACK",
      targetId: SYSTEM_BACK_TARGET_ID,
      box: syntheticPhoneBox(SYSTEM_BACK_TARGET_ID) ?? undefined,
      reason: "Press the system Back button",
      confidence: 0.85,
    };
  }

  if (isScrollGoal(input.goal)) {
    const listTarget = targets.find((target) =>
      /\b(list|feed|results|recycler|scroll|content)\b/i.test(`${target.label ?? ""} ${target.text ?? ""} ${target.targetId}`),
    );
    const targetId = listTarget?.targetId ?? SYSTEM_SCROLL_TARGET_ID;
    if (vetoed.has(targetId)) {
      return { kind: "blocked", reason: `"${targetId}" was vetoed by risk` };
    }
    return {
      kind: "propose",
      action: "SCROLL",
      targetId,
      box: listTarget ? { x: listTarget.x, y: listTarget.y, w: listTarget.w, h: listTarget.h } : syntheticPhoneBox(SYSTEM_SCROLL_TARGET_ID) ?? undefined,
      direction: scrollDirectionFromGoal(input.goal),
      reason: "Scroll the screen to reveal more content",
      confidence: 0.82,
    };
  }

  const textToType = extractTextInput(input.goal);
  if (textToType) {
    const inputTarget =
      targets.find((target) => target.kind === "input" && target.clickable !== false) ??
      targets.find(
        (target) =>
          target.clickable !== false &&
          /\b(search|input|text|field|box|query|message)\b/i.test(`${target.label ?? ""} ${target.text ?? ""} ${target.targetId}`),
      );
    if (inputTarget) {
      if (vetoed.has(inputTarget.targetId)) {
        return { kind: "blocked", reason: `"${inputTarget.label ?? inputTarget.targetId}" was vetoed by risk` };
      }
      return {
        kind: "propose",
        action: "TEXT_INPUT",
        targetId: inputTarget.targetId,
        text: textToType,
        reason: `Type "${textToType}" into ${inputTarget.label ?? "the focused field"}`,
        confidence: 0.84,
      };
    }
  }

  const keywords = goalKeywords(input.goal);
  const aliases = appAliasesForGoal(input.goal);
  if (keywords.length === 0 && aliases.length === 0) {
    return { kind: "unknown", reason: "Goal does not name anything on this screen" };
  }
  const desired = inferredDesired(input.goal);

  interface Scored {
    target: TargetBox;
    score: number;
  }

  const matches: Scored[] = [];
  for (const target of targets) {
    if (target.clickable === false) continue;
    const haystack = `${target.label ?? ""} ${target.text ?? ""} ${target.targetId}`
      .toLowerCase()
      .replace(/\bwi-?fi\b/g, "wifi");
    let score = 0;
    for (const keyword of keywords) {
      if (haystack.includes(keyword)) score += keyword.length >= 5 ? 2 : 1;
    }
    for (const alias of aliases) {
      if (haystack.includes(alias)) score += 2;
    }
    if (score > 0) matches.push({ target, score });
  }
  if (matches.length === 0) {
    // Nothing launcher & similar OEM launchers often expose app names on a non-clickable
    // TextView (e.g. n_0_textview "MT5") inside or below a clickable icon container.
    let labelMatch: { target: TargetBox; score: number } | null = null;
    for (const target of targets) {
      if (target.clickable !== false) continue;
      const haystack = `${target.label ?? ""} ${target.text ?? ""} ${target.targetId}`.toLowerCase();
      let score = 0;
      for (const keyword of keywords) if (haystack.includes(keyword)) score += keyword.length >= 5 ? 2 : 1;
      for (const alias of aliases) if (haystack.includes(alias)) score += 2;
      if (score > 0 && (!labelMatch || score > labelMatch.score)) labelMatch = { target, score };
    }
    if (labelMatch) {
      const container = findClickableContainerForLabel(targets, labelMatch.target);
      if (container && !vetoed.has(container.targetId)) {
        return {
          kind: "propose",
          action: "TAP",
          targetId: container.targetId,
          reason: `Tap icon container for "${labelMatch.target.label ?? labelMatch.target.text ?? labelMatch.target.targetId}"`,
          confidence: 0.88,
        };
      }
      const appName = extractAppNameFromGoal(input.goal) ?? labelMatch.target.label ?? labelMatch.target.text;
      if (appName && !vetoed.has(appName) && !isInsideAppPackage(input.packageName, appName)) {
        return {
          kind: "propose",
          action: "OPEN_APP",
          targetId: appName,
          box: syntheticPhoneBox(OPEN_APP_TARGET_ID) ?? undefined,
          reason: `Open "${appName}" directly (launcher label "${labelMatch.target.targetId}" is not clickable)`,
          confidence: 0.86,
        };
      }
    }
    return { kind: "unknown", reason: "Nothing on this screen matches the goal" };
  }
  matches.sort((a, b) => b.score - a.score);

  const toggles = matches.filter((match) => typeof match.target.checked === "boolean");
  if (toggles.length > 0 && desired !== undefined) {
    const unsatisfied = toggles.filter((match) => match.target.checked !== desired);
    if (unsatisfied.length === 0) {
      const first = toggles[0]?.target;
      return { kind: "done", reason: `"${first?.label ?? first?.targetId ?? "Target"}" is already ${desired ? "on" : "off"}` };
    }
    const pick = unsatisfied.find((match) => !vetoed.has(match.target.targetId)) ?? unsatisfied[0];
    if (pick) {
      if (vetoed.has(pick.target.targetId)) {
        return { kind: "blocked", reason: `"${pick.target.label ?? pick.target.targetId}" was vetoed by risk` };
      }
      return {
        kind: "propose",
        action: "TAP",
        targetId: pick.target.targetId,
        reason: `Tap "${pick.target.label ?? pick.target.targetId}" to switch it ${desired ? "on" : "off"}`,
        confidence: 0.88,
      };
    }
  }

  // Prefer a matching control that has not been vetoed yet (tries an alternate).
  const best = matches.find((match) => !vetoed.has(match.target.targetId)) ?? matches[0];
  if (!best) return { kind: "unknown", reason: "Nothing on this screen matches the goal" };
  if (vetoed.has(best.target.targetId)) {
    return { kind: "blocked", reason: `"${best.target.label ?? best.target.targetId}" was vetoed by risk` };
  }
  return {
    kind: "propose",
    action: "TAP",
    targetId: best.target.targetId,
    reason: `Tap "${best.target.label ?? best.target.targetId}"`,
    confidence: Math.min(0.92, 0.62 + best.score * 0.07),
  };
}

/* -------------------------------------------------------------------------- */
/* Geometry helper                                                            */
/* -------------------------------------------------------------------------- */

export function boxCenterOf(box: Pick<Box, "x" | "y" | "w" | "h">): { x: number; y: number } {
  return {
    x: Math.min(1, Math.max(0, box.x + box.w / 2)),
    y: Math.min(1, Math.max(0, box.y + box.h / 2)),
  };
}
