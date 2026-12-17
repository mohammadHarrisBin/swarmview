import {
  AgentEventSchema,
  HealthResponseSchema,
  RunSummarySchema,
  WS_PATH,
  type AgentEvent,
  type HealthResponse,
  type RunSummary,
  type WaitlistRequest,
} from "@swarmview/protocol";

/** HTTP base of the SwarmView server. Defaults to <current-host>:8787. */
export function getServerBaseUrl(): string {
  const fromEnv = import.meta.env.VITE_SERVER_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  if (typeof window === "undefined") return "http://localhost:8787";
  return `${window.location.protocol}//${window.location.hostname}:8787`;
}

/** WebSocket URL for the live stream: ws://localhost:8787/stream in local dev. */
export function getWsUrl(path = WS_PATH): string {
  const base = getServerBaseUrl().replace(/^http/, "ws");
  return `${base}${path}`;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function getJson<T>(path: string, parse: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${getServerBaseUrl()}${path}`, { signal, headers: { accept: "application/json" } });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : "network_error", 0);
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string"
        ? (body as { error: string }).error
        : `http_${response.status}`;
    throw new ApiError(message, response.status);
  }
  return parse(body);
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return getJson("/health", (value) => HealthResponseSchema.parse(value), signal);
}

export async function fetchRuns(signal?: AbortSignal): Promise<RunSummary[]> {
  return getJson(
    "/runs",
    (value) => {
      const obj = value as { runs?: unknown };
      return RunSummarySchema.array().parse(obj.runs ?? value);
    },
    signal,
  );
}

export async function fetchRun(runId: string, signal?: AbortSignal): Promise<{ summary: RunSummary; events: AgentEvent[] }> {
  return getJson(
    `/runs/${encodeURIComponent(runId)}`,
    (value) => {
      const obj = value as { run?: unknown; events?: unknown };
      return {
        summary: RunSummarySchema.parse(obj.run),
        events: AgentEventSchema.array().parse(obj.events),
      };
    },
    signal,
  );
}

export async function postWaitlist(payload: WaitlistRequest): Promise<{ ok: true; position?: number }> {
  let response: Response;
  try {
    response = await fetch(`${getServerBaseUrl()}/waitlist`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiError("Could not reach the server. Is it running on port 8787?", 0);
  }
  const body = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; position?: number } | null;
  if (!response.ok || !body?.ok) {
    throw new ApiError(body?.error ?? `http_${response.status}`, response.status);
  }
  return { ok: true, ...(body.position !== undefined ? { position: body.position } : {}) };
}
