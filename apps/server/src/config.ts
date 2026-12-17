import { randomBytes } from "node:crypto";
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
 * LLM config for the Analyst worker. Any OpenAI-compatible chat-completions
 * endpoint works (OpenAI, OpenRouter, Groq, local vLLM/Ollama proxy). Without
 * LLM_API_KEY + LLM_MODEL the analyst runs its deterministic heuristic and
 * `/health` reports `llm.driver = "heuristic"`.
 */
export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const apiKey = env.LLM_API_KEY?.trim() || null;
  const model = env.LLM_MODEL?.trim() || null;
  const baseUrlRaw = env.LLM_BASE_URL?.trim() || (apiKey && model ? "https://api.openai.com/v1" : "");
  const baseUrl = baseUrlRaw || null;
  const timeoutRaw = Number(env.ANALYST_TIMEOUT_MS ?? 8000);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 500 ? Math.trunc(timeoutRaw) : 8000;
  return { baseUrl, apiKey, model, timeoutMs };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const portRaw = Number(env.PORT ?? 8787);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? Math.trunc(portRaw) : 8787;
  return {
    port,
    host: env.HOST?.trim() || "0.0.0.0",
    dryRun: envFlag(env.DRY_RUN, true),
    allowDevEmit: envFlag(env.ALLOW_DEV_EMIT, true),
    dataDir: env.DATA_DIR?.trim() || "data",
    runId: env.RUN_ID?.trim() || makeRunId(),
    llm: loadLlmConfig(env),
    symbol: (env.SYMBOL?.trim() || "BTCUSDT").toUpperCase(),
    simulateFeed: envFlag(env.SIMULATED_FEED, false),
  };
}
