import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AppSettingsSchema, type AppSettings } from "@swarmview/protocol";
import type { LlmConfig } from "./analyst";

export interface ServerConfig {
  port: number;
  host: string;
  /** DRY_RUN is true unless explicitly set to "false". */
  dryRun: boolean;
  allowDevEmit: boolean;
  dataDir: string;
  runId: string;
  llm: LlmConfig;
  symbol: string;
  /** SIMULATED_FEED=true forces the local price walk (no Binance requests). */
  simulateFeed: boolean;
}

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !["false", "0", "no", "off"].includes(value.trim().toLowerCase());
}

export function makeRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  return `run-${stamp}-${randomBytes(2).toString("hex")}`;
}

/**
 * Cheapest model offered by the default Nebius Token Factory endpoint
 * (GLM-5.3-Flash and MiniMax-M3.1-Flash were not in its /v1/models list;
 * GLM-5.4 is dropped as too expensive). Per-agent routing can override it.
 */
export const DEFAULT_SWARM_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017-fast";
export const DEFAULT_SWARM_BASE_URL = "https://api.tokenfactory.eu-south1.nebius.com/v1";

export const DEFAULT_SETTINGS: AppSettings = {
  llm: {
    provider: "nebius",
    apiKey: null,
    baseUrl: DEFAULT_SWARM_BASE_URL,
    model: DEFAULT_SWARM_MODEL,
    roleModels: {},
  },
  blockedApps: [
    "com.android.vending",
    "com.bank.app",
    "Wallet",
    "CryptoWallet",
    "com.facebook.katana",
  ],
  fastMode: true,
};

/** Trims, drops empty entries and removes case-insensitive duplicates (max 100). */
export function dedupeApps(apps: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of apps) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

export function loadSettings(dataDir: string, env: NodeJS.ProcessEnv = process.env): AppSettings {
  const file = join(dataDir, "settings.json");
  let fileSettings: Partial<AppSettings> = {};
  if (existsSync(file)) {
    try {
      const parsed = AppSettingsSchema.partial().safeParse(JSON.parse(readFileSync(file, "utf8")));
      fileSettings = parsed.success ? parsed.data : {};
    } catch {
      fileSettings = {};
    }
  }

  const envApiKey = env.LLM_API_KEY?.trim() || null;
  const envModel = env.LLM_MODEL?.trim() || null;
  const envBaseUrl = env.LLM_BASE_URL?.trim() || (envApiKey && envModel ? "https://api.openai.com/v1" : null);

  // Empty strings in the saved file count as "not set" so env fallback still works.
  const pick = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  };
  const apiKey = pick(fileSettings.llm?.apiKey) ?? envApiKey;
  const model = pick(fileSettings.llm?.model) ?? envModel ?? DEFAULT_SWARM_MODEL;
  const baseUrl = pick(fileSettings.llm?.baseUrl) ?? envBaseUrl ?? DEFAULT_SWARM_BASE_URL;
  const blockedApps = fileSettings.blockedApps ? dedupeApps(fileSettings.blockedApps) : DEFAULT_SETTINGS.blockedApps;

  return {
    llm: {
      provider: fileSettings.llm?.provider ?? "nebius",
      apiKey,
      baseUrl,
      model,
      roleModels: fileSettings.llm?.roleModels ?? {},
    },
    blockedApps,
    fastMode: fileSettings.fastMode ?? true,
  };
}

export function saveSettings(dataDir: string, settings: AppSettings): void {
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }
  const file = join(dataDir, "settings.json");
  // Owner-only permissions where the OS supports them (Windows ignores the mode bits).
  writeFileSync(file, JSON.stringify(settings, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Some filesystems (e.g. FAT/exFAT, Windows) do not support POSIX modes.
  }
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env, settings?: AppSettings): LlmConfig {
  const pick = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  };
  const apiKey = pick(settings?.llm.apiKey) ?? env.LLM_API_KEY?.trim() ?? null;
  const model = pick(settings?.llm.model) ?? env.LLM_MODEL?.trim() ?? DEFAULT_SWARM_MODEL;
  const baseUrlRaw = pick(settings?.llm.baseUrl) ?? env.LLM_BASE_URL?.trim() ?? DEFAULT_SWARM_BASE_URL;
  const baseUrl = baseUrlRaw || null;
  const timeoutRaw = Number(env.ANALYST_TIMEOUT_MS ?? 8000);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 500 ? Math.trunc(timeoutRaw) : 8000;
  return { baseUrl, apiKey, model, timeoutMs };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const dataDir = env.DATA_DIR?.trim() || "data";
  const settings = loadSettings(dataDir, env);
  const portRaw = Number(env.PORT ?? 8787);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? Math.trunc(portRaw) : 8787;
  return {
    port,
    host: env.HOST?.trim() || "0.0.0.0",
    dryRun: envFlag(env.DRY_RUN, true),
    allowDevEmit: envFlag(env.ALLOW_DEV_EMIT, true),
    dataDir,
    runId: env.RUN_ID?.trim() || makeRunId(),
    llm: loadLlmConfig(env, settings),
    symbol: (env.SYMBOL?.trim() || "BTCUSDT").toUpperCase(),
    simulateFeed: envFlag(env.SIMULATED_FEED, false),
  };
}
