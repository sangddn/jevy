import {
  AdapterError, PROBE_ERROR_CODES, type EscalateRequest, type EscalationAdapter,
  type JudgmentAdapter, type JudgmentQuestion, type JudgmentRequest, type JudgmentUsage,
  type ProbeAdapter, type ProbeErrorCode, type ProbeRequest,
} from "./adapters/types.js";
import type { Arm, Target } from "./ast.js";
import { compileFlow, type CompiledFlow, type CompiledNode, type CompiledQuestion, type CompilePolicy } from "./check.js";
import { bytes, dictionary, get, isRecord, sha256, sha256Sync, tokenEstimate, withoutSpans } from "./data.js";
import type { Diagnostic } from "./diagnostics.js";
import { ArithmeticOverflowError, evaluate, UncertainRead, type EvalScope } from "./expr.js";
import { passesThresholds, type NormalizedAnswer, type Observation, type QuestionObservation } from "./normalize.js";
import { JEVY_META } from "./meta.js";
import { describeExpr } from "./trace.js";
import { describeMedia, findMedia, replaceMedia, resolveState, stateTokens, type MediaRef } from "./media.js";
import { isSimulation } from "./adapters/mock.js";
import { decodeEscalation, validate, type Issue } from "./types.js";

export const DEFAULT_MAX_CHECKPOINT_BYTES = 65536;

export interface ResumeTrigger {
  readonly afterMs?: number;
  readonly deadlineAt?: string;
  readonly events?: ReadonlyArray<{ readonly name: string; readonly schema?: object }>;
  readonly cancellable: true;
}

export interface CheckpointUsage {
  readonly judgeCalls: number;
  readonly escalateCalls: number;
  readonly probeCalls: number;
  readonly totalCostUsd: number | null;
}

export interface Checkpoint {
  readonly checkpointVersion: 1;
  readonly flowName: string;
  readonly flowVersion: string;
  readonly flowHash: string;
  readonly runId?: string;
  readonly currentNode: string;
  readonly input: Record<string, unknown>;
  readonly store: Record<string, unknown>;
  readonly resumes: number;
  readonly usage: CheckpointUsage;
  readonly resumeTrigger: ResumeTrigger;
  readonly suspendedAt: string;
  readonly waitToken: string;
}

export type ResumeInput =
  | { kind: "timer"; firedAt?: string }
  | { kind: "deadline"; firedAt?: string }
  | { kind: "cancel"; reason?: string }
  | { kind: "event"; name: string; payload?: unknown; eventId?: string };

export type FlowOutcome<T> =
  | { status: "done"; output: T; trace: ExecutionTrace }
  | { status: "suspended"; checkpoint: Checkpoint; trace: ExecutionTrace };

export interface RunOptions {
  adapter: JudgmentAdapter;
  escalation?: EscalationAdapter;
  probe?: ProbeAdapter;
  /** Fallback for nodes without a DSL model, ahead of the adapter's default. */
  model?: string;
  escalationModel?: string;
  signal?: AbortSignal;
  sessionId?: string;
  /** Optional host-supplied run identifier included in waitToken and probe idempotencyKey. */
  runId?: string;
  /** Optional ISO-8601 timestamp for deterministic trace/checkpoint timestamps. */
  now?: string;
  /** Maximum serialized checkpoint size in UTF-8 bytes (default 65536). */
  maxCheckpointBytes?: number;
  /** Record projected state values. The default trace only shows projection expressions. */
  includeState?: boolean;
}
export interface JevyResult<T> { output: T; trace: ExecutionTrace }

export class FlowCompileError extends Error {
  constructor(public diagnostics: Diagnostic[]) {
    super(JEVY_META.name + " compilation failed: " + diagnostics.filter(d => d.severity === "error").map(d => d.code).join(", "));
    this.name = "FlowCompileError";
  }
}

export class FlowInputError extends Error {
  constructor(public issues: Issue[]) {
    super("Invalid " + JEVY_META.name + " input: " + issues.map(issue => `${issue.path} ${issue.message}`).join("; "));
    this.name = "FlowInputError";
  }
}

const DIRECT_EXECUTION_CODES = new Set([
  "aborted", "model_mismatch", "suspended", "invalid_wait", "checkpoint_too_large",
  "resume_limit", "arithmetic_overflow",
]);

export class FlowExecutionError extends Error {
  constructor(readonly code: string, readonly nodeId: string) {
    super(`${JEVY_META.name} stopped at "${nodeId}" (${code})${DIRECT_EXECUTION_CODES.has(code) ? "" : " with no failure branch"}`);
    this.name = "FlowExecutionError";
  }
}

export interface ExecutionTrace {
  flowName: string;
  flowVersion: string;
  flowHash: string;
  startedAt: string;
  totalLatencyMs: number;
  totalCostUsd: number | null;
  judgeCalls: number;
  escalateCalls: number;
  probeCalls?: number;
  steps: TraceStep[];
}

export type EvaluatedRule = { text: string; taken: boolean };
export type StateProjection = { name: string; expression: string; value?: unknown };

type CallTrace = {
  nodeId: string;
  model: string | null;
  provider: string | null;
  responseId: string | null;
  usage?: JudgmentUsage;
  rules: EvaluatedRule[];
  projection: StateProjection[];
  responseModel: string | null;
  stateHash: string;
  nodeHash: string;
  next: string;
  matchedBranch: string;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  replayed: boolean;
  attempted: boolean;
};
type TracedAnswer = NormalizedAnswer & {
  /** Present when a threshold default replaced an observed label. */
  observedLabel?: NormalizedAnswer["label"];
};
export type TraceStep =
  | { kind: "guard"; nodeId: string; matchedArm: number | "else"; rules: EvaluatedRule[]; next: string; latencyMs: number }
  | (CallTrace & { kind: "judge"; answers: Record<string, TracedAnswer>; uncertainTriggered: boolean;
      failure?: { code: string; questions: string[]; details: Record<string, string>; request?: true } })
  | (CallTrace & { kind: "escalate"; succeeded: boolean; errorCode?: string; value?: unknown })
  | { kind: "probe"; nodeId: string; source: string; provider: string | null; receiptId: string | null;
      idempotencyKey: string; usage?: JudgmentUsage; projection: StateProjection[]; rules: EvaluatedRule[];
      succeeded: boolean; errorCode?: string; retryable?: boolean; next: string; matchedBranch: string;
      latencyMs: number; costUsd: number | null; replayed: boolean; attempted: boolean }
  | { kind: "wait"; nodeId: string; suspended: boolean; trigger?: ResumeTrigger; waitToken?: string;
      matchedBranch?: string; rules: EvaluatedRule[]; next: string; latencyMs: number }
  | { kind: "return"; nodeId: string; output: unknown };

type JudgeNode = Extract<CompiledNode, { kind: "judge" }>;
type EscalateNode = Extract<CompiledNode, { kind: "escalate" }>;
type ProbeNode = Extract<CompiledNode, { kind: "probe" }>;
export type Call = (
  | { kind: "judge"; node: JudgeNode; request: JudgmentRequest }
  | { kind: "escalate"; node: EscalateNode; request: EscalateRequest }
  | { kind: "probe"; node: ProbeNode; request: ProbeRequest }
) & { provider?: string; skipped?: "state_too_large" | "aborted" };

type ObservationResult =
  | { kind: "judge"; observations: Record<string, QuestionObservation>; errorCode?: string }
  | { kind: "escalate"; result: { value: unknown } | { errorCode: string } }
  | { kind: "probe"; receiptId: string | null;
      result: { value: unknown } | { errorCode: ProbeErrorCode; retryable: boolean } };
type CallResult = ObservationResult & Omit<CallTrace, "model" | "nodeId" | "next" | "matchedBranch" | "rules" | "projection">;
type InternalRun = Omit<ExecutionTrace, "flowHash" | "flowName" | "flowVersion" | "startedAt" | "totalLatencyMs">;
type ExecuteResult =
  | { status: "done"; output: unknown; receipt: InternalRun }
  | { status: "suspended"; checkpoint: Omit<Checkpoint, "flowHash">; receipt: InternalRun };

type Selection = { branch: string; target: Target; scope: EvalScope; rules?: EvaluatedRule[]; output?: unknown };

function armSelection(arms: Arm[], scope: EvalScope): Selection & { index: number | "else" } {
  const rules: EvaluatedRule[] = [];
  for (const [index, arm] of arms.entries()) {
    const taken = !arm.test || evaluate(arm.test, scope) === true;
    rules.push({ text: arm.test ? "when " + describeExpr(arm.test) : "else", taken });
    if (taken) return { index: arm.test ? index : "else", branch: arm.test ? `when ${index + 1}` : "else",
      target: arm.target, scope, rules };
  }
  throw new Error("No branch matched");
}

// Only needed when an ordered judge has unresolved observations. The handler
// itself uses the node entry scope, never a partially evaluated question scope.
function orderedSelection(arms: Arm[], after: number, handler: Target, scope: EvalScope,
  answers: Record<string, TracedAnswer>, unresolved: Set<string>): Selection {
  const context = { ...scope, questions: answers, unresolved };
  const rules: EvaluatedRule[] = [];
  const blocked = (question: string): Selection => ({
    branch: "on uncertain", target: handler, scope,
    rules: [...rules, { text: "on uncertain (" + question + ")", taken: true }],
  });
  try {
    for (const [i, arm] of arms.entries()) {
      if (i === after) return blocked(unresolved.values().next().value!);
      const text = "when " + describeExpr(arm.test!);
      if (!evaluate(arm.test!, context)) {
        rules.push({ text, taken: false });
        continue;
      }
      const target = arm.target;
      const output = target.kind === "return" ? evaluate(target.expr, context) : undefined;
      rules.push({ text, taken: true });
      return { branch: `when ${i + 1}`, target, scope: context, rules, output };
    }
  } catch (error) {
    if (error instanceof UncertainRead) return blocked(error.question);
    throw error;
  }
  throw new Error("Missing ordered uncertainty handler");
}

const selectedRules = (selection: Selection): EvaluatedRule[] => selection.rules ?? [{ text: selection.branch, taken: true }];

export function returnId(nodeId: string, branch: string): string {
  return `${nodeId}:return:${branch}`;
}

function nextId(nodeId: string, selection: Selection): string {
  return selection.target.kind === "goto" ? selection.target.name : returnId(nodeId, selection.branch);
}

function applyAnswer(question: CompiledQuestion, observation: QuestionObservation): TracedAnswer | undefined {
  if ("failure" in observation) return question.default === undefined ? undefined : {
    label: question.default, defaulted: true, confident: false,
    ...(question.spec.type === "score" ? { level: question.default as number } : {}),
  };

  const { answer } = observation;
  const confident = passesThresholds(answer, question.minConfidence, question.minMargin);
  if (confident || question.default === undefined) return { ...answer, confident, defaulted: false };
  return { ...answer,
    label: question.default,
    ...(question.spec.type === "score" ? { level: question.default as number } : {}),
    observedLabel: answer.label,
    confident: false,
    defaulted: true,
  };
}

export function addCost(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

const nowMs = (): number =>
  typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();

/** The interpreter knows nothing about async I/O or memo storage. Both live and
 * offline execution supply the same observations at this boundary. */
type ExecutionOptions = Omit<RunOptions, "adapter" | "escalation" | "probe"> & {
  judgmentProvider?: string;
  escalationProvider?: string;
  probeProvider?: string;
  resume?: { checkpoint: Checkpoint; input: ResumeInput };
};

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

export function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] !== "Z") {
    const offH = Number(match[8].slice(1, 3)), offM = Number(match[8].slice(4, 6));
    if (offH > 23 || offM > 59) return false;
  }
  // Check actual calendar day (e.g. reject Feb 30 or Apr 31).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return false;
  return Number.isFinite(Date.parse(value));
}

export function computeWaitToken(runId: string | undefined, flowName: string, currentNode: string, resumes: number): string {
  return sha256Sync([runId ?? "", flowName, currentNode, resumes]);
}

export function computeProbeIdempotencyKey(
  runId: string | undefined, flowName: string, nodeId: string, resumes: number, params: Record<string, unknown>,
): string {
  return sha256Sync([runId ?? "", flowName, nodeId, resumes, params]);
}

function defaultRetryable(code: ProbeErrorCode): boolean {
  return code === "source_error" || code === "timeout" || code === "rate_limited" || code === "network";
}

function toProbeErrorCode(code: string): ProbeErrorCode {
  return (PROBE_ERROR_CODES as readonly string[]).includes(code) ? code as ProbeErrorCode : "source_error";
}

function initStore(flow: CompiledFlow, rawStore?: unknown): Record<string, unknown> {
  if (!flow.store) return {};
  const parsed = validate(flow.store, rawStore ?? {}, "input", "$.store");
  if (!parsed.ok) throw new FlowInputError(parsed.issues);
  return parsed.value as Record<string, unknown>;
}

function validateCheckpoint(flow: CompiledFlow, raw: unknown): Checkpoint {
  const fail = (path: string, message: string): never => { throw new FlowInputError([{ path, message }]); };
  if (!isRecord(raw)) fail("$.checkpoint", "Expected a checkpoint object");
  const checkpoint = raw as Record<string, unknown>;
  if (checkpoint.checkpointVersion !== 1) fail("$.checkpoint.checkpointVersion", "Expected checkpointVersion 1");
  if (checkpoint.flowName !== flow.name) fail("$.checkpoint.flowName", `Expected flow "${flow.name}"`);
  if (typeof checkpoint.currentNode !== "string") fail("$.checkpoint.currentNode", "Expected a node name");
  const currentNode = checkpoint.currentNode as string;
  const node = flow.nodes[currentNode];
  if (!node || node.kind !== "wait") fail("$.checkpoint.currentNode", `Unknown wait node "${currentNode}"`);
  if (typeof checkpoint.resumes !== "number" || !Number.isSafeInteger(checkpoint.resumes) || checkpoint.resumes < 0)
    fail("$.checkpoint.resumes", "Expected a non-negative integer");
  if (!isRecord(checkpoint.input)) fail("$.checkpoint.input", "Expected an input record");
  if (checkpoint.store !== undefined && !isRecord(checkpoint.store)) fail("$.checkpoint.store", "Expected a store record");
  if (!isRecord(checkpoint.usage)) fail("$.checkpoint.usage", "Expected usage metadata");
  const u = checkpoint.usage as Record<string, unknown>;
  for (const field of ["judgeCalls", "escalateCalls", "probeCalls"] as const) {
    if (typeof u[field] !== "number" || !Number.isSafeInteger(u[field]) || (u[field] as number) < 0)
      fail(`$.checkpoint.usage.${field}`, "Expected a non-negative integer");
  }
  if (u.totalCostUsd !== null && (typeof u.totalCostUsd !== "number" || !Number.isFinite(u.totalCostUsd)))
    fail("$.checkpoint.usage.totalCostUsd", "Expected a finite number or null");
  if (checkpoint.runId !== undefined && typeof checkpoint.runId !== "string")
    fail("$.checkpoint.runId", "Expected a string");
  return checkpoint as unknown as Checkpoint;
}

export function prepareInput(flow: CompiledFlow, rawInput: unknown): EvalScope {
  const parsed = validate(flow.input, rawInput, "input");
  if (!parsed.ok) throw new FlowInputError(parsed.issues);
  if (flow.scans) {
    for (const path of flow.scans.paths) {
      const list = path.split(".").reduce<unknown>(get, parsed.value);
      if (Array.isArray(list) && list.length > flow.scans.maxItems)
        throw new FlowInputError([{ path: "$." + path, message: "Array exceeds max_scan_items" }]);
    }
  }
  return { input: parsed.value,
    bindings: new Map(flow.bindings?.map(b => [b.name, evaluate(b.value, { input: parsed.value })])) };
}

// Values have passed schema validation. Keep the adapter boundary portable to
// hosts without structuredClone, including isolated JavaScript runtimes.
function detach<T>(value: T): T {
  return value !== null && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : value;
}

function evalChecked(expr: Parameters<typeof evaluate>[0], scope: EvalScope, nodeId: string): unknown {
  try {
    return evaluate(expr, scope);
  } catch (error) {
    if (error instanceof ArithmeticOverflowError) throw new FlowExecutionError("arithmetic_overflow", nodeId);
    throw error;
  }
}

export function* execute(flow: CompiledFlow, rawInput: unknown, options: ExecutionOptions):
  Generator<Call, ExecuteResult, CallResult> {
  const resume = options.resume;
  const checkpoint = resume ? validateCheckpoint(flow, resume.checkpoint) : undefined;
  const baseScope = prepareInput(flow, checkpoint ? checkpoint.input : rawInput);
  let store: Record<string, unknown> = initStore(flow, checkpoint?.store);
  let locals = new Map<string, unknown>();
  let resumes = checkpoint?.resumes ?? 0;
  const runId = checkpoint?.runId ?? options.runId;
  const hasProbes = Object.values(flow.nodes).some(n => n.kind === "probe");
  const priorUsage: CheckpointUsage = checkpoint?.usage ?? { judgeCalls: 0, escalateCalls: 0, probeCalls: 0, totalCostUsd: 0 };

  // Check the whole plan before the first call, including later escalations.
  if (flow.pricedModels) for (const node of Object.values(flow.nodes)) {
    if ((node.kind !== "judge" && node.kind !== "escalate") || node.model !== undefined) continue;
    const requested = node.kind === "judge" ? options.model : options.escalationModel;
    if (requested !== undefined && requested !== flow.pricedModels[node.kind])
      throw new FlowExecutionError("model_mismatch", node.name);
  }

  const receipt: InternalRun = {
    steps: [], totalCostUsd: 0, judgeCalls: 0, escalateCalls: 0,
    ...(hasProbes ? { probeCalls: 0 } : {}),
  };
  let nodeId = checkpoint ? checkpoint.currentNode : flow.start;
  let pendingResume: ResumeInput | undefined = resume?.input;

  const makeScope = (): EvalScope => ({
    ...baseScope,
    ...(flow.store ? { store } : {}),
    ...(locals.size ? { locals } : {}),
  });

  const applyUpdates = (target: Target, scope: EvalScope, atNode: string) => {
    if (target.kind !== "goto" || !target.updates?.length) return;
    const nextStore = { ...store };
    for (const entry of target.updates) {
      nextStore[entry.name] = detach(evalChecked(entry.value, scope, atNode));
    }
    store = nextStore;
  };

  for (;;) {
    const node = flow.nodes[nodeId];
    const scope = makeScope();
    let selected: Selection;
    try {
      if (node.kind === "guard") {
        const started = nowMs();
        const arm = armSelection(node.arms, scope);
        selected = arm;
        receipt.steps.push({ kind: node.kind, nodeId, matchedArm: arm.index, rules: selectedRules(arm), next: nextId(nodeId, arm),
          latencyMs: nowMs() - started });
      } else if (node.kind === "leaf") {
        selected = { branch: "return", target: node.target, scope };
      } else if (node.kind === "wait") {
        const started = nowMs();
        if (pendingResume) {
          const input = pendingResume;
          pendingResume = undefined;
          const overLimit = flow.maxResumes !== undefined && resumes >= flow.maxResumes;
          locals = new Map();
          if (input.kind === "cancel") {
            const target = node.cancel.target;
            selected = { branch: "on cancel", target, scope: makeScope(),
              rules: [{ text: "on cancel", taken: true }] };
          } else if (input.kind === "deadline") {
            if (!node.onDeadline) throw new FlowInputError([{ path: "$.resume", message: `wait "${nodeId}" does not handle deadline` }]);
            const target = node.onDeadline.target;
            selected = { branch: "on deadline", target, scope: makeScope(),
              rules: [{ text: "on deadline", taken: true }] };
          } else if (input.kind === "timer") {
            if (!node.timer) throw new FlowInputError([{ path: "$.resume", message: `wait "${nodeId}" does not handle timer` }]);
            if (overLimit) {
              if (!node.limit) throw new FlowExecutionError("resume_limit", nodeId);
              selected = { branch: "on limit", target: node.limit.target, scope: makeScope(),
                rules: [{ text: "on limit", taken: true }] };
            } else {
              resumes += 1;
              selected = { branch: "on timer", target: node.timer.target, scope: makeScope(),
                rules: [{ text: "on timer", taken: true }] };
            }
          } else if (input.kind === "event") {
            const ev = node.events.find(item => item.name === input.name);
            if (!ev) throw new FlowInputError([{ path: "$.resume.name", message: `wait "${nodeId}" does not handle event "${input.name}"` }]);
            let payload: unknown = undefined;
            if (ev.payloadType) {
              const checked = validate(ev.payloadType, input.payload, "strict", "$.resume.payload");
              if (!checked.ok) throw new FlowInputError(checked.issues);
              payload = detach(checked.value);
            }
            if (overLimit) {
              if (!node.limit) throw new FlowExecutionError("resume_limit", nodeId);
              selected = { branch: "on limit", target: node.limit.target, scope: makeScope(),
                rules: [{ text: "on limit", taken: true }] };
            } else {
              resumes += 1;
              if (ev.bind) locals.set(ev.bind, payload);
              const branch = `on event ${JSON.stringify(ev.name)}`;
              selected = { branch, target: ev.target, scope: makeScope(),
                rules: [{ text: branch, taken: true }] };
            }
          } else {
            throw new FlowInputError([{ path: "$.resume.kind", message: "Unknown resume kind" }]);
          }
          receipt.steps.push({
            kind: "wait", nodeId, suspended: false, matchedBranch: selected.branch,
            rules: selectedRules(selected), next: nextId(nodeId, selected), latencyMs: nowMs() - started,
          });
        } else {
          // Entering a wait node synchronously.
          if (flow.maxResumes !== undefined && resumes >= flow.maxResumes) {
            if (!node.limit) throw new FlowExecutionError("resume_limit", nodeId);
            locals = new Map();
            selected = { branch: "on limit", target: node.limit.target, scope: makeScope(),
              rules: [{ text: "on limit", taken: true }] };
            receipt.steps.push({
              kind: "wait", nodeId, suspended: false, matchedBranch: "on limit",
              rules: selectedRules(selected), next: nextId(nodeId, selected), latencyMs: nowMs() - started,
            });
          } else {
            let afterMs: number | undefined;
            if (node.afterSeconds) {
              const seconds = evalChecked(node.afterSeconds.value, scope, nodeId);
              if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
                throw new FlowExecutionError("invalid_wait", nodeId);
              afterMs = Math.round(seconds * 1000);
              if (!Number.isSafeInteger(afterMs) || afterMs <= 0)
                throw new FlowExecutionError("invalid_wait", nodeId);
            }
            let deadlineAt: string | undefined;
            if (node.deadline) {
              const raw = evalChecked(node.deadline.value, scope, nodeId);
              if (typeof raw !== "string" || !isValidIsoTimestamp(raw))
                throw new FlowExecutionError("invalid_wait", nodeId);
              deadlineAt = raw;
            }
            const resumeTrigger: ResumeTrigger = {
              ...(afterMs !== undefined ? { afterMs } : {}),
              ...(deadlineAt !== undefined ? { deadlineAt } : {}),
              ...(node.events.length ? {
                events: node.events.map(ev => ({ name: ev.name, ...(ev.schema ? { schema: ev.schema } : {}) })),
              } : {}),
              cancellable: true,
            };
            const waitToken = computeWaitToken(runId, flow.name, nodeId, resumes);
            const suspendedAt = options.now ?? new Date().toISOString();
            const usage: CheckpointUsage = {
              judgeCalls: priorUsage.judgeCalls + receipt.judgeCalls,
              escalateCalls: priorUsage.escalateCalls + receipt.escalateCalls,
              probeCalls: priorUsage.probeCalls + (receipt.probeCalls ?? 0),
              totalCostUsd: addCost(priorUsage.totalCostUsd, receipt.totalCostUsd),
            };
            const outCheckpoint: Omit<Checkpoint, "flowHash"> = {
              checkpointVersion: 1,
              flowName: flow.name,
              flowVersion: flow.version,
              ...(runId !== undefined ? { runId } : {}),
              currentNode: nodeId,
              input: detach(baseScope.input as Record<string, unknown>),
              store: detach(store),
              resumes,
              usage,
              resumeTrigger,
              suspendedAt,
              waitToken,
            };
            receipt.steps.push({
              kind: "wait", nodeId, suspended: true, trigger: resumeTrigger, waitToken,
              rules: [{ text: "suspend", taken: true }], next: nodeId, latencyMs: nowMs() - started,
            });
            return { status: "suspended", checkpoint: outCheckpoint, receipt };
          }
        }
      } else if (node.kind === "probe") {
        const params: Record<string, unknown> = {};
        for (const item of node.params) {
          params[item.name] = evalChecked(item.value, scope, nodeId);
        }
        const detachedParams = detach(params);
        const idempotencyKey = computeProbeIdempotencyKey(runId, flow.name, nodeId, resumes, detachedParams);
        const skipped = options.signal?.aborted ? "aborted" : undefined;
        const projection = node.params.map(({ name, value }) => ({ name, expression: describeExpr(value),
          ...(options.includeState && !skipped ? { value: detach(params[name]) } : {}) }));
        const request: ProbeRequest = {
          nodeId, source: node.source, params: detachedParams, schema: node.schema,
          dataCollection: flow.dataCollection, idempotencyKey, signal: options.signal,
        };
        const response = yield { kind: "probe", node, request, provider: options.probeProvider, skipped };
        if (response.kind !== "probe") throw new Error("Expected probe observation");
        const { result, receiptId, kind: _kind, ...metrics } = response;
        if (options.signal?.aborted || ("errorCode" in result && result.errorCode === "aborted"))
          throw new FlowExecutionError("aborted", nodeId);
        let probeBranch: string;
        let target: Target;
        let succeeded = false;
        let errorCode: ProbeErrorCode | undefined;
        let retryable: boolean | undefined;
        if ("value" in result) {
          const validated = validate(node.returns, result.value, "strict", "$");
          if (validated.ok) {
            succeeded = true;
            locals.set(node.bind, detach(validated.value));
            probeBranch = "then";
            target = node.then;
          } else {
            errorCode = "schema_violation";
            retryable = false;
            if (node.errorBind) locals.set(node.errorBind, { code: errorCode, retryable });
            probeBranch = "on error";
            target = node.error;
          }
        } else {
          errorCode = result.errorCode;
          retryable = result.retryable;
          if (node.errorBind) locals.set(node.errorBind, { code: errorCode, retryable });
          probeBranch = "on error";
          target = node.error;
        }
        const nextScope = makeScope();
        selected = { branch: probeBranch, target, scope: nextScope,
          rules: [{ text: probeBranch, taken: true }] };
        receipt.steps.push({
          kind: "probe", nodeId, source: node.source, provider: metrics.provider,
          receiptId, idempotencyKey, usage: metrics.usage, projection,
          rules: selectedRules(selected), succeeded,
          ...(errorCode ? { errorCode, retryable } : {}),
          matchedBranch: probeBranch, next: nextId(nodeId, selected),
          latencyMs: metrics.latencyMs, costUsd: metrics.costUsd,
          replayed: metrics.replayed, attempted: metrics.attempted,
        });
        receipt.probeCalls = (receipt.probeCalls ?? 0) + Number(metrics.attempted);
        receipt.totalCostUsd = addCost(receipt.totalCostUsd, metrics.costUsd);
      } else {
        const state: Record<string, unknown> = {};
        const media: MediaRef[] = [];
        node.state.forEach(({ name, value }, i) => {
          const shape = node.stateTypes?.[i];
          if (shape) {
            const resolved = resolveState(value, shape, scope);
            state[name] = resolved.value;
            findMedia(resolved.shape, resolved.value, [name], media);
          } else {
            state[name] = evalChecked(value, scope, nodeId);
          }
        });
        const skipped = options.signal?.aborted ? "aborted"
          : stateTokens(state, media, tokenEstimate) > flow.maxStateTokens ? "state_too_large" : undefined;
        // Traces summarize media (`<image image/png 42 KB>`) rather than copying base64 payloads.
        const traced = options.includeState && !skipped
          ? replaceMedia(state, media, (ref, value) => describeMedia(ref.kind, value)) as Record<string, unknown> : state;
        const projection = node.state.map(({ name, value }) => ({ name, expression: describeExpr(value),
          ...(options.includeState && !skipped ? { value: detach(traced[name]) } : {}) }));
        const model = node.model ?? flow.pricedModels?.[node.kind] ?? (node.kind === "judge" ? options.model : options.escalationModel);
        // Adapter code must never invalidate a guard's proof about the input snapshot.
        const base = { nodeId, model, state: detach(state), dataCollection: flow.dataCollection, signal: options.signal,
          ...(media.length ? { media } : {}) };
        if (node.kind === "judge") {
          const request: JudgmentRequest = { ...base, sessionId: options.sessionId,
            questions: Object.fromEntries(node.questions.map(q => [q.name, q.spec])) };
          const response = yield { kind: "judge", node, request, provider: options.judgmentProvider, skipped };
          if (response.kind !== "judge") throw new Error("Expected decision observations");
          const { observations, errorCode, kind, ...metrics } = response;
          if (errorCode === "aborted" || options.signal?.aborted) throw new FlowExecutionError("aborted", nodeId);
          if (flow.pricedModels && metrics.responseModel != null && metrics.responseModel !== model)
            throw new FlowExecutionError("model_mismatch", nodeId);
          const answers = dictionary<TracedAnswer>();
          const failed = dictionary<string>();
          let missing = errorCode !== undefined;
          for (const question of node.questions) {
            if (errorCode !== undefined) {
              failed[question.name] = errorCode;
              continue;
            }
            const observed = Object.hasOwn(observations, question.name) ? observations[question.name]
              : { failure: "missing_answer" };
            if ("failure" in observed) {
              failed[question.name] = observed.failure;
              if (node.error || observed.failure === "refusal") {
                missing = true;
                continue;
              }
            }
            const answer = applyAnswer(question, observed);
            if (answer) answers[question.name] = answer;
            else missing = true;
          }
          const failedNames = Object.keys(failed);
          const failure = errorCode !== undefined || failedNames.length ? {
            code: errorCode ?? (failedNames.length === 1 ? failed[failedNames[0]] : "question_failure"),
            questions: failedNames, details: failed, ...(errorCode !== undefined ? { request: true as const } : {}),
          } : undefined;
          const unresolved = new Set(node.questions.filter(q => {
            const a = answers[q.name];
            return a && !a.confident && !a.defaulted;
          }).map(q => q.name));
          if (missing) {
            if (!node.error && !node.uncertain) throw new FlowExecutionError(failure?.code ?? "missing_answer", nodeId);
            selected = node.error ? { branch: "on error", target: node.error, scope }
              : { branch: "on uncertain", target: node.uncertain!, scope };
          } else if (node.uncertain && unresolved.size && node.routing.kind === "route"
            && node.routing.uncertainAfter !== undefined) {
            selected = orderedSelection(node.routing.arms, node.routing.uncertainAfter, node.uncertain, scope, answers, unresolved);
          } else if (node.uncertain && unresolved.size) {
            selected = { branch: "on uncertain", target: node.uncertain!, scope };
          } else {
            const context = { ...scope, questions: answers };
            if (node.routing.kind === "match") {
              const label = answers[node.routing.question.name].label;
              const branch = node.routing.branches.find(b => b.name === label)!;
              selected = { branch: branch.name, target: branch.value, scope: context,
                rules: [{ text: `match ${node.routing.question.name} = ${JSON.stringify(label)}`, taken: true }] };
            } else selected = armSelection(node.routing.arms, context);
          }
          receipt.steps.push({ ...metrics, kind, nodeId, model: model ?? null, answers, projection, rules: selectedRules(selected),
            uncertainTriggered: selected.branch === "on uncertain", matchedBranch: selected.branch,
            next: nextId(nodeId, selected), ...(failure ? { failure } : {}) });
          receipt.judgeCalls += Number(metrics.attempted);
          receipt.totalCostUsd = addCost(receipt.totalCostUsd, metrics.costUsd);
        } else {
          const request: EscalateRequest = { ...base, instructions: node.ask.value,
            schema: node.schema, maxOutputTokens: node.maxOutputTokens };
          const response = yield { kind: "escalate", node, request, provider: options.escalationProvider, skipped };
          if (response.kind !== "escalate") throw new Error("Expected escalation observation");
          const { result, kind, ...metrics } = response;
          if (options.signal?.aborted || ("errorCode" in result && result.errorCode === "aborted"))
            throw new FlowExecutionError("aborted", nodeId);
          if (flow.pricedModels && metrics.responseModel != null && metrics.responseModel !== model)
            throw new FlowExecutionError("model_mismatch", nodeId);
          if ("value" in result) {
            selected = { branch: "then", target: node.then, scope: { ...scope, answer: result.value } };
          } else selected = { branch: "on error", target: node.error, scope };
          receipt.steps.push({ ...metrics, ...result, kind, nodeId, model: model ?? null, projection, rules: selectedRules(selected), succeeded: "value" in result,
            matchedBranch: selected.branch, next: nextId(nodeId, selected) });
          receipt.escalateCalls += Number(metrics.attempted);
          receipt.totalCostUsd = addCost(receipt.totalCostUsd, metrics.costUsd);
        }
      }
    } catch (error) {
      if (error instanceof ArithmeticOverflowError) throw new FlowExecutionError("arithmetic_overflow", nodeId);
      throw error;
    }

    if (selected.target.kind === "goto") {
      applyUpdates(selected.target, selected.scope, nodeId);
      nodeId = selected.target.name;
      continue;
    }

    const result = validate(flow.output, selected.output === undefined ? evalChecked(selected.target.expr, selected.scope, nodeId) : selected.output, "output");
    if (!result.ok) throw new Error("Output violated compiler invariant");
    receipt.steps.push({ kind: "return", nodeId, output: result.value });
    return { status: "done", output: result.value, receipt };
  }
}

export function skippedResult(call: Call, hashes: Hashes): CallResult {
  const base = { ...hashes, responseModel: null, responseId: null, provider: call.provider ?? null, latencyMs: 0, costUsd: 0, inputTokens: null,
    outputTokens: null, replayed: false, attempted: false };
  if (call.kind === "probe") {
    const code = toProbeErrorCode(call.skipped!);
    return { ...base, kind: call.kind, receiptId: null, result: { errorCode: code, retryable: defaultRetryable(code) } };
  }
  return call.kind === "judge"
    ? { ...base, kind: call.kind, observations: dictionary<QuestionObservation>(), errorCode: call.skipped }
    : { ...base, kind: call.kind, result: { errorCode: call.skipped! } };
}

type Hashes = { nodeHash: string; stateHash: string };
export type ModelStep = Extract<TraceStep, { kind: "judge" | "escalate" }>;
type Memo = (hashes: Hashes, kind: Call["kind"], nodeId: string) => ModelStep | undefined;

// Maps have no order in canonical JSON, but choice ties use declaration order.
const orderedQuestion = (q: JudgmentQuestion) => q.type === "choice" ? { ...q, criteria: Object.entries(q.criteria) } : q;

async function callHashes(call: Call): Promise<Hashes> {
  if (call.kind === "probe") {
    const paramSpec = call.node.params.map(({ name, value }) => [name, withoutSpans(value)]);
    const [nodeHash, stateHash] = await Promise.all([
      sha256({ kind: "probe", source: call.request.source, provider: call.provider,
        dataCollection: call.request.dataCollection, schema: call.request.schema, paramSpec }),
      sha256(call.request.params),
    ]);
    return { nodeHash, stateHash };
  }
  const wire = call.kind === "judge" ? {
    // Question order and tie-break order can affect the wire request or observation.
    questions: Object.entries(call.request.questions).map(([name, q]) =>
      [name, orderedQuestion(q)]),
  }
    : { instructions: call.request.instructions, schema: call.request.schema,
        maxOutputTokens: call.request.maxOutputTokens, schemaName: call.request.nodeId,
        unwrapped: call.node.answer.kind !== "record" };
  const stateSpec = call.node.state.map(({ name, value }) => [name, withoutSpans(value)]);
  const [nodeHash, stateHash] = await Promise.all([
    sha256({ kind: call.kind, model: call.request.model, provider: call.provider, ...(call.kind === "judge" ? { sessionId: call.request.sessionId } : {}), dataCollection: call.request.dataCollection, stateSpec, ...wire }),
    // Media refs say which values travel as media parts. A field retyped from a plain record to `image`
    // projects identical JSON yet sends a different request, so it must not replay the old observation.
    sha256(call.request.media ? { state: call.request.state, media: call.request.media } : call.request.state),
  ]);
  return { nodeHash, stateHash };
}

export function recordedResult(step: ModelStep): CallResult {
  const base = { nodeHash: step.nodeHash, stateHash: step.stateHash, responseModel: step.responseModel,
    responseId: step.responseId, provider: step.provider, usage: step.usage,
    latencyMs: 0, costUsd: 0, inputTokens: step.inputTokens, outputTokens: step.outputTokens,
    replayed: true, attempted: step.attempted };
  if (step.kind === "escalate") return {
    ...base, kind: step.kind, result: step.succeeded ? { value: step.value } : { errorCode: step.errorCode ?? "provider_error" },
  };
  const observations = dictionary<QuestionObservation>();
  const failed = new Set(step.failure?.questions ?? []);
  for (const [name, answer] of Object.entries(step.answers)) {
    if (failed.has(name) || !("p" in answer)) continue;
    const { observedLabel, confident: _confident, defaulted: _defaulted, ...original } = answer;
    const observation: Observation = { ...original, label: observedLabel ?? original.label };
    if (observedLabel !== undefined && original.level !== undefined) observation.level = observedLabel as number;
    observations[name] = { answer: observation };
  }
  for (const name of failed) observations[name] = { failure: step.failure!.details?.[name] ?? step.failure!.code };
  return { ...base, kind: step.kind, observations, errorCode: step.failure?.request ? step.failure.code : undefined };
}

async function liveResult(call: Call, options: RunOptions, hashes: Hashes): Promise<CallResult> {
  const started = nowMs();
  let usage: JudgmentUsage | undefined;
  let responseModel: string | null = null, responseId: string | null = null, provider = call.provider ?? null;
  let attempted = false;
  const metrics = () => ({ ...hashes, responseModel, responseId, provider, usage,
    latencyMs: nowMs() - started, costUsd: attempted ? usage?.cost ?? null : 0,
    inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null, replayed: false, attempted });
  const recordMetadata = (response: { model?: string; id?: string; provider: string; usage?: JudgmentUsage }) => {
    usage = response.usage;
    responseModel = response.model ?? null;
    responseId = response.id ?? null;
    provider = response.provider;
  };
  try {
    if (call.kind === "probe") {
      if (!options.probe) {
        return { ...metrics(), kind: "probe", receiptId: null,
          result: { errorCode: "unsupported", retryable: false } };
      }
      attempted = true;
      const response = await options.probe.probe(call.request);
      recordMetadata(response);
      if (response.outcome.status === "ok") {
        return {
          ...metrics(), kind: "probe",
          receiptId: response.outcome.receiptId ?? response.id ?? null,
          result: { value: response.outcome.value },
        };
      }
      const code = toProbeErrorCode(response.outcome.code);
      if (code === "unsupported") attempted = false;
      return {
        ...metrics(), kind: "probe",
        receiptId: response.outcome.receiptId ?? response.id ?? null,
        result: { errorCode: code, retryable: response.outcome.retryable ?? defaultRetryable(code) },
      };
    }
    if (call.kind === "judge") {
      attempted = true;
      const response = await options.adapter.judge(call.request);
      recordMetadata(response);
      return { ...metrics(), kind: call.kind, observations: response.answers };
    }
    const escalate = options.escalation?.escalate.bind(options.escalation) ?? options.adapter.escalate?.bind(options.adapter);
    if (!escalate) throw new AdapterError("unsupported");
    attempted = true;
    const response = await escalate(call.request);
    recordMetadata(response);
    let decoded: unknown;
    try { decoded = JSON.parse(response.content); } catch { throw new AdapterError("bad_json"); }
    const validated = decodeEscalation(call.node.answer, decoded);
    return { ...metrics(), kind: call.kind,
      result: validated.ok ? { value: validated.value } : { errorCode: "schema_violation" } };
  } catch (error) {
    const errorCode = error instanceof AdapterError ? error.code
      : call.request.signal?.aborted ? "aborted" : "network";
    if (errorCode === "invalid_request" || errorCode === "unsupported_media" || errorCode === "unsupported") attempted = false;
    if (call.kind === "probe") {
      const code = toProbeErrorCode(errorCode);
      return { ...metrics(), kind: "probe", receiptId: null, result: { errorCode: code, retryable: defaultRetryable(code) } };
    }
    return call.kind === "judge"
      ? { ...metrics(), kind: call.kind, observations: dictionary<QuestionObservation>(), errorCode }
      : { ...metrics(), kind: call.kind, result: { errorCode } };
  }
}

const flowHashes = new WeakMap<CompiledFlow, Promise<string>>();
function flowHash(flow: CompiledFlow): Promise<string> {
  const known = flowHashes.get(flow);
  if (known) return known;
  const { staticAnalysis: _analysis, ...semantic } = flow;
  const nodes = Object.fromEntries(Object.entries(flow.nodes).map(([name, node]) => [name, node.kind === "judge"
    ? { ...node, questions: node.questions.map(q => ({ ...q, spec: orderedQuestion(q.spec) })) } : node]));
  const hash = sha256(withoutSpans({ ...semantic, nodes }));
  flowHashes.set(flow, hash);
  return hash;
}

function routes(options: RunOptions, pricing: boolean) {
  const chat = options.escalation ?? options.adapter;
  return {
    model: options.model ?? (pricing && isSimulation(options.adapter) ? undefined : options.adapter.defaultModel),
    escalationModel: options.escalationModel ?? (pricing && isSimulation(chat) ? undefined
      : options.escalation ? options.escalation.defaultModel : options.adapter.defaultEscalationModel),
  };
}

async function driveOutcome<T>(
  flow: CompiledFlow, input: unknown, options: RunOptions,
  memo?: Memo, resume?: { checkpoint: Checkpoint; input: ResumeInput },
): Promise<FlowOutcome<T>> {
  const start = nowMs();
  const startedAt = options.now ?? new Date().toISOString();
  const iterator = execute(flow, input, {
    ...options, ...routes(options, !!flow.pricedModels),
    judgmentProvider: options.adapter.provider,
    escalationProvider: options.escalation ? options.escalation.provider : options.adapter.provider,
    probeProvider: options.probe?.provider,
    ...(resume ? { resume } : {}),
  });
  let step = iterator.next();
  while (!step.done) {
    const call = step.value;
    const hashes = await callHashes(call);
    const skipped = call.skipped ?? (options.signal?.aborted ? "aborted" : undefined);
    const recorded = skipped || call.kind === "probe" ? undefined : memo?.(hashes, call.kind, call.node.name);
    const result = skipped ? skippedResult({ ...call, skipped }, hashes)
      : recorded ? recordedResult(recorded) : await liveResult(call, options, hashes);
    step = iterator.next(result);
  }
  const outcome = step.value;
  const hash = await flowHash(flow);
  const trace: ExecutionTrace = {
    ...outcome.receipt,
    flowName: flow.name, flowVersion: flow.version, flowHash: hash, startedAt,
    totalLatencyMs: nowMs() - start,
  };
  if (outcome.status === "suspended") {
    const fullCheckpoint: Checkpoint = { ...outcome.checkpoint, flowHash: hash };
    const maxBytes = options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
    if (bytes(JSON.stringify(fullCheckpoint)) > maxBytes) {
      throw new FlowExecutionError("checkpoint_too_large", fullCheckpoint.currentNode);
    }
    return { status: "suspended", checkpoint: fullCheckpoint, trace };
  }
  return { status: "done", output: outcome.output as T, trace };
}

export async function drive<T>(flow: CompiledFlow, input: unknown, options: RunOptions, memo?: Memo): Promise<JevyResult<T>> {
  const outcome = await driveOutcome<T>(flow, input, options, memo);
  if (outcome.status === "suspended") throw new FlowExecutionError("suspended", outcome.checkpoint.currentNode);
  return { output: outcome.output, trace: outcome.trace };
}

export function startFlow<T = unknown>(flow: CompiledFlow, input: unknown, options: RunOptions): Promise<FlowOutcome<T>> {
  return driveOutcome<T>(flow, input, options);
}

export function resumeFlow<T = unknown>(
  flow: CompiledFlow, checkpoint: Checkpoint, resume: ResumeInput, options: RunOptions,
): Promise<FlowOutcome<T>> {
  return driveOutcome<T>(flow, checkpoint?.input, options, undefined, { checkpoint, input: resume });
}

export function runFlow<T = unknown>(flow: CompiledFlow, input: unknown, options: RunOptions): Promise<JevyResult<T>> {
  return drive<T>(flow, input, options);
}

const cache = new Map<string, CompiledFlow>();

export async function jevy<T = unknown>(source: string, input: unknown, options: RunOptions & { policy?: CompilePolicy }): Promise<JevyResult<T>> {
  // A priced override must not reuse an artifact verified under a different model or policy.
  const { model, escalationModel } = routes(options, true);
  const policy = { ...options.policy, model: options.policy?.model ?? model,
    escalationModel: options.policy?.escalationModel ?? escalationModel };
  const key = options.policy === undefined ? JSON.stringify([source, model, escalationModel]) : undefined;
  let flow = key === undefined ? undefined : cache.get(key);
  if (!flow) {
    const result = compileFlow(source, policy);
    if (!result.ok) throw new FlowCompileError(result.diagnostics);
    flow = result.flow;
  }
  if (key !== undefined) {
    cache.delete(key);
    cache.set(key, flow);
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
  }
  return runFlow<T>(flow, input, options);
}
