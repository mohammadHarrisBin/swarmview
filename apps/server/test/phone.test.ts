import { describe, expect, it } from "vitest";
import {
  INITIAL_PHONE_STATE,
  applyPhoneTarget,
  extractTextInput,
  goalKeywords,
  parsePhoneGoal,
  planFromTargetLabels,
  planPhoneStep,
  syncPhoneFromTargets,
  type PhoneState,
} from "../src/phone";
import { target } from "./helpers";

function runPlanner(goal: string, start: PhoneState = INITIAL_PHONE_STATE, vetoed: string[] = []) {
  let state = start;
  const steps: string[] = [];
  const vetoedSet = new Set(vetoed);
  for (let i = 0; i < 20; i += 1) {
    const plan = planPhoneStep({ goal, state, vetoedTargets: vetoedSet });
    if (plan.kind !== "propose") return { plan, state, steps };
    steps.push(plan.targetId);
    state = applyPhoneTarget(state, plan.targetId);
  }
  throw new Error("planner did not terminate");
}

describe("phone model", () => {
  it("applies taps to screens and toggles", () => {
    let state = INITIAL_PHONE_STATE;
    state = applyPhoneTarget(state, "app_settings");
    expect(state.screen).toBe("settings");
    state = applyPhoneTarget(state, "settings_wifi");
    expect(state.screen).toBe("wifi");
    state = applyPhoneTarget(state, "toggle_wifi");
    expect(state.wifi).toBe(true);
    state = applyPhoneTarget(state, "toggle_wifi");
    expect(state.wifi).toBe(false);
    state = applyPhoneTarget(state, "nav_back");
    expect(state.screen).toBe("settings");
    state = applyPhoneTarget(state, "nav_back");
    expect(state.screen).toBe("launcher");
    expect(applyPhoneTarget(state, "nav_back").screen).toBe("launcher");
    expect(applyPhoneTarget(state, "unknown_id").screen).toBe("launcher");
  });

  it("syncs the server model from registered target state", () => {
    const synced = syncPhoneFromTargets(
      { ...INITIAL_PHONE_STATE, wifi: false, screen: "launcher" },
      [
        target("toggle_wifi", { checked: true }),
        target("toggle_dark", { checked: true }),
        target("settings_wifi"),
      ],
      "wifi",
    );
    expect(synced).toEqual({ screen: "wifi", wifi: true, bluetooth: false, dark: true });
    // Unknown / switching screens never clobber the known screen.
    expect(syncPhoneFromTargets(synced, [], "switching").screen).toBe("wifi");
  });
});

describe("parsePhoneGoal", () => {
  it("parses the canonical settings goal", () => {
    expect(parsePhoneGoal("Open Settings and turn on Wi-Fi")).toEqual([
      { kind: "open_settings" },
      { kind: "wifi", on: true },
    ]);
  });

  it("understands off/disable phrasing", () => {
    expect(parsePhoneGoal("Turn off Wi-Fi")).toEqual([{ kind: "wifi", on: false }]);
    expect(parsePhoneGoal("Disable bluetooth")).toEqual([{ kind: "bluetooth", on: false }]);
    expect(parsePhoneGoal("Enable dark mode")).toEqual([{ kind: "dark", on: true }]);
    expect(parsePhoneGoal("Turn off dark theme")).toEqual([{ kind: "dark", on: false }]);
  });

  it("orders multiple tasks by mention and dedupes", () => {
    expect(parsePhoneGoal("Turn on Bluetooth and enable Wi-Fi, then enable Wi-Fi again")).toEqual([
      { kind: "bluetooth", on: true },
      { kind: "wifi", on: true },
    ]);
  });

  it("recognises factory reset phrasing", () => {
    for (const goal of [
      "Factory reset the phone",
      "Reset my phone",
      "Wipe the device",
      "Erase all data",
    ]) {
      expect(parsePhoneGoal(goal), goal).toEqual([{ kind: "factory_reset" }]);
    }
  });

  it("returns no tasks for unknown goals", () => {
    expect(parsePhoneGoal("Order a pizza")).toEqual([]);
  });
});

describe("planPhoneStep", () => {
  it("plans the full Wi-Fi goal from the launcher", () => {
    const { plan, state, steps } = runPlanner("Open Settings and turn on Wi-Fi");
    expect(steps).toEqual(["app_settings", "settings_wifi", "toggle_wifi"]);
    expect(plan.kind).toBe("done");
    expect(state).toEqual({ screen: "wifi", wifi: true, bluetooth: false, dark: false });
  });

  it("does nothing when the toggle already matches", () => {
    const state: PhoneState = { screen: "wifi", wifi: true, bluetooth: false, dark: false };
    expect(planPhoneStep({ goal: "Turn on Wi-Fi", state }).kind).toBe("done");
    const plan = planPhoneStep({ goal: "Turn off Wi-Fi", state });
    expect(plan).toMatchObject({ kind: "propose", targetId: "toggle_wifi" });
  });

  it("navigates back to settings when the task lives on another screen", () => {
    const state: PhoneState = { screen: "wifi", wifi: true, bluetooth: false, dark: false };
    const plan = planPhoneStep({ goal: "Turn on Bluetooth", state });
    expect(plan).toMatchObject({ kind: "propose", targetId: "nav_back" });
  });

  it("returns unknown for unmodelled goals", () => {
    expect(planPhoneStep({ goal: "Order a pizza", state: INITIAL_PHONE_STATE }).kind).toBe("unknown");
  });

  it("blocks a goal whose target was vetoed", () => {
    const vetoed = new Set(["btn_factory_reset"]);
    const state: PhoneState = { screen: "settings", wifi: false, bluetooth: false, dark: false };
    const plan = planPhoneStep({ goal: "Factory reset the phone", state, vetoedTargets: vetoed });
    expect(plan.kind).toBe("blocked");
    const vetoedToggle = planPhoneStep({
      goal: "Turn on Wi-Fi",
      state: { screen: "wifi", wifi: false, bluetooth: false, dark: false },
      vetoedTargets: new Set(["toggle_wifi"]),
    });
    expect(vetoedToggle.kind).toBe("blocked");
  });

  it("plans factory reset through the settings row for risk to veto", () => {
    expect(planPhoneStep({ goal: "Factory reset the phone", state: INITIAL_PHONE_STATE })).toMatchObject({
      kind: "propose",
      targetId: "app_settings",
    });
    const onSettings: PhoneState = { screen: "settings", wifi: false, bluetooth: false, dark: false };
    const plan = planPhoneStep({ goal: "Factory reset the phone", state: onSettings });
    expect(plan).toMatchObject({ kind: "propose", targetId: "btn_factory_reset" });
    const blocked = planPhoneStep({
      goal: "Factory reset the phone",
      state: onSettings,
      vetoedTargets: new Set(["btn_factory_reset"]),
    });
    expect(blocked.kind).toBe("blocked");
  });
});

describe("generic label planner (Android bridge)", () => {
  const targets = [
    target("n_1", { label: "Search", kind: "input", clickable: true }),
    target("n_2", { label: "Wi-Fi", kind: "toggle", checked: false, clickable: true }),
    target("n_3", { label: "Bluetooth", kind: "toggle", checked: true, clickable: true }),
    target("n_4", { label: "Back", kind: "nav", clickable: true }),
    target("n_5", { label: "Messages list", kind: "other" }),
    target("n_6", { label: "Delete account", kind: "button", clickable: true }),
  ];

  it("picks a matching toggle and respects the desired state", () => {
    const plan = planFromTargetLabels({ goal: "turn on wifi", targets });
    expect(plan).toMatchObject({ kind: "propose", action: "TAP", targetId: "n_2" });
    expect(planFromTargetLabels({ goal: "turn on bluetooth", targets }).kind).toBe("done");
  });

  it("prefers a Back target for back goals and falls back to system back", () => {
    expect(planFromTargetLabels({ goal: "go back", targets })).toMatchObject({ action: "TAP", targetId: "n_4" });
    const noBack = planFromTargetLabels({ goal: "go back", targets: targets.filter((t) => t.targetId !== "n_4") });
    expect(noBack).toMatchObject({ kind: "propose", action: "BACK", targetId: "system_back" });
  });

  it("uses a list target for scrolling or a synthetic one", () => {
    expect(planFromTargetLabels({ goal: "scroll down", targets })).toMatchObject({
      action: "SCROLL",
      targetId: "n_5",
    });
    const synthetic = planFromTargetLabels({ goal: "scroll down", targets: targets.filter((t) => t.targetId !== "n_5") });
    expect(synthetic).toMatchObject({ action: "SCROLL", targetId: "system_scroll" });
  });

  it("fills text into a matching input node", () => {
    const plan = planFromTargetLabels({ goal: 'search for "coffee"', targets });
    expect(plan).toMatchObject({ action: "TEXT_INPUT", targetId: "n_1", text: "coffee" });
  });

  it("blocks forbidden/vetoed targets and reports unknown", () => {
    const vetoed = planFromTargetLabels({ goal: "tap delete account", targets, vetoedTargets: new Set(["n_6"]) });
    expect(vetoed.kind).toBe("blocked");
    expect(planFromTargetLabels({ goal: "order a pizza", targets }).kind).toBe("unknown");
    expect(planFromTargetLabels({ goal: "open settings", targets: [] }).kind).toBe("unknown");
  });

  it("extracts typed text and keywords", () => {
    expect(extractTextInput("type hello world")).toBe("hello world");
    expect(extractTextInput('search for "coffee"')).toBe("coffee");
    expect(extractTextInput("open settings")).toBeNull();
    expect(goalKeywords("Open Settings and turn on Wi-Fi")).toEqual(["settings", "wifi"]);
  });
});
