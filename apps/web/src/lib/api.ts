import {
  AgentEventSchema,
  HealthResponseSchema,
  NetworkResponseSchema,
  RunSummarySchema,
  WS_PATH,
  type AgentEvent,
  type ChatSession,
  type HealthResponse,
  type Job,
  type NetworkResponse,
  type Routine,
  type RoutineView,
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

/** LAN addresses and phone WebSocket URLs for this server. */
export async function fetchNetwork(signal?: AbortSignal): Promise<NetworkResponse> {
  return getJson("/network", (value) => NetworkResponseSchema.parse(value), signal);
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

export async function fetchSettings(): Promise<any> {
  let response: Response;
  try {
    response = await fetch(`${getServerBaseUrl()}/settings`);
    const data = await response.json();
    return data?.settings ?? null;
  } catch {
    return null;
  }
}

export async function postSettings(
  settings: any,
): Promise<{ ok: true; settings: any } | { ok: false; error: string }> {
  let response: Response;
  try {
    response = await fetch(`${getServerBaseUrl()}/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(settings),
    });
  } catch {
    return { ok: false, error: "Could not reach the server. Is it running on port 8787?" };
  }
  const data = (await response.json().catch(() => null)) as
    | { ok?: boolean; settings?: unknown; error?: string; message?: string }
    | null;
  if (!response.ok || !data?.ok || !data.settings) {
    return { ok: false, error: data?.message ?? data?.error ?? `Server returned HTTP ${response.status}.` };
  }
  return { ok: true, settings: data.settings };
}

export async function testLlmEndpoint(config: { apiKey?: string; baseUrl?: string; model?: string }): Promise<{ ok: boolean; message?: string; error?: string; models?: string[] }> {
  try {
    const response = await fetch(`${getServerBaseUrl()}/models/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    return await response.json();
  } catch {
    return { ok: false, error: "Failed to connect to server." };
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const response = await fetch(`${getServerBaseUrl()}${path}`, init);
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

const JSON_HEADERS = { "content-type": "application/json" };

export async function fetchRoutines(): Promise<RoutineView[] | null> {
  const data = await apiJson<{ routines?: RoutineView[] }>("/routines");
  return Array.isArray(data?.routines) ? data.routines : null;
}

export async function saveRoutineApi(routine: Routine): Promise<RoutineView[] | null> {
  const data = await apiJson<{ routines?: RoutineView[] }>("/routines", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(routine),
  });
  return Array.isArray(data?.routines) ? data.routines : null;
}

export async function deleteRoutineApi(id: string): Promise<RoutineView[] | null> {
  const data = await apiJson<{ routines?: RoutineView[] }>(`/routines/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return Array.isArray(data?.routines) ? data.routines : null;
}

export async function fetchJobs(): Promise<Job[] | null> {
  const data = await apiJson<{ jobs?: Job[] }>("/jobs");
  return Array.isArray(data?.jobs) ? data.jobs : null;
}

export interface JobApiResult {
  ok: boolean;
  jobs?: Job[];
  job?: Job;
  error?: string;
  message?: string;
  fields?: Array<{ field: string; message: string }>;
  /** True only when the server could not be reached (real network failure). */
  network?: boolean;
}

async function jobRequest(path: string, init?: RequestInit): Promise<JobApiResult> {
  let response: Response;
  try {
    response = await fetch(`${getServerBaseUrl()}${path}`, init);
  } catch {
    return {
      ok: false,
      network: true,
      message: "Could not reach the server. Check that the server is running and try again.",
    };
  }
  const body = (await response.json().catch(() => null)) as (JobApiResult & { error?: string; message?: string }) | null;
  if (!response.ok || !body?.ok) {
    return {
      ok: false,
      network: false,
      error: body?.error ?? `http_${response.status}`,
      message:
        response.status === 404 && !body?.error
          ? `The server at ${getServerBaseUrl()} returned 404 on /jobs. An older/stale server process is likely still answering on port 8787 — stop it and restart the current server.`
          : (body?.message ?? `The server rejected the request (HTTP ${response.status}).`),
      ...(Array.isArray(body?.fields) ? { fields: body.fields } : {}),
    };
  }
  return { ...body, ok: true };
}

export async function saveJobApi(job: Job): Promise<JobApiResult> {
  return jobRequest("/jobs", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(job),
  });
}

export async function updateJobApi(id: string, job: Job, method: "PUT" | "PATCH" = "PATCH"): Promise<JobApiResult> {
  return jobRequest(`/jobs/${encodeURIComponent(id)}`, {
    method,
    headers: JSON_HEADERS,
    body: JSON.stringify(job),
  });
}

export async function postJobMessageApi(id: string, text: string): Promise<JobApiResult> {
  return jobRequest(`/jobs/${encodeURIComponent(id)}/messages`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ text }),
  });
}

export async function deleteJobApi(id: string): Promise<Job[] | null> {
  const data = await apiJson<{ jobs?: Job[] }>(`/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
  return Array.isArray(data?.jobs) ? data.jobs : null;
}

export async function jobActionApi(id: string, action: "start" | "pause" | "stop"): Promise<Job[] | null> {
  const data = await apiJson<{ jobs?: Job[] }>(`/jobs/${encodeURIComponent(id)}/${action}`, { method: "POST" });
  return Array.isArray(data?.jobs) ? data.jobs : null;
}

export async function fetchChats(): Promise<ChatSession[] | null> {
  const data = await apiJson<{ sessions?: ChatSession[] }>("/chats");
  return Array.isArray(data?.sessions) ? data.sessions : null;
}

export async function saveChatApi(session: ChatSession): Promise<ChatSession[] | null> {
  const data = await apiJson<{ sessions?: ChatSession[] }>("/chats", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(session),
  });
  return Array.isArray(data?.sessions) ? data.sessions : null;
}

export async function deleteChatApi(id: string): Promise<ChatSession[] | null> {
  const data = await apiJson<{ sessions?: ChatSession[] }>(`/chats/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return Array.isArray(data?.sessions) ? data.sessions : null;
}

export async function fetchAgents(): Promise<import("@swarmview/protocol").CustomAgent[] | null> {
  const data = await apiJson<{ agents?: import("@swarmview/protocol").CustomAgent[] }>("/agents");
  return Array.isArray(data?.agents) ? data.agents : null;
}

export async function saveAgentApi(agent: import("@swarmview/protocol").CustomAgent): Promise<import("@swarmview/protocol").CustomAgent[] | null> {
  const data = await apiJson<{ agents?: import("@swarmview/protocol").CustomAgent[] }>("/agents", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(agent),
  });
  return Array.isArray(data?.agents) ? data.agents : null;
}

export async function deleteAgentApi(id: string): Promise<import("@swarmview/protocol").CustomAgent[] | null> {
  const data = await apiJson<{ agents?: import("@swarmview/protocol").CustomAgent[] }>(`/agents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return Array.isArray(data?.agents) ? data.agents : null;
}

export async function verifyLlmModel(config: { apiKey?: string; baseUrl?: string; model?: string }): Promise<{ ok: boolean; message?: string; error?: string }> {
  try {
    const response = await fetch(`${getServerBaseUrl()}/models/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    return await response.json();
  } catch {
    return { ok: false, error: "Failed to connect to server." };
  }
}
