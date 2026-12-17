import { randomBytes } from "node:crypto";

export interface ServerConfig {
  port: number;
  host: string;
  /** DRY_RUN is true unless explicitly set to "false". */
  dryRun: boolean;
  allowDevEmit: boolean;
  dataDir: string;
  runId: string;
}

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !["false", "0", "no", "off"].includes(value.trim().toLowerCase());
}

export function makeRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  return `run-${stamp}-${randomBytes(2).toString("hex")}`;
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
  };
}
