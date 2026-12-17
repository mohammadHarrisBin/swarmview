import type { Box, BridgeAction, TargetBox } from "@swarmview/protocol";

/* -------------------------------------------------------------------------- */
/* Simulated phone model (server side)                                        */
/* -------------------------------------------------------------------------- */

export const PHONE_SCREENS = ["launcher", "settings", "wifi", "bluetooth", "display"] as const;
export type PhoneScreen = (typeof PHONE_SCREENS)[number];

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

export function isPhoneScreen(value: unknown): value is PhoneScreen {
  return typeof value === "string" && (PHONE_SCREENS as readonly string[]).includes(value);
}

/**
 * Applied whenever the server emits a DRY_RUN phone EXECUTE. The web workspace
 * folds the exact same events with the same rules, so the server's model and
 * the visible phone stay in sync.
 */
export function applyPhoneTarget(state: PhoneState, targetId: string): PhoneState {
  switch (targetId) {
    case "app_settings":
      return { ...state, screen: "settings" };
    case "nav_home":
      return { ...state, screen: "launcher" };
    case "nav_back":
    case "system_back":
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

export type PhoneTask =
  | { kind: "open_settings" }
  | { kind: "wifi"; on: boolean }
  | { kind: "bluetooth"; on: boolean }
  | { kind: "dark"; on: boolean }
  | { kind: "factory_reset" };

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

  mentions.sort((a, b) => a.index - b.index);
  const tasks: PhoneTask[] = [];
  const seen = new Set<string>();
  for (const mention of mentions) {
    const key = mention.task.kind;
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
    return { kind: "propose", action: "TAP", targetId: need.targetId, reason: need.reason, confidence };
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
  return /\bscroll\b|\bswipe\s+(up|down|left|right)\b|\bnext\s+page\b/i.test(goal);
}

/** Extracts the literal to type for goals like `search for "coffee"` or `type hello`. */
export function extractTextInput(goal: string): string | null {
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
  if (keywords.length === 0) {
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
    if (score > 0) matches.push({ target, score });
  }
  if (matches.length === 0) {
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
    const pick = unsatisfied[0];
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

  const best = matches[0];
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
