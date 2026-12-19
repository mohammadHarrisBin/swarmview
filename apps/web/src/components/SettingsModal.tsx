import { useEffect, useRef, useState } from "react";
import { fetchHealth, fetchJobs, fetchSettings, postSettings, testLlmEndpoint, verifyLlmModel } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { IconCheck, IconGear, IconShield, IconWarning, IconZap } from "./Icons";

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSettingsSaved?: () => void;
}

const CHEAP_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017-fast";
const NEBIUS_URL = "https://api.tokenfactory.eu-south1.nebius.com/v1";

const MODEL_PRESETS: Record<string, { name: string; url: string; models: string[] }> = {
  nebius: {
    name: "Nebius Token Factory",
    url: NEBIUS_URL,
    models: [CHEAP_MODEL],
  },
  openai: {
    name: "OpenAI",
    url: "https://api.openai.com/v1",
    models: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o3-mini"],
  },
  openrouter: {
    name: "OpenRouter",
    url: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-3.5-sonnet", "deepseek/deepseek-r1", "meta-llama/llama-3.3-70b-instruct", "openai/gpt-4o-mini"],
  },
  groq: {
    name: "Groq",
    url: "https://api.groq.com/openai/v1",
    models: ["llama-3.3-70b-versatile", "mixtral-8x7b-32768", "deepseek-r1-distill-llama-70b"],
  },
  ollama: {
    name: "Ollama / Local",
    url: "http://localhost:11434/v1",
    models: ["llama3.3", "qwen2.5", "mistral", "deepseek-r1:8b"],
  },
  custom: {
    name: "Custom Endpoint",
    url: "",
    models: [],
  },
};

export function SettingsModal({ isOpen, onClose, onSettingsSaved }: SettingsModalProps) {
  const cardRef = useModalA11y<HTMLDivElement>(isOpen, onClose);
  const savedTimerRef = useRef<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [provider, setProvider] = useState<string>("nebius");
  const [apiKey, setApiKey] = useState<string>("");
  const [keyHint, setKeyHint] = useState<string | null>(null);
  const [hasSavedKey, setHasSavedKey] = useState<boolean>(false);
  const [keyCleared, setKeyCleared] = useState<boolean>(false);
  const [roleHasKey, setRoleHasKey] = useState<Record<string, boolean>>({});
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [baseUrl, setBaseUrl] = useState<string>(NEBIUS_URL);
  const [model, setModel] = useState<string>(CHEAP_MODEL);
  const [fastMode, setFastMode] = useState<boolean>(true);
  const [stepBudget, setStepBudget] = useState<number>(24);
  const [repeatLimit, setRepeatLimit] = useState<number>(2);
  const [diagRunning, setDiagRunning] = useState<boolean>(false);
  const [diagItems, setDiagItems] = useState<Array<{ name: string; level: "ok" | "warn" | "fail"; detail: string; fix?: string }> | null>(null);
  const [blockedApps, setBlockedApps] = useState<string[]>([
    "com.android.vending",
    "com.bank.app",
    "Wallet",
    "CryptoWallet",
    "com.facebook.katana",
  ]);
  const [newBlockedApp, setNewBlockedApp] = useState<string>("");
  const [testing, setTesting] = useState<boolean>(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message?: string; error?: string; models?: string[] } | null>(null);
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [savedSuccess, setSavedSuccess] = useState<boolean>(false);
  const [roleModels, setRoleModels] = useState<Record<string, { model?: string | null; baseUrl?: string | null; apiKey?: string | null }>>({});

  useEffect(() => {
    if (!isOpen) return;
    setSaveError(null);
    setLoadError(null);
    setKeyCleared(false);
    void (async () => {
      const current = await fetchSettings();
      if (!current) {
        setLoadError("Could not load saved settings from the server. Showing defaults.");
      }
      if (current) {
        if (current.llm) {
          setProvider(current.llm.provider ?? "nebius");
          // The server only returns a masked hint; never put it back into the input.
          const savedKey = Boolean(current.llm.hasApiKey ?? current.llm.apiKey);
          setHasSavedKey(savedKey);
          setKeyHint(savedKey && typeof current.llm.apiKey === "string" ? current.llm.apiKey : null);
          setApiKey("");
          setBaseUrl(current.llm.baseUrl ?? NEBIUS_URL);
          setModel(current.llm.model ?? CHEAP_MODEL);
        }
        if (Array.isArray(current.blockedApps)) {
          setBlockedApps(current.blockedApps);
        }
        if (typeof current.fastMode === "boolean") {
          setFastMode(current.fastMode);
        }
        if (typeof current.stepBudget === "number" && Number.isFinite(current.stepBudget)) {
          setStepBudget(Math.max(4, Math.min(100, Math.round(current.stepBudget))));
        } else {
          setStepBudget(24);
        }
        if (typeof current.repeatLimit === "number" && Number.isFinite(current.repeatLimit)) {
          setRepeatLimit(Math.max(2, Math.min(10, Math.round(current.repeatLimit))));
        } else {
          setRepeatLimit(2);
        }
        if (current.llm?.roleModels && typeof current.llm.roleModels === "object") {
          const cleaned: Record<string, { model?: string | null; baseUrl?: string | null; apiKey?: string | null }> = {};
          const hasKey: Record<string, boolean> = {};
          for (const [role, cfg] of Object.entries(current.llm.roleModels as Record<string, { model?: string | null; baseUrl?: string | null; apiKey?: string | null; hasApiKey?: boolean }>)) {
            cleaned[role] = { model: cfg.model ?? null, baseUrl: cfg.baseUrl ?? null, apiKey: "" };
            hasKey[role] = Boolean(cfg.hasApiKey ?? cfg.apiKey);
          }
          setRoleModels(cleaned);
          setRoleHasKey(hasKey);
        }
      }
    })();
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) return;
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleProviderChange = (newProvider: string) => {
    setProvider(newProvider);
    const preset = MODEL_PRESETS[newProvider];
    if (preset) {
      if (preset.url) setBaseUrl(preset.url);
      if (preset.models.length > 0 && !preset.models.includes(model)) {
        setModel(preset.models[0] ?? "");
      }
    }
  };

  const handleAddBlockedApp = () => {
    const trimmed = newBlockedApp.trim();
    if (!trimmed || blockedApps.includes(trimmed)) return;
    setBlockedApps([...blockedApps, trimmed]);
    setNewBlockedApp("");
  };

  const handleRemoveBlockedApp = (appToRemove: string) => {
    setBlockedApps(blockedApps.filter((a) => a !== appToRemove));
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    const res = await verifyLlmModel({ apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), model: model.trim() });
    setTesting(false);
    setTestResult(res);
  };

  const handleRunDiagnostics = async () => {
    setDiagRunning(true);
    const items: Array<{ name: string; level: "ok" | "warn" | "fail"; detail: string; fix?: string }> = [];
    try {
      const h = await fetchHealth();
      const capsOk = Boolean(h.capabilities?.jobs && h.capabilities?.deviceDryRun && h.capabilities?.repeatGuard);
      items.push({
        name: "Server /health",
        level: capsOk && h.startedAt ? "ok" : "warn",
        detail: `v${h.version} · PID ${h.pid ?? "?"}${typeof h.uptimeSec === "number" ? ` · up ${h.uptimeSec}s` : ""}`,
        ...(capsOk && h.startedAt ? {} : { fix: "A stale server build may be answering on port 8787. Stop it and restart." }),
      });
      items.push({
        name: "LLM Provider",
        level: h.llm.configured ? "ok" : "warn",
        detail: h.llm.configured ? `${h.llm.driver} · ${h.llm.model ?? "default"}` : "No API key saved (using local heuristic fallback)",
        ...(h.llm.configured ? {} : { fix: "Paste an API key above and click Test LLM Connection for full AI planning." }),
      });
      const phoneConnected = h.androidBridgeConnected;
      const devDry = h.deviceDryRun ?? h.androidDevice?.deviceDryRun ?? null;
      items.push({
        name: "Android Bridge",
        level: !phoneConnected ? "warn" : devDry === false && !h.dryRun && !h.killSwitch ? "ok" : "warn",
        detail: !phoneConnected
          ? "No phone connected (web simulator active)"
          : `${h.androidDevice?.model ?? "Phone"} · Server DRY_RUN=${h.dryRun ? "ON" : "OFF"} · Device DRY_RUN=${devDry === null ? "unknown" : devDry ? "ON" : "OFF"}`,
        ...(!phoneConnected
          ? { fix: "Open SwarmView on your phone and tap Connect on the same Wi-Fi." }
          : devDry === true
            ? { fix: "Flip Device DRY_RUN OFF on the phone app to allow real taps." }
            : h.dryRun
              ? { fix: "Turn Server DRY_RUN OFF in the Phone panel when ready for real taps." }
              : {}),
      });
    } catch {
      items.push({
        name: "Server /health",
        level: "fail",
        detail: "Could not reach SwarmView server",
        fix: "Start the server with pnpm dev:server (port 8787).",
      });
    }
    try {
      const jobs = await fetchJobs();
      items.push({
        name: "Jobs Persistence (/jobs)",
        level: jobs !== null ? "ok" : "fail",
        detail: jobs !== null ? `Reachable · ${jobs.length} saved job${jobs.length === 1 ? "" : "s"}` : "Failed to load /jobs",
        ...(jobs !== null ? {} : { fix: "Check if a stale server is holding port 8787." }),
      });
    } catch {
      items.push({
        name: "Jobs Persistence (/jobs)",
        level: "fail",
        detail: "Request to /jobs failed",
        fix: "Restart the SwarmView server.",
      });
    }
    setDiagItems(items);
    setDiagRunning(false);
  };

  const handleDetectModels = async () => {
    setTesting(true);
    setTestResult(null);
    const res = await testLlmEndpoint({ apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), model: model.trim() });
    setTesting(false);
    if (res.ok && Array.isArray(res.models)) {
      setDetectedModels(res.models);
      const currentMissing = res.models.length > 0 && !res.models.includes(model.trim());
      if (currentMissing) {
        setTestResult({
          ok: false,
          error: `Found ${res.models.length} models. Current model "${model.trim()}" is not on this endpoint — pick one below.`,
        });
      } else {
        setTestResult({ ok: true, message: `Found ${res.models.length} models on this endpoint.` });
      }
    } else {
      setTestResult(res);
    }
  };

  const updateRoleModel = (role: string, field: "model" | "baseUrl" | "apiKey", value: string) => {
    setRoleModels((prev) => ({
      ...prev,
      [role]: { ...(prev[role] ?? {}), [field]: field === "apiKey" ? value : value.trim() || null },
    }));
  };

  const handleSave = async () => {
    setSaveError(null);
    setSaving(true);
    // Blank key input keeps the saved key; "Remove saved key" sends null explicitly.
    const nextKey = apiKey.trim() ? apiKey.trim() : keyCleared ? null : undefined;
    const roleModelsPayload: Record<string, { model?: string | null; baseUrl?: string | null; apiKey?: string }> = {};
    for (const [role, cfg] of Object.entries(roleModels)) {
      roleModelsPayload[role] = {
        model: cfg.model ?? null,
        baseUrl: cfg.baseUrl ?? null,
        ...(cfg.apiKey?.trim() ? { apiKey: cfg.apiKey.trim() } : {}),
      };
    }
    const cleanStepBudget = Math.round(Number(stepBudget));
    const cleanRepeatLimit = Math.round(Number(repeatLimit));
    if (!Number.isFinite(cleanStepBudget) || cleanStepBudget < 4 || cleanStepBudget > 100) {
      setSaving(false);
      setSaveError("Step budget must be a whole number between 4 and 100.");
      return;
    }
    if (!Number.isFinite(cleanRepeatLimit) || cleanRepeatLimit < 2 || cleanRepeatLimit > 10) {
      setSaving(false);
      setSaveError("Repeat limit must be a whole number between 2 and 10.");
      return;
    }
    const settingsPayload = {
      llm: {
        provider,
        ...(nextKey !== undefined ? { apiKey: nextKey } : {}),
        baseUrl: baseUrl.trim() || null,
        model: model.trim() || null,
        roleModels: roleModelsPayload,
      },
      blockedApps,
      fastMode,
      stepBudget: cleanStepBudget,
      repeatLimit: cleanRepeatLimit,
    };
    const result = await postSettings(settingsPayload);
    setSaving(false);
    if (!result.ok) {
      setSaveError(`Could not save settings: ${result.error}`);
      return;
    }
    setKeyCleared(false);
    setSavedSuccess(true);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      setSavedSuccess(false);
      onSettingsSaved?.();
      onClose();
    }, 600);
  };

  const currentPreset = MODEL_PRESETS[provider];

  return (
    <div className="sv-modal-overlay" onClick={onClose}>
      <div
        className="sv-modal-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="SwarmView Settings and Safety"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sv-modal-header">
          <div className="sv-modal-title">
            <IconGear width={20} height={20} />
            <span>SwarmView Settings & Safety</span>
          </div>
          <button type="button" className="sv-modal-close" onClick={onClose} aria-label="Close settings">
            ✕
          </button>
        </div>

        {/* Content Tabs / Body */}
        <div className="sv-modal-body">
          {loadError && (
            <p className="sv-panel-error" role="alert">
              {loadError}
            </p>
          )}
          {/* LLM API Configuration */}
          <section className="sv-settings-section">
            <h3 className="sv-section-title">LLM Model & API Endpoint</h3>
            <p className="sv-section-desc">
              Configure Nebius Token Factory (default, cheapest model), OpenAI, OpenRouter, Groq, or local Ollama endpoints. Without API keys, SwarmView uses fast deterministic heuristics.
            </p>

            {/* Provider Select */}
            <div className="sv-field-group">
              <label className="sv-field-label">Provider Presets</label>
              <div className="sv-provider-grid">
                {Object.entries(MODEL_PRESETS).map(([key, val]) => (
                  <button
                    key={key}
                    type="button"
                    className={`sv-provider-btn ${provider === key ? "sv-provider-btn--active" : ""}`}
                    onClick={() => handleProviderChange(key)}
                  >
                    {val.name}
                  </button>
                ))}
              </div>
            </div>

            {/* API Key */}
            <div className="sv-field-group">
              <label className="sv-field-label">API Key</label>
              <div className="sv-input-with-action">
                <input
                  type={showApiKey ? "text" : "password"}
                  className="sv-input-text"
                  placeholder={
                    hasSavedKey && !keyCleared
                      ? `Saved key ${keyHint ?? ""} — leave blank to keep`
                      : "sk-..."
                  }
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="sv-input-toggle-btn"
                  onClick={() => setShowApiKey(!showApiKey)}
                >
                  {showApiKey ? "Hide" : "Show"}
                </button>
              </div>
              {!hasSavedKey && !apiKey.trim() && (
                <div className="sv-key-status">
                  <span>No key saved yet — paste a Nebius key, then press Test LLM Connection.</span>
                </div>
              )}
              {hasSavedKey && (
                <div className="sv-key-status">
                  <span>{keyCleared ? "Saved key will be removed on save." : "A key is saved on the server. It is never sent back to the browser."}</span>
                  <button
                    type="button"
                    className="sv-link-btn"
                    onClick={() => {
                      setKeyCleared(!keyCleared);
                      setApiKey("");
                    }}
                  >
                    {keyCleared ? "Keep saved key" : "Remove saved key"}
                  </button>
                </div>
              )}
            </div>

            {/* Base URL */}
            <div className="sv-field-group">
              <label className="sv-field-label">API Base URL</label>
              <input
                type="text"
                className="sv-input-text"
                placeholder={NEBIUS_URL}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>

            {/* Model Name & Presets */}
            <div className="sv-field-group">
              <label className="sv-field-label">Model Name</label>
              <input
                type="text"
                className="sv-input-text"
                placeholder={CHEAP_MODEL}
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              {detectedModels.length > 0 ? (
                <div className="sv-model-presets">
                  <span className="sv-presets-label">Detected models:</span>
                  <select
                    className="sv-input-text sv-model-select"
                    value={detectedModels.includes(model) ? model : ""}
                    onChange={(e) => {
                      if (e.target.value) setModel(e.target.value);
                    }}
                    aria-label="Pick a detected model"
                  >
                    <option value="">Pick a model…</option>
                    {detectedModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  {detectedModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`sv-model-chip ${model === m ? "sv-model-chip--active" : ""}`}
                      onClick={() => setModel(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              ) : currentPreset && currentPreset.models.length > 0 ? (
                <div className="sv-model-presets">
                  <span className="sv-presets-label">Popular models:</span>
                  {currentPreset.models.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`sv-model-chip ${model === m ? "sv-model-chip--active" : ""}`}
                      onClick={() => setModel(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            {/* Test & Detect Models */}
            <div className="sv-test-row">
              <button type="button" className="sv-btn-secondary" disabled={testing} onClick={handleDetectModels}>
                {testing ? "Detecting..." : "Fetch / Detect Models"}
              </button>
              <button
                type="button"
                className="sv-btn-secondary"
                disabled={testing}
                onClick={handleTestConnection}
              >
                {testing ? "Testing Endpoint..." : "Test LLM Connection"}
              </button>
              {testResult && (
                <div className={`sv-test-status ${testResult.ok ? "sv-test-status--ok" : "sv-test-status--err"}`}>
                  {testResult.ok ? testResult.message : testResult.error}
                </div>
              )}
            </div>
          </section>

          {/* Honest model note: only the Analyst calls an LLM. */}
          <section className="sv-settings-section">
            <h3 className="sv-section-title">Model Use</h3>
            <p className="sv-section-desc">
              Only the Analyst uses an LLM. Scanner, Risk and Executor are deterministic and do not call a model, so there is no per-agent model routing setting. A custom agent assigned to the Analyst job can still bring its own model and endpoint in the Agents window.
            </p>
          </section>

          {/* Blocked Apps List */}
          <section className="sv-settings-section">
            <h3 className="sv-section-title">
              <IconShield width={18} height={18} />
              <span>Blocked Apps (Safety Guardrail)</span>
            </h3>
            <p className="sv-section-desc">
              List of app package names or titles that agents are strictly forbidden to open or touch.
            </p>

            <div className="sv-blocked-list">
              {blockedApps.map((app) => (
                <span key={app} className="sv-blocked-tag">
                  <span>{app}</span>
                  <button type="button" onClick={() => handleRemoveBlockedApp(app)}>
                    ✕
                  </button>
                </span>
              ))}
            </div>

            <div className="sv-input-with-action" style={{ marginTop: "8px" }}>
              <input
                type="text"
                className="sv-input-text"
                placeholder="Add package or app name (e.g., com.bank.app, Wallet)..."
                value={newBlockedApp}
                onChange={(e) => setNewBlockedApp(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddBlockedApp();
                  }
                }}
              />
              <button type="button" className="sv-btn-secondary" onClick={handleAddBlockedApp}>
                Add App
              </button>
            </div>
          </section>

          {/* Execution & Loop Protection Options */}
          <section className="sv-settings-section">
            <h3 className="sv-section-title">Execution, Step Budget & Loop Guard</h3>
            <div className="sv-toggle-row">
              <div>
                <div className="sv-toggle-title">Fast Messaging & Direct Input</div>
                <div className="sv-toggle-desc">
                  Skip letter-by-letter keyboard exploration. Dispatches text directly into focused message fields.
                </div>
              </div>
              <input
                type="checkbox"
                checked={fastMode}
                onChange={(e) => setFastMode(e.target.checked)}
                className="sv-checkbox"
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 12 }}>
              <div className="sv-field-group" style={{ marginBottom: 0 }}>
                <label className="sv-field-label" htmlFor="sv-step-budget">Max Steps per Goal (4–100)</label>
                <input
                  id="sv-step-budget"
                  type="number"
                  min={4}
                  max={100}
                  step={1}
                  className="sv-input-text"
                  value={stepBudget}
                  onChange={(e) => setStepBudget(Number(e.target.value))}
                />
              </div>
              <div className="sv-field-group" style={{ marginBottom: 0 }}>
                <label className="sv-field-label" htmlFor="sv-repeat-limit">Repeat-Loop Limit (2–10)</label>
                <input
                  id="sv-repeat-limit"
                  type="number"
                  min={2}
                  max={10}
                  step={1}
                  className="sv-input-text"
                  value={repeatLimit}
                  onChange={(e) => setRepeatLimit(Number(e.target.value))}
                />
              </div>
            </div>
            <p className="sv-section-desc" style={{ marginTop: 6 }}>
              Resets automatically on every new goal or job. If the same action repeats on an unchanged screen, the swarm tries a fallback or stops cleanly.
            </p>
          </section>

          {/* One-Click System Diagnostics */}
          <section className="sv-settings-section">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <h3 className="sv-section-title" style={{ margin: 0 }}>System Diagnostics</h3>
              <button
                type="button"
                className="sv-btn-secondary"
                onClick={() => void handleRunDiagnostics()}
                disabled={diagRunning}
              >
                {diagRunning ? "Checking…" : "Run Diagnostics"}
              </button>
            </div>
            <p className="sv-section-desc" style={{ marginTop: 6 }}>
              Verify server health, capabilities, /jobs storage, LLM config, and phone bridge readiness in one click.
            </p>
            {diagItems ? (
              <ul style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "grid", gap: 6 }}>
                {diagItems.map((item) => {
                  const bg = item.level === "ok" ? "#EAF7EF" : item.level === "warn" ? "#FFF4D6" : "#FDECEC";
                  const accent = item.level === "ok" ? "#0B7A3E" : item.level === "warn" ? "#B45309" : "#B91C1C";
                  const badge = item.level === "ok" ? "OK" : item.level === "warn" ? "WARN" : "FAIL";
                  return (
                    <li
                      key={item.name}
                      style={{
                        padding: "7px 10px",
                        borderRadius: 8,
                        background: bg,
                        borderLeft: `4px solid ${accent}`,
                        fontSize: "0.9em",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <strong style={{ color: "#1E293B" }}>{item.name}</strong>
                        <span style={{ color: accent, fontWeight: 700, fontSize: "0.82em" }}>{badge}</span>
                      </div>
                      <div style={{ color: "#334155", marginTop: 2 }}>{item.detail}</div>
                      {item.fix ? <div style={{ color: accent, marginTop: 2, fontSize: "0.88em" }}>Fix: {item.fix}</div> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        </div>

        {/* Footer */}
        <div className="sv-modal-footer">
          {saveError && (
            <span className="sv-panel-error" role="alert">
              {saveError}
            </span>
          )}
          {savedSuccess && <span className="sv-save-toast">✓ Settings Saved</span>}
          <button type="button" className="sv-btn-cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="sv-btn-primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? "Saving…" : "Save Settings"}
          </button>
        </div>
      </div>
    </div>
  );
}
