import { get } from "../data.js";
import { normalize } from "../normalize.js";
import {
  AdapterError, type EscalateRequest, type JudgmentAdapter, type JudgmentRequest,
  type JudgmentResponse, type JudgmentUsage, type ProbeAdapter, type ProbeErrorCode,
  type ProbeOutcome, type ProbeRequest, type ProbeResponse,
} from "./types.js";

export type MockAnswer =
  | { type: "bool"; p: number }
  | { type: "choice" | "score"; probabilities: Record<string, number> }
  | { type: "refusal" };

export type MockProbeEntry =
  | ProbeOutcome
  | { value: unknown; receiptId?: string; usage?: JudgmentUsage; provider?: string }
  | { error: ProbeErrorCode; retryable?: boolean; message?: string; receiptId?: string; usage?: JudgmentUsage }
  | ((req: ProbeRequest) => ProbeResponse | Promise<ProbeResponse>);

export type MockScript = {
  judge?: Record<string, Record<string, MockAnswer> | ((req: JudgmentRequest) => JudgmentResponse | Promise<JudgmentResponse>) | AdapterError>;
  /** Wire-shape JSON keyed by escalation node ID (non-record answers wrap as `{ value: ... }`). */
  escalate?: Record<string, unknown>;
  /** Probe responses keyed by probe node ID (supports single entry or array queue per node). */
  probe?: Record<string, MockProbeEntry | MockProbeEntry[]>;
  usage?: JudgmentUsage;
};

// A simulation has no provider route. Don't mistake its display name for a priced model.
const simulations = new WeakSet<object>();
export const isSimulation = (adapter: object) => simulations.has(adapter);

function resolveMockProbe(entry: MockProbeEntry, req: ProbeRequest, defaultUsage?: JudgmentUsage): Promise<ProbeResponse> | ProbeResponse {
  if (typeof entry === "function") return entry(req);
  if ("status" in entry) {
    return {
      provider: "mock",
      id: entry.receiptId ?? ("mock-probe-" + req.nodeId),
      usage: defaultUsage,
      outcome: entry,
    };
  }
  if ("error" in entry) {
    return {
      provider: "mock",
      id: entry.receiptId ?? ("mock-probe-" + req.nodeId),
      usage: entry.usage ?? defaultUsage,
      outcome: {
        status: "error",
        code: entry.error,
        retryable: entry.retryable,
        message: entry.message,
        receiptId: entry.receiptId,
      },
    };
  }
  return {
    provider: entry.provider ?? "mock",
    id: entry.receiptId ?? ("mock-probe-" + req.nodeId),
    usage: entry.usage ?? defaultUsage,
    outcome: { status: "ok", value: entry.value, receiptId: entry.receiptId },
  };
}

/** Offline probe simulation keyed by probe node ID (with optional per-node queues for multi-resume runs). */
export function mockProbeAdapter(
  script: Record<string, MockProbeEntry | MockProbeEntry[]>,
  defaultUsage?: JudgmentUsage,
): ProbeAdapter & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  const cursors = new Map<string, number>();
  const adapter: ProbeAdapter & { calls: ProbeRequest[] } = {
    calls,
    provider: "mock",
    async probe(req) {
      calls.push(req);
      if (req.signal?.aborted) throw new AdapterError("aborted");
      const entry = get(script, req.nodeId) as MockProbeEntry | MockProbeEntry[] | undefined;
      if (entry === undefined) {
        return {
          provider: "mock",
          id: "mock-probe-" + req.nodeId,
          outcome: { status: "error", code: "network", retryable: true, message: `No mock probe for ${req.nodeId}` },
        };
      }
      if (Array.isArray(entry)) {
        const index = cursors.get(req.nodeId) ?? 0;
        const item = entry[Math.min(index, entry.length - 1)];
        cursors.set(req.nodeId, index + 1);
        if (item === undefined) {
          return {
            provider: "mock",
            id: "mock-probe-" + req.nodeId,
            outcome: { status: "error", code: "network", retryable: true, message: `Empty mock probe list for ${req.nodeId}` },
          };
        }
        return resolveMockProbe(item, req, defaultUsage);
      }
      return resolveMockProbe(entry, req, defaultUsage);
    },
  };
  simulations.add(adapter);
  return adapter;
}

/** Offline simulation or fixture replay, keyed by compiled node ID. */
export function mockAdapter(script: MockScript): JudgmentAdapter & { calls: (JudgmentRequest | EscalateRequest)[]; probe?: ProbeAdapter & { calls: ProbeRequest[] } } {
  const calls: (JudgmentRequest | EscalateRequest)[] = [];
  const provider = "mock";
  const defaultModel = "mock";
  const usage = script.usage ?? { inputTokens: 500, outputTokens: 0, cost: 0.000021 };
  const probe = script.probe ? mockProbeAdapter(script.probe) : undefined;
  const adapter: JudgmentAdapter & { calls: typeof calls; probe?: ProbeAdapter & { calls: ProbeRequest[] } } = {
    calls, provider, defaultModel, defaultEscalationModel: defaultModel,
    ...(probe ? { probe } : {}),
    async judge(req) {
      calls.push(req);
      if (req.signal?.aborted) throw new AdapterError("aborted");
      const entry = get(script.judge, req.nodeId);
      if (entry instanceof AdapterError) throw entry;
      if (typeof entry === "function") return entry(req);
      if (entry === undefined) throw new AdapterError("network", `No mock for ${req.nodeId}`);
      const answers = Object.fromEntries(Object.entries(req.questions)
        .map(([name, q]) => [name, normalize(get(entry, name), q)]));
      return { id: "mock-" + req.nodeId, model: req.model ?? defaultModel, provider, answers, usage };
    },
    async escalate(req) {
      calls.push(req);
      if (req.signal?.aborted) throw new AdapterError("aborted");
      const entry = get(script.escalate, req.nodeId);
      if (entry instanceof AdapterError) throw entry;
      if (entry === undefined) throw new AdapterError("network", `No mock for ${req.nodeId}`);
      const value: unknown = typeof entry === "function" ? await entry(req) : entry;
      return { content: JSON.stringify(value) ?? "", model: req.model ?? defaultModel, provider, usage };
    },
  };
  simulations.add(adapter);
  return adapter;
}
