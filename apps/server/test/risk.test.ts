import { describe, expect, it } from "vitest";
import type { RiskRule, Scenario } from "@swarmview/protocol";
import {
  PHONE_RULES,
  TRADING_RULES,
  enabledRuleKinds,
  evaluateRisk,
  isForbiddenTarget,
  type RiskContext,
  type RiskProposal,
} from "../src/risk";
import { target } from "./helpers";

function ctx(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    now: 1_000_000,
    killSwitch: false,
    dryRun: true,
    scenario: "phone",
    targets: [
      target("app_settings", { label: "Settings" }),
      target("toggle_wifi", { label: "Wi-Fi", checked: false, kind: "toggle" }),
      target("btn_factory_reset", { label: "Factory reset", kind: "danger" }),
      target("btn_pay", { label: "Pay now", kind: "button" }),
    ],
    androidBridgeConnected: false,
    androidDeviceDryRun: false,
    stepCount: 0,
    openPositions: 0,
    realizedDailyLossUsd: 0,
    lastTradeAt: null,
    marketPrice: 96_000,
    ...overrides,
  };
}

function proposal(overrides: Partial<RiskProposal> = {}): RiskProposal {
  return {
    signalId: "sig-1",
    scenario: "phone",
    action: "TAP",
    targetId: "toggle_wifi",
    source: "analyst",
    ...overrides,
  };
}

function tradingCtx(overrides: Partial<RiskContext> = {}): RiskContext {
  return ctx({ scenario: "trading", targets: [], ...overrides });
}

function trade(overrides: Partial<RiskProposal> = {}): RiskProposal {
  return {
    signalId: "trade-1",
    scenario: "trading",
    action: "BUY",
    targetId: "btn_buy",
    sizeUsd: 25,
    price: 96_000,
    source: "analyst",
    ...overrides,
  };
}

describe("risk: phone rules", () => {
  it("approves a dry-run tap on a registered target", () => {
    const result = evaluateRisk(proposal(), ctx(), PHONE_RULES);
    expect(result.decision.approved).toBe(true);
    expect(result.decision.reasons).toEqual([]);
    expect(result.decision.ruleKinds).toEqual([]);
    expect(result.checked).toEqual(enabledRuleKinds(PHONE_RULES));
    expect(result.checked).toContain("FORBIDDEN_TARGET");
    expect(result.checked).toContain("UNKNOWN_TARGET");
  });

  it("vetoes when the kill switch is engaged", () => {
    const result = evaluateRisk(proposal(), ctx({ killSwitch: true }), PHONE_RULES);
    expect(result.decision.approved).toBe(false);
    expect(result.decision.ruleKinds).toContain("KILL_SWITCH");
  });

  it("always vetoes factory reset and other forbidden targets", () => {
    for (const targetId of ["btn_factory_reset", "btn_pay", "uninstall_app", "btn_delete"]) {
      const result = evaluateRisk(proposal({ targetId }), ctx(), PHONE_RULES);
      expect(result.decision.approved, targetId).toBe(false);
      expect(result.decision.ruleKinds).toContain("FORBIDDEN_TARGET");
    }
  });

  it("vetoes high-stakes labels and danger-kind targets", () => {
    const targets = [
      target("row_1", { label: "Send money" }),
      target("row_2", { label: "Delete account" }),
      target("row_3", { label: "Change password" }),
      target("row_4", { label: "Pay now" }),
      target("row_5", { label: "Plain", kind: "danger" }),
      target("row_6", { label: "Transfer funds" }),
      target("row_7", { label: "Wi-Fi", kind: "toggle" }),
    ];
    const decisions = targets.map(
      (item) => evaluateRisk(proposal({ targetId: item.targetId }), ctx({ targets }), PHONE_RULES).decision.approved,
    );
    expect(decisions).toEqual([false, false, false, false, false, false, true]);
  });

  it("vetoes unknown node targets for TAP, but allows viewport-level BACK", () => {
    const unknownTap = evaluateRisk(proposal({ targetId: "ghost" }), ctx(), PHONE_RULES);
    expect(unknownTap.decision.approved).toBe(false);
    expect(unknownTap.decision.ruleKinds).toEqual(["UNKNOWN_TARGET"]);

    const back = evaluateRisk(proposal({ action: "BACK", targetId: "system_back" }), ctx(), PHONE_RULES);
    expect(back.decision.approved).toBe(true);

    const backWithTarget = evaluateRisk(
      proposal({ action: "BACK", targetId: "system_back" }),
      ctx({ targets: [target("system_back")] }),
      PHONE_RULES,
    );
    expect(backWithTarget.decision.approved).toBe(true);
  });

  it("requires an armed Android bridge for live gestures", () => {
    const noBridge = evaluateRisk(
      proposal(),
      ctx({ dryRun: false, androidBridgeConnected: false }),
      PHONE_RULES,
    );
    expect(noBridge.decision.approved).toBe(false);
    expect(noBridge.decision.ruleKinds).toContain("NO_BRIDGE");

    const deviceDry = evaluateRisk(
      proposal(),
      ctx({ dryRun: false, androidBridgeConnected: true, androidDeviceDryRun: true }),
      PHONE_RULES,
    );
    expect(deviceDry.decision.approved).toBe(false);
    expect(deviceDry.decision.reasons.join(" ")).toMatch(/dry-run/i);

    const armed = evaluateRisk(
      proposal(),
      ctx({ dryRun: false, androidBridgeConnected: true, androidDeviceDryRun: false }),
      PHONE_RULES,
    );
    expect(armed.decision.approved).toBe(true);
  });

  it("enforces the per-goal step budget and ignores disabled rules", () => {
    const capped = evaluateRisk(proposal(), ctx({ stepCount: 24 }), PHONE_RULES);
    expect(capped.decision.approved).toBe(false);
    expect(capped.decision.ruleKinds).toEqual(["MAX_STEPS"]);

    const disabled: RiskRule[] = PHONE_RULES.map((rule) =>
      rule.kind === "KILL_SWITCH" ? { ...rule, enabled: false } : rule,
    );
    const result = evaluateRisk(proposal(), ctx({ killSwitch: true }), disabled);
    expect(result.decision.approved).toBe(true);
    expect(result.checked).not.toContain("KILL_SWITCH");
  });

  it("vetoes targets, labels and packages in the Blocked Apps list", () => {
    const targets = [
      target("app_play", { label: "Play Store" }),
      target("app_wallet", { label: "Wallet" }),
      target("app_settings", { label: "Settings" }),
    ];
    const blocked = ["com.android.vending", "Wallet"];
    const byLabel = evaluateRisk(
      proposal({ targetId: "app_wallet" }),
      ctx({ targets, blockedApps: blocked }),
      PHONE_RULES,
    );
    expect(byLabel.decision.approved).toBe(false);
    expect(byLabel.decision.ruleKinds).toContain("FORBIDDEN_TARGET");
    expect(byLabel.decision.reasons.join(" ")).toMatch(/Blocked Apps/i);

    const byPackage = evaluateRisk(
      proposal({ targetId: "app_settings" }),
      ctx({ targets, blockedApps: blocked, packageName: "com.android.vending" }),
      PHONE_RULES,
    );
    expect(byPackage.decision.approved).toBe(false);
    expect(byPackage.decision.ruleKinds).toContain("FORBIDDEN_TARGET");

    const allowed = evaluateRisk(
      proposal({ targetId: "app_settings" }),
      ctx({ targets, blockedApps: blocked, packageName: "com.android.settings" }),
      PHONE_RULES,
    );
    expect(allowed.decision.approved).toBe(true);
  });

  it("collects every violation, not just the first", () => {
    const result = evaluateRisk(
      proposal({ targetId: "btn_factory_reset" }),
      ctx({ killSwitch: true, stepCount: 99 }),
      PHONE_RULES,
    );
    expect(result.decision.approved).toBe(false);
    expect(result.decision.ruleKinds).toEqual(
      expect.arrayContaining(["KILL_SWITCH", "FORBIDDEN_TARGET", "MAX_STEPS"]),
    );
    expect(result.decision.reasons.length).toBeGreaterThanOrEqual(3);
  });
});

describe("risk: isForbiddenTarget", () => {
  it("flags known ids, destructive labels and danger kinds only", () => {
    expect(isForbiddenTarget("btn_factory_reset")).toBe(true);
    expect(isForbiddenTarget("anything", target("x", { label: "Erase all data" }))).toBe(true);
    expect(isForbiddenTarget("anything", target("x", { label: "Wipe device" }))).toBe(true);
    expect(isForbiddenTarget("anything", target("x", { text: "Confirm payment" }))).toBe(true);
    expect(isForbiddenTarget("anything", target("x", { kind: "danger" }))).toBe(true);
    expect(isForbiddenTarget("toggle_wifi", target("toggle_wifi", { label: "Wi-Fi", kind: "toggle" }))).toBe(false);
    expect(isForbiddenTarget("settings_wifi", target("settings_wifi", { label: "Wi-Fi" }))).toBe(false);
  });
});

describe("risk: paper trading rules", () => {
  it("approves a small paper buy with a price", () => {
    const result = evaluateRisk(trade(), tradingCtx(), TRADING_RULES);
    expect(result.decision.approved).toBe(true);
  });

  it("vetoes oversized, non-positive, wrong-side and mismatched orders", () => {
    const tooBig = evaluateRisk(trade({ sizeUsd: 150 }), tradingCtx(), TRADING_RULES);
    expect(tooBig.decision.approved).toBe(false);
    expect(tooBig.decision.ruleKinds).toEqual(["MAX_ORDER_USD"]);

    const zero = evaluateRisk(trade({ sizeUsd: 0 }), tradingCtx(), TRADING_RULES);
    expect(zero.decision.approved).toBe(false);

    const mismatch = evaluateRisk(trade({ action: "SELL", targetId: "btn_buy" }), tradingCtx(), TRADING_RULES);
    expect(mismatch.decision.approved).toBe(false);
    expect(mismatch.decision.ruleKinds).toContain("UNKNOWN_TARGET");

    const weird = evaluateRisk(trade({ targetId: "positions_panel" }), tradingCtx(), TRADING_RULES);
    expect(weird.decision.approved).toBe(false);
  });

  it("vetoes during cooldown, at max open positions, and at the daily loss cap", () => {
    const cooldown = evaluateRisk(trade(), tradingCtx({ now: 100_500, lastTradeAt: 100_000 }), TRADING_RULES);
    expect(cooldown.decision.approved).toBe(false);
    expect(cooldown.decision.ruleKinds).toEqual(["MIN_COOLDOWN_MS"]);

    const afterCooldown = evaluateRisk(trade(), tradingCtx({ now: 101_300, lastTradeAt: 100_000 }), TRADING_RULES);
    expect(afterCooldown.decision.approved).toBe(true);

    const maxOpen = evaluateRisk(trade(), tradingCtx({ openPositions: 3 }), TRADING_RULES);
    expect(maxOpen.decision.approved).toBe(false);
    expect(maxOpen.decision.ruleKinds).toEqual(["MAX_OPEN_POSITIONS"]);

    const dailyLoss = evaluateRisk(trade(), tradingCtx({ realizedDailyLossUsd: 25 }), TRADING_RULES);
    expect(dailyLoss.decision.approved).toBe(false);
    expect(dailyLoss.decision.ruleKinds).toEqual(["MAX_DAILY_LOSS_USD"]);
  });

  it("vetoes missing market data, live trading, and kill switch", () => {
    const noMarket = evaluateRisk(
      trade({ price: undefined }),
      tradingCtx({ marketPrice: null }),
      TRADING_RULES,
    );
    expect(noMarket.decision.approved).toBe(false);
    expect(noMarket.decision.ruleKinds).toEqual(["NO_MARKET_DATA"]);

    const live = evaluateRisk(trade({ live: true }), tradingCtx(), TRADING_RULES);
    expect(live.decision.approved).toBe(false);
    expect(live.decision.ruleKinds).toEqual(["LIVE_TRADING_DISABLED"]);

    const killed = evaluateRisk(trade(), tradingCtx({ killSwitch: true }), TRADING_RULES);
    expect(killed.decision.approved).toBe(false);
    expect(killed.decision.ruleKinds).toEqual(["KILL_SWITCH"]);
  });

  it("does not apply phone-only rules to trading proposals", () => {
    const scenario: Scenario = "trading";
    const result = evaluateRisk(trade({ scenario }), tradingCtx(), PHONE_RULES);
    expect(result.decision.approved).toBe(true);
  });
});
