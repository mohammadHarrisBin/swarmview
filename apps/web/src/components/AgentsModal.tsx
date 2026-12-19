import { useEffect, useState } from "react";
import type { CustomAgent } from "@swarmview/protocol";
import { deleteAgentApi, fetchAgents, saveAgentApi } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { IconCheck, IconGear, IconShield, IconZap } from "./Icons";

const AGENT_COLORS = ["#0EA5E9", "#F59E0B", "#F43F5E", "#10B981", "#8B5CF6", "#EC4899"];

export interface AgentsModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Active server model name, shown on the built-in Analyst card. */
  analystModel?: string | null;
}

const CORE_AGENTS: CustomAgent[] = [
  {
    id: "scanner-1",
    name: "Scanner",
    role: "scanner",
    description: "Reads accessibility node hierarchy & Set-of-Mark visual targets.",
    color: "#0EA5E9",
    model: "Local / Heuristic",
  },
  {
    id: "analyst-1",
    name: "Analyst",
    role: "analyst",
    description: "Evaluates screen context and proposes single next UI action.",
    color: "#F59E0B",
    model: "LLM Configured",
  },
  {
    id: "risk-1",
    name: "Risk Gate",
    role: "risk",
    description: "Deterministic policy evaluation (kill switch, forbidden targets, limits).",
    color: "#F43F5E",
    model: "Deterministic",
  },
  {
    id: "executor-1",
    name: "Executor",
    role: "executor",
    description: "Holds single action lock and dispatches validated tap/input gestures.",
    color: "#10B981",
    model: "Native Bridge",
  },
];

export function AgentsModal({ isOpen, onClose, analystModel }: AgentsModalProps) {
  const cardRef = useModalA11y<HTMLDivElement>(isOpen, onClose);
  const [agents, setAgents] = useState<CustomAgent[]>(() => {
    try {
      const saved = localStorage.getItem("swarmview_custom_agents");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return [...CORE_AGENTS, ...parsed];
      }
    } catch {
      // fallback
    }
    return CORE_AGENTS;
  });

  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState<string>("");
  const [role, setRole] = useState<string>("analyst");
  const [description, setDescription] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [baseUrl, setBaseUrl] = useState<string>("");
  const [color, setColor] = useState<string>(AGENT_COLORS[4]!);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  const persistCustom = (list: CustomAgent[]) => {
    try {
      const customOnly = list.filter((a) => !CORE_AGENTS.some((c) => c.id === a.id));
      localStorage.setItem("swarmview_custom_agents", JSON.stringify(customOnly));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    void (async () => {
      const remote = await fetchAgents();
      if (remote === null) {
        setError("Could not reach the server. Showing agents saved on this device.");
        return;
      }
      const custom = remote.filter((a) => !CORE_AGENTS.some((c) => c.id === a.id));
      setAgents([...CORE_AGENTS, ...custom]);
      persistCustom(custom);
    })();
  }, [isOpen]);

  if (!isOpen) return null;

  const handleCreateAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError("Agent name is required.");
      return;
    }
    const created: CustomAgent = {
      id: editingId ?? `agent-${Date.now()}`,
      name: name.trim(),
      role: role.trim() || "analyst",
      description: description.trim() || "Custom swarm agent worker.",
      color,
      model: model.trim() || null,
      baseUrl: baseUrl.trim() || null,
    };
    setSaving(true);
    const remote = await saveAgentApi(created);
    setSaving(false);
    if (!remote) {
      setError("Could not save the agent on the server. Check that the server is running and try again.");
      return;
    }
    const custom = remote.filter((a) => !CORE_AGENTS.some((c) => c.id === a.id));
    setAgents([...CORE_AGENTS, ...custom]);
    persistCustom(custom);
    setName("");
    setDescription("");
    setModel("");
    setBaseUrl("");
    setEditingId(null);
    setIsCreating(false);
  };

  const startCreateAgent = () => {
    setError(null);
    setEditingId(null);
    setName("");
    setRole("analyst");
    setDescription("");
    setModel("");
    setBaseUrl("");
    setColor(AGENT_COLORS[4]!);
    setIsCreating(true);
  };

  const startEditAgent = (agent: CustomAgent) => {
    setError(null);
    setEditingId(agent.id);
    setName(agent.name);
    setRole(agent.role);
    setDescription(agent.description);
    setModel(agent.model ?? "");
    setBaseUrl(agent.baseUrl ?? "");
    setColor(AGENT_COLORS.includes(agent.color) ? agent.color : AGENT_COLORS[4]!);
    setIsCreating(true);
  };

  const cancelForm = () => {
    setEditingId(null);
    setName("");
    setDescription("");
    setModel("");
    setBaseUrl("");
    setIsCreating(false);
  };

  const handleDeleteAgent = async (id: string) => {
    if (CORE_AGENTS.some((c) => c.id === id)) return;
    setError(null);
    const remote = await deleteAgentApi(id);
    if (!remote) {
      setError("Could not delete the agent on the server. Check that the server is running and try again.");
      return;
    }
    const custom = remote.filter((a) => !CORE_AGENTS.some((c) => c.id === a.id));
    setAgents([...CORE_AGENTS, ...custom]);
    persistCustom(custom);
  };

  return (
    <div className="sv-modal-overlay" onClick={onClose}>
      <div
        className="sv-modal-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="Agent Swarm and Model Management"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sv-modal-header">
          <div className="sv-modal-title">
            <IconShield width={20} height={20} />
            <span>Agent Swarm & Model Management</span>
          </div>
          <button type="button" className="sv-modal-close" onClick={onClose} aria-label="Close agents">
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="sv-modal-body">
          <div className="sv-routines-top">
            <p className="sv-section-desc">
              Manage agent roles and create specialized sub-agents. Only the Analyst uses an LLM; Scanner, Risk and Executor are deterministic. A custom Analyst agent can set its own model and endpoint below.
              {!analystModel && (
                <span className="sv-firstrun-inline"> No API key saved — the Analyst uses the built-in heuristic until you add one in Settings.</span>
              )}
            </p>
            {!isCreating && (
              <button type="button" className="sv-btn-primary" onClick={startCreateAgent}>
                + Create Custom Agent
              </button>
            )}
          </div>

          {error && (
            <p className="sv-panel-error" role="alert">
              {error}
            </p>
          )}

          {/* Create Agent Form */}
          {isCreating && (
            <form className="sv-routine-form" onSubmit={handleCreateAgent}>
              <h4 className="sv-form-title">{editingId ? "Edit Custom Agent" : "Create Custom Agent Worker"}</h4>
              <div className="sv-field-group">
                <label className="sv-field-label">Agent Name</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. Vision Inspector or Fast Typist"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Assigned Role</label>
                <select className="sv-input-text" value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="analyst">Analyst (Reasoning & UI Decisions)</option>
                  <option value="scanner">Scanner (Visual & Node Target Extraction)</option>
                  <option value="risk">Risk (Policy Enforcement)</option>
                  <option value="executor">Executor (Gesture Dispatch)</option>
                </select>
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Job Description / Instructions</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. Specialized for messaging & text entry..."
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Model Override for Analyst role (Optional)</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. claude-3-5-sonnet or deepseek-r1"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Endpoint Base URL Override for Analyst role (Optional)</label>
                <input
                  type="text"
                  className="sv-input-text"
                  placeholder="e.g. https://api.openai.com/v1"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
              <div className="sv-field-group">
                <label className="sv-field-label">Badge Color</label>
                <div className="sv-color-row">
                  {AGENT_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`sv-color-swatch${color === c ? " is-active" : ""}`}
                      style={{ backgroundColor: c }}
                      aria-label={`Use color ${c}`}
                      aria-pressed={color === c}
                      onClick={() => setColor(c)}
                    />
                  ))}
                </div>
              </div>
              <div className="sv-form-actions">
                <button type="button" className="sv-btn-cancel" onClick={cancelForm}>
                  Cancel
                </button>
                <button type="submit" className="sv-btn-primary" disabled={saving}>
                  {saving ? "Saving…" : editingId ? "Save Changes" : "Save Agent"}
                </button>
              </div>
            </form>
          )}

          {/* Agent Cards Grid */}
          <div className="sv-agents-grid">
            {agents.map((ag) => {
              const isCore = CORE_AGENTS.some((c) => c.id === ag.id);
              return (
                <div key={ag.id} className="sv-agent-card">
                  <div className="sv-agent-head">
                    <div className="sv-agent-badge" style={{ backgroundColor: `${ag.color}20`, color: ag.color, borderColor: ag.color }}>
                      {ag.role.toUpperCase()}
                    </div>
                    <div className="sv-agent-title">{ag.name}</div>
                  </div>
                  <div className="sv-agent-desc">{ag.description}</div>
                  <div className="sv-agent-meta">
                    <span>Model: {ag.id === "analyst-1" && analystModel ? `LLM: ${analystModel}` : ag.model || "Default Server Model"}</span>
                  </div>
                  {!isCore && (
                    <div className="sv-agent-actions">
                      <button type="button" className="sv-agent-edit-btn" onClick={() => startEditAgent(ag)}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="sv-agent-del-btn"
                        onClick={() => void handleDeleteAgent(ag.id)}
                      >
                        Delete Custom Agent
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className="sv-modal-footer">
          <button type="button" className="sv-btn-cancel" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
