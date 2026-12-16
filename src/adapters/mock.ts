import { get } from "../data.js";
import { normalize } from "../normalize.js";
import { AdapterError, type JudgmentAdapter, type JudgmentRequest, type JudgmentResponse, type JudgmentUsage, type EscalateRequest } from "./types.js";

export type MockAnswer =
  | { type: "bool"; p: number }
  | { type: "choice" | "score"; probabilities: Record<string, number> }
  | { type: "refusal" };

export type MockScript = {
  judge?: Record<string, Record<string, MockAnswer> | ((req: JudgmentRequest) => JudgmentResponse | Promise<JudgmentResponse>) | AdapterError>;
  /** Wire-shape JSON keyed by escalation node ID (non-record answers wrap as `{ value: ... }`). */
  escalate?: Record<string, unknown>;
  usage?: JudgmentUsage;
};

// A simulation has no provider route. Don't mistake its display name for a priced model.
const simulations = new WeakSet<object>();
export const isSimulation = (adapter: object) => simulations.has(adapter);

/** Offline simulation or fixture replay, keyed by compiled node ID. */
export function mockAdapter(script: MockScript): JudgmentAdapter & { calls: (JudgmentRequest | EscalateRequest)[] } {
  const calls: (JudgmentRequest | EscalateRequest)[] = [];
  const provider = "mock";
  const defaultModel = "mock";
  const usage = script.usage ?? { inputTokens: 500, outputTokens: 0, cost: 0.000021 };
  const adapter: JudgmentAdapter & { calls: typeof calls } = {
    calls, provider, defaultModel, defaultEscalationModel: defaultModel,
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
