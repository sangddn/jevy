import { AdapterError, type JudgmentAdapter, type JudgmentQuestion, type JudgmentRequest, type JudgmentUsage, type EscalationAdapter, type EscalateRequest } from "./adapters/types.js";
import type { Arm, Target } from "./ast.js";
import { compileFlow, type CompiledFlow, type CompiledNode, type CompiledQuestion, type CompilePolicy } from "./check.js";
import { dictionary, get, sha256, tokenEstimate, withoutSpans } from "./data.js";
import type { Diagnostic } from "./diagnostics.js";
import { evaluate, UncertainRead, type EvalScope } from "./expr.js";
import { passesThresholds, type NormalizedAnswer, type Observation, type QuestionObservation } from "./normalize.js";
import { JEVY_META } from "./meta.js";
import { describeExpr } from "./trace.js";
import { describeMedia, findMedia, replaceMedia, resolveState, stateTokens, type MediaRef } from "./media.js";
import { isSimulation } from "./adapters/mock.js";
import { decodeEscalation, validate, type Issue } from "./types.js";

export interface RunOptions {
  adapter: JudgmentAdapter;
  escalation?: EscalationAdapter;
  /** Fallback for nodes without a DSL model, ahead of the adapter's default. */
  model?: string;
  escalationModel?: string;
  signal?: AbortSignal;
  sessionId?: string;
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

export class FlowExecutionError extends Error {
  constructor(readonly code: string, readonly nodeId: string) {
    super(`${JEVY_META.name} stopped at "${nodeId}" (${code})${code === "aborted" || code === "model_mismatch" ? "" : " with no failure branch"}`);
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
  | { kind: "return"; nodeId: string; output: unknown };

type JudgeNode = Extract<CompiledNode, { kind: "judge" }>;
type EscalateNode = Extract<CompiledNode, { kind: "escalate" }>;
export type Call = (
  | { kind: "judge"; node: JudgeNode; request: JudgmentRequest }
  | { kind: "escalate"; node: EscalateNode; request: EscalateRequest }
) & { provider?: string; skipped?: "state_too_large" | "aborted" };

type ObservationResult =
  | { kind: "judge"; observations: Record<string, QuestionObservation>; errorCode?: string }
  | { kind: "escalate"; result: { value: unknown } | { errorCode: string } };
type CallResult = ObservationResult & Omit<CallTrace, "model" | "nodeId" | "next" | "matchedBranch" | "rules" | "projection">;
type InternalRun = Omit<ExecutionTrace, "flowHash" | "flowName" | "flowVersion" | "startedAt" | "totalLatencyMs">;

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
type ExecutionOptions = Omit<RunOptions, "adapter" | "escalation"> & {
  judgmentProvider?: string;
  escalationProvider?: string;
};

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

export function* execute(flow: CompiledFlow, rawInput: unknown, options: ExecutionOptions):
  Generator<Call, { output: unknown; receipt: InternalRun }, CallResult> {
  const scope = prepareInput(flow, rawInput);
  // Check the whole plan before the first call, including later escalations.
  if (flow.pricedModels) for (const node of Object.values(flow.nodes)) {
    if ((node.kind !== "judge" && node.kind !== "escalate") || node.model !== undefined) continue;
    const requested = node.kind === "judge" ? options.model : options.escalationModel;
    if (requested !== undefined && requested !== flow.pricedModels[node.kind])
      throw new FlowExecutionError("model_mismatch", node.name);
  }
  const receipt: InternalRun = { steps: [], totalCostUsd: 0, judgeCalls: 0, escalateCalls: 0 };
  let nodeId = flow.start;
  for (;;) {
    const node = flow.nodes[nodeId];
    let selected: Selection;
    if (node.kind === "guard") {
      const started = nowMs();
      const arm = armSelection(node.arms, scope);
      selected = arm;
      receipt.steps.push({ kind: node.kind, nodeId, matchedArm: arm.index, rules: selectedRules(arm), next: nextId(nodeId, arm),
        latencyMs: nowMs() - started });
    } else if (node.kind === "leaf") {
      selected = { branch: "return", target: node.target, scope };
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
          state[name] = evaluate(value, scope);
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
    if (selected.target.kind === "goto") {
      nodeId = selected.target.name;
      continue;
    }

    const result = validate(flow.output, selected.output === undefined ? evaluate(selected.target.expr, selected.scope) : selected.output, "output");
    if (!result.ok) throw new Error("Output violated compiler invariant");
    receipt.steps.push({ kind: "return", nodeId, output: result.value });
    return { output: result.value, receipt };
  }
}

export function skippedResult(call: Call, hashes: Hashes): CallResult {
  const base = { ...hashes, responseModel: null, responseId: null, provider: call.provider ?? null, latencyMs: 0, costUsd: 0, inputTokens: null,
    outputTokens: null, replayed: false, attempted: false };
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
    if (errorCode === "invalid_request" || errorCode === "unsupported_media") attempted = false;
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

export async function drive<T>(flow: CompiledFlow, input: unknown, options: RunOptions, memo?: Memo): Promise<JevyResult<T>> {
  const start = nowMs();
  const startedAt = new Date().toISOString();
  const iterator = execute(flow, input, {
    ...options, ...routes(options, !!flow.pricedModels),
    judgmentProvider: options.adapter.provider,
    escalationProvider: options.escalation ? options.escalation.provider : options.adapter.provider,
  });
  let step = iterator.next();
  while (!step.done) {
    const call = step.value;
    const hashes = await callHashes(call);
    const skipped = call.skipped ?? (options.signal?.aborted ? "aborted" : undefined);
    const recorded = skipped ? undefined : memo?.(hashes, call.kind, call.node.name);
    const result = skipped ? skippedResult({ ...call, skipped }, hashes)
      : recorded ? recordedResult(recorded) : await liveResult(call, options, hashes);
    step = iterator.next(result);
  }
  const { output, receipt } = step.value;
  const hash = await flowHash(flow);
  return { output: output as T, trace: { ...receipt,
    flowName: flow.name, flowVersion: flow.version, flowHash: hash, startedAt,
    totalLatencyMs: nowMs() - start } };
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
