import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CustomAgent, Routine } from "@swarmview/protocol";
import { loadAutomation, saveAutomation } from "../src/automation";
import { DEFAULT_SETTINGS, DEFAULT_SWARM_MODEL, loadSettings, saveSettings } from "../src/config";
import { SwarmEngine } from "../src/engine";
import { makeEmitter, silentLogger } from "./helpers";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEngine(dataDir: string): SwarmEngine {
  return new SwarmEngine({
    emit: makeEmitter().emit,
    log: silentLogger,
    dataDir,
    dryRun: true,
    llm: { baseUrl: null, apiKey: null, model: null, timeoutMs: 1000 },
  });
}

const routine: Routine = {
  id: "rt-morning",
  name: "Morning check",
  goal: "Open Settings and turn on Wi-Fi",
  agentId: "analyst",
  trigger: "on_start",
};

const agent: CustomAgent = {
  id: "agent-helper",
  name: "Helper",
  role: "analyst",
  description: "Custom helper agent",
  color: "#0EA5E9",
  model: "zai-org/GLM-5.4",
  baseUrl: "https://llm.test/v1",
};

describe("settings persistence", () => {
  it("returns defaults when no settings file exists", () => {
    const settings = loadSettings(tempDir(), {});
    expect(settings.llm.provider).toBe(DEFAULT_SETTINGS.llm.provider);
    expect(settings.llm.roleModels).toEqual({});
    expect(settings.blockedApps).toEqual(DEFAULT_SETTINGS.blockedApps);
    expect(settings.fastMode).toBe(true);
  });

  it("round-trips model, role routing and blocked apps through settings.json", () => {
    const dir = tempDir();
    saveSettings(dir, {
      llm: {
        provider: "openai",
        apiKey: "sk-test",
        baseUrl: "https://llm.test/v1",
        model: "zai-org/GLM-5.4",
        roleModels: { analyst: { model: "deepseek-ai/DeepSeek-V4.1-Flash-1017-fast" } },
      },
      blockedApps: ["com.android.vending", "Wallet"],
      fastMode: false,
    });
    const loaded = loadSettings(dir, {});
    expect(loaded.llm.model).toBe("zai-org/GLM-5.4");
    expect(loaded.llm.roleModels?.analyst?.model).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017-fast");
    expect(loaded.blockedApps).toEqual(["com.android.vending", "Wallet"]);
    expect(loaded.fastMode).toBe(false);
  });

  it("falls back to defaults on corrupt settings.json", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), "{not json", "utf8");
    const loaded = loadSettings(dir, {});
    expect(loaded.llm.model).toBe(DEFAULT_SWARM_MODEL);
    expect(loaded.blockedApps).toEqual(DEFAULT_SETTINGS.blockedApps);
  });

  it("defaults to the cheap swarm model and writes settings.json with owner-only mode on POSIX", () => {
    const dir = tempDir();
    const settings = loadSettings(dir, {});
    expect(settings.llm.model).toBe(DEFAULT_SWARM_MODEL);
    expect(DEFAULT_SWARM_MODEL).toBe("deepseek-ai/DeepSeek-V4.1-Flash-1017-fast");
    saveSettings(dir, settings);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "settings.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("ignores invalid saved fields and lets env keys fill empty saved values", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ llm: { apiKey: "", model: "", provider: "openai" }, blockedApps: "Wallet", fastMode: "yes" }),
      "utf8",
    );
    const loaded = loadSettings(dir, { LLM_API_KEY: "env-key", LLM_MODEL: "env-model" });
    expect(loaded.llm.apiKey).toBe("env-key");
    expect(loaded.llm.model).toBe("env-model");
    expect(loaded.blockedApps).toEqual(DEFAULT_SETTINGS.blockedApps);
    expect(loaded.fastMode).toBe(true);
  });

  it("sanitizes blocked apps and empty strings when settings are updated", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.updateSettings({
      llm: { provider: "openai", apiKey: "   ", baseUrl: "  https://llm.test/v1  ", model: "  " },
      blockedApps: [" Wallet ", "Wallet", "  ", "Bank"],
    });
    expect(engine.settings.llm.apiKey).toBeNull();
    expect(engine.settings.llm.baseUrl).toBe("https://llm.test/v1");
    expect(engine.settings.llm.model).toBeNull();
    expect(engine.settings.blockedApps).toEqual(["Wallet", "Bank"]);
    engine.close();
  });
});

describe("automation persistence", () => {
  it("round-trips routines and custom agents through automation.json", () => {
    const dir = tempDir();
    saveAutomation(dir, { routines: [routine], customAgents: [agent] });
    const loaded = loadAutomation(dir);
    expect(loaded.routines).toEqual([routine]);
    expect(loaded.customAgents).toEqual([agent]);
  });

  it("drops invalid entries and survives corrupt files", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "automation.json"), JSON.stringify({ routines: [{ id: "" }], customAgents: "nope" }), "utf8");
    expect(loadAutomation(dir)).toEqual({ routines: [], customAgents: [] });
    writeFileSync(join(dir, "automation.json"), "garbage", "utf8");
    expect(loadAutomation(dir)).toEqual({ routines: [], customAgents: [] });
  });
});

describe("engine settings + automation", () => {
  it("persists updateSettings, merges roleModels and reloads on restart", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.updateSettings({
      llm: {
        provider: "openai",
        apiKey: "sk-test",
        baseUrl: "https://llm.test/v1",
        model: "zai-org/GLM-5.4",
        roleModels: { analyst: { model: "model-a" } },
      },
      blockedApps: ["com.bank.app"],
    });
    engine.updateSettings({ llm: { roleModels: { risk: { model: "model-b" } } } as never });

    const onDisk = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(onDisk.llm.model).toBe("zai-org/GLM-5.4");
    expect(onDisk.llm.roleModels).toEqual({ analyst: { model: "model-a" }, risk: { model: "model-b" } });
    expect(onDisk.blockedApps).toEqual(["com.bank.app"]);

    const restarted = makeEngine(dir);
    expect(restarted.settings.llm.model).toBe("zai-org/GLM-5.4");
    expect(restarted.settings.llm.roleModels?.analyst?.model).toBe("model-a");
    expect(restarted.settings.blockedApps).toEqual(["com.bank.app"]);
  });

  it("saves, updates and deletes routines and agents on disk", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.saveRoutine(routine);
    engine.saveRoutine({ ...routine, name: "Morning check v2" });
    engine.saveAgent(agent);

    let disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk.routines).toHaveLength(1);
    expect(disk.routines[0].name).toBe("Morning check v2");
    expect(disk.customAgents).toEqual([agent]);

    const restarted = makeEngine(dir);
    expect(restarted.routines).toHaveLength(1);
    expect(restarted.customAgents).toHaveLength(1);

    restarted.deleteRoutine(routine.id);
    restarted.deleteAgent(agent.id);
    disk = JSON.parse(readFileSync(join(dir, "automation.json"), "utf8"));
    expect(disk).toEqual({ routines: [], customAgents: [] });
  });

  it("runs an on_start routine when START is pressed with the default goal", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.saveRoutine({ ...routine, trigger: "on_start" });
    engine.handleCommand({ type: "START" });
    expect(engine.goal).toBe(routine.goal);
    engine.close();
  });

  it("keeps a custom goal instead of overriding it with an on_start routine", () => {
    const dir = tempDir();
    const engine = makeEngine(dir);
    engine.saveRoutine({ ...routine, trigger: "on_start" });
    engine.handleCommand({ type: "SET_GOAL", value: "Open Notes app" });
    engine.handleCommand({ type: "START" });
    expect(engine.goal).toBe("Open Notes app");
    engine.close();
  });
});
