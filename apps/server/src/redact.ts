import type { AppSettings, CustomAgent } from "@swarmview/protocol";

/** Prefix used for masked secrets. Values starting with it are never saved back. */
export const MASK_PREFIX = "••••";

/** Returns a masked hint for a secret (last 4 characters), or null when unset. */
export function maskSecret(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return MASK_PREFIX;
  return `${MASK_PREFIX}${trimmed.slice(-4)}`;
}

/** True when a client sent back a masked placeholder instead of a real secret. */
export function isMaskedSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().startsWith(MASK_PREFIX);
}

/**
 * Settings safe to send to a browser: API keys are replaced by a masked hint
 * plus a `hasApiKey` flag. The real key never leaves the server.
 */
export function redactSettings(settings: AppSettings): AppSettings {
  const roleModels: NonNullable<AppSettings["llm"]["roleModels"]> = {};
  for (const [role, cfg] of Object.entries(settings.llm.roleModels ?? {})) {
    roleModels[role] = {
      ...cfg,
      apiKey: maskSecret(cfg.apiKey),
      hasApiKey: Boolean(cfg.apiKey?.trim()),
    };
  }
  return {
    ...settings,
    llm: {
      ...settings.llm,
      apiKey: maskSecret(settings.llm.apiKey),
      hasApiKey: Boolean(settings.llm.apiKey?.trim()),
      roleModels,
    },
  };
}

/** Custom agent safe to send to a browser (apiKey masked, hasApiKey flag added). */
export function redactAgent(agent: CustomAgent): CustomAgent {
  return {
    ...agent,
    apiKey: maskSecret(agent.apiKey),
    hasApiKey: Boolean(agent.apiKey?.trim()),
  };
}

/**
 * Removes secrets from free text before it is logged or returned in an error:
 * bearer tokens, common key shapes, JSON apiKey fields, and any known secret.
 */
export function scrubSecrets(text: string, knownSecret?: string | null): string {
  let out = text;
  if (knownSecret && knownSecret.trim().length >= 4) {
    out = out.split(knownSecret.trim()).join("[redacted]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]");
  out = out.replace(/\b(sk|pk|rk|gsk|xai|hf)[-_][A-Za-z0-9_\-]{6,}/g, "[redacted]");
  out = out.replace(/("?(?:api[_-]?key|authorization|token|secret)"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[redacted]");
  return out;
}
