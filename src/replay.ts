import type { JudgmentAdapter } from "./adapters/types.js";
import type { CompiledFlow } from "./check.js";
import { canonical, dictionary, get } from "./data.js";
import { addCost, drive, execute, recordedResult, skippedResult, type ExecutionTrace, type ModelStep, type RunOptions, type TraceStep } from "./runtime.js";

type Cases = { id: string; input: unknown }[];
type Side<T> = { before: T; after: T };

export interface FlowDiff {
  transitions: Record<string, number>;
  changed: { id: string; before: unknown; after: unknown; divergedAt: string }[];
  escalationRate: Side<number>;
  liveCalls: number;
  costUsd: Side<number | null>;
}

const modelSteps = (steps: TraceStep[]): ModelStep[] =>
  steps.filter((step): step is ModelStep => step.kind === "judge" || step.kind === "escalate");

function divergence(a: TraceStep[], b: TraceStep[]): string {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i], right = b[i];
    const next = (step?: TraceStep) => step && "next" in step ? step.next : undefined;
    if (left?.nodeId !== right?.nodeId || next(left) !== next(right)) return right?.nodeId ?? left.nodeId;
  }
  // A return expression can change without changing any edge.
  return b.at(-1)!.nodeId;
}

export async function diffFlows(options: {
  before: CompiledFlow;
  after: CompiledFlow;
  cases: Cases;
  baseline: Record<string, ExecutionTrace>;
  adapter: JudgmentAdapter;
  escalation?: RunOptions["escalation"];
  model?: string;
  escalationModel?: string;
  sessionId?: string;
  key?: (output: unknown) => string;
}): Promise<FlowDiff> {
  const key = options.key ?? canonical;
  const result: FlowDiff = {
    transitions: dictionary<number>(), changed: [], escalationRate: { before: 0, after: 0 },
    liveCalls: 0, costUsd: { before: 0, after: 0 },
  };
  const rate = (trace: ExecutionTrace) => Number(trace.escalateCalls > 0) / options.cases.length;

  for (const { id, input } of options.cases) {
    const before = get(options.baseline, id) as ExecutionTrace | undefined;
    const terminal = before?.steps.at(-1);
    if (!before || terminal?.kind !== "return") throw new Error(`Missing complete baseline trace for case "${id}"`);
    if ((terminal as { redacted?: boolean }).redacted) {
      throw new Error(`Baseline trace for case "${id}" has a redacted v0.1 output; re-record the baseline before diffing`);
    }
    const entries = new Map<string, ModelStep[]>();
    for (const step of modelSteps(before.steps)) {
      if (!step.attempted) continue;
      const key = `${step.kind}:${step.nodeHash}:${step.stateHash}`;
      const candidates = entries.get(key);
      if (candidates) candidates.push(step);
      else entries.set(key, [step]);
    }
    const beforeOutput = terminal.output;
    const { output: afterOutput, trace: after } = await drive(options.after, input, options,
      ({ nodeHash, stateHash }, kind, nodeId) => {
        const candidates = entries.get(`${kind}:${nodeHash}:${stateHash}`);
        // If two original nodes sent the same request but received different
        // responses, keep their original observations when the IDs still match.
        return candidates?.find(step => step.nodeId === nodeId) ?? candidates?.[0];
      });
    const transition = `${key(beforeOutput)}→${key(afterOutput)}`;
    result.transitions[transition] = (result.transitions[transition] ?? 0) + 1;
    if (canonical(beforeOutput) !== canonical(afterOutput)) {
      result.changed.push({ id, before: beforeOutput, after: afterOutput, divergedAt: divergence(before.steps, after.steps) });
    }
    result.escalationRate.before += rate(before);
    result.escalationRate.after += rate(after);
    result.costUsd.before = addCost(result.costUsd.before, before.totalCostUsd);
    result.costUsd.after = addCost(result.costUsd.after, after.totalCostUsd);
    result.liveCalls += modelSteps(after.steps).filter(step => step.attempted && !step.replayed).length;
  }
  return result;
}

type Parameter = "minConfidence" | "minMargin";
export interface TunePoint {
  threshold: number;
  decided: number;
  correct: number;
  escalated: number;
  unknown: number;
  accuracyOnDecided: number | null;
  escalationRate: number;
}

export interface TuneReport {
  sweeps: {
    nodeId: string;
    question: string;
    parameter: Parameter;
    points: TunePoint[];
    pareto: TunePoint[];
  }[];
}

function replayCase(flow: CompiledFlow, input: unknown, trace: ExecutionTrace | undefined):
  ({ known: true; output: unknown } | { known: false }) & { escalated: boolean } {
  // Tuning changes thresholds only. For a trace from this flow and the same
  // case input, scope and state projection at each node can't change.
  const entries = new Map(modelSteps(trace?.steps ?? []).map(step => [step.nodeId, step]));
  const iterator = execute(flow, input, {});
  let step = iterator.next();
  let escalated = false;
  while (!step.done) {
    const call = step.value;
    if (call.skipped) {
      step = iterator.next(skippedResult(call, { nodeHash: "", stateHash: "" }));
      continue;
    }
    if (call.kind === "probe") return { known: false, escalated };
    escalated ||= call.kind === "escalate";
    const recorded = entries.get(call.node.name);
    if (!recorded?.attempted || recorded.kind !== call.kind) {
      return { known: false, escalated };
    }
    step = iterator.next(recordedResult(recorded));
  }
  if (step.value.status !== "done") return { known: false, escalated };
  return { known: true, escalated, output: step.value.output };
}

const confidenceGrid = Array.from({ length: 10 }, (_, i) => (50 + i * 5) / 100);
const marginGrid = Array.from({ length: 9 }, (_, i) => i * 5 / 100);

export function tuneThresholds(options: {
  flow: CompiledFlow;
  cases: { id: string; input: unknown; expected: unknown }[];
  traces: Record<string, ExecutionTrace>;
  correct?: (output: unknown, expected: unknown) => boolean;
  confidenceGrid?: number[];
  marginGrid?: number[];
}): TuneReport {
  const correct = options.correct ?? ((output, expected) => canonical(output) === canonical(expected));
  const grids = { minConfidence: options.confidenceGrid ?? confidenceGrid, minMargin: options.marginGrid ?? marginGrid };
  for (const grid of Object.values(grids)) {
    if (grid.some(point => !(point >= 0 && point <= 1))) throw new RangeError("Threshold grids must be in [0, 1]");
  }
  const { flow, cases } = options;
  const sweeps: TuneReport["sweeps"] = [];
  for (const node of Object.values(flow.nodes)) {
    if (node.kind !== "judge") continue;
    for (const question of node.questions) {
      for (const parameter of ["minConfidence", "minMargin"] as const) {
        if (question[parameter] === undefined) continue;
        const points = grids[parameter].map(threshold => {
          const variant = { ...flow, nodes: { ...flow.nodes, [node.name]: { ...node,
            questions: node.questions.map(q => q === question ? { ...q, [parameter]: threshold } : q) } } };
          const point: TunePoint = { threshold, decided: 0, correct: 0, escalated: 0,
            unknown: 0, accuracyOnDecided: null, escalationRate: 0 };
          for (const { id, input, expected } of cases) {
            const result = replayCase(variant, input, get(options.traces, id) as ExecutionTrace | undefined);
            point.escalated += Number(result.escalated);
            if (!result.known) { point.unknown++; continue; }
            point.decided++;
            point.correct += Number(correct(result.output, expected));
          }
          point.accuracyOnDecided = point.decided ? point.correct / point.decided : null;
          point.escalationRate = cases.length ? point.escalated / cases.length : 0;
          return point;
        });
        const pareto = points.filter(a => a.accuracyOnDecided !== null && !points.some(b =>
          b.accuracyOnDecided !== null && b.accuracyOnDecided >= a.accuracyOnDecided!
          && b.escalationRate <= a.escalationRate
          && (b.accuracyOnDecided > a.accuracyOnDecided! || b.escalationRate < a.escalationRate)));
        sweeps.push({ nodeId: node.name, question: question.name, parameter, points, pareto });
      }
    }
  }
  return { sweeps };
}
