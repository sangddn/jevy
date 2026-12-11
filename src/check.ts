import { RESERVED, type Arm, type Entry, type Named, type Program, type Question, type RawNode, type Target } from "./ast.js";
import { PORTABLE_QUESTION_KEY, type JudgmentQuestion } from "./adapters/types.js";
import { deepFreeze, tokenEstimate } from "./data.js";
import { SyntaxDiagnostic, type Diagnostic, type Span } from "./diagnostics.js";
import { infer, narrowed, stateShape, visitExpr, type QuestionType, type Scope } from "./expr.js";
import { parseFlow } from "./parser.js";
import { DEFAULT_CHAT_MODEL, DEFAULT_OPENROUTER_MODEL, DEFAULT_PRICING, findRate, type PricingRate, type PricingTable } from "./pricing.js";
import { BOOLEAN, NUMBER, containsMedia, emitSchema, escalationWire, hasNull, isSubtype, literalType, nullable, stripNulls, typeResolver, union, uniqueNames, type ResolvedField, type StateShape, type Type } from "./types.js";

export interface StaticAnalysis {
  maxJudgeCalls: number;
  maxEscalateCalls: number;
  maxTotalCalls: number;
  /** Estimated USD for the most expensive path, based on reference pricing and token estimates. */
  worstCaseCostUsd: number;
  /** Longest path under reference latencies, not a measured or guaranteed upper bound. */
  worstCaseLatencyMs: number;
  estimateModels: string[];
  nodeCount: number;
}

export interface CompilePolicy {
  requireZeroRetention?: boolean;
  maxCalls?: number;
  maxCostUsd?: number;
  pricing?: PricingTable;
  /** Estimate unbound judgment nodes with this model. Does not bind requests at runtime. */
  model?: string;
  /** Estimate unbound escalation nodes with this model. */
  escalationModel?: string;
}

export interface CompiledQuestion {
  name: string;
  spec: JudgmentQuestion;
  minConfidence?: number;
  minMargin?: number;
  default?: string | number | boolean;
  span?: Span;
}

export type CompiledNode =
  | Extract<RawNode, { kind: "guard" | "leaf" }>
  | (Omit<Extract<RawNode, { kind: "judge" }>, "model" | "questions" | "opts"> & {
    model?: string;
    questions: CompiledQuestion[];
    /** Media shapes of the state entries, present only when the node projects media. */
    stateTypes?: StateShape[];
  })
  | (Omit<Extract<RawNode, { kind: "escalate" }>, "model" | "returns" | "maxOutputTokens" | "then"> & {
    model?: string;
    stateTypes?: StateShape[];
    answer: Type;
    schema: object;
    maxOutputTokens: number;
    then: Target;
  });

export interface CompiledFlow {
  readonly name: string;
  readonly version: string;
  readonly start: string;
  readonly nodes: Readonly<Record<string, CompiledNode>>;
  readonly input: Type;
  readonly output: Type;
  readonly dataCollection: "allow" | "deny";
  readonly maxStateTokens: number;
  readonly staticAnalysis: StaticAnalysis;
}

function property<T>(entries: Entry<T>[], name: string): Entry<T> | undefined {
  return entries.find(entry => entry.name === name);
}

function questionSpec(q: Question): JudgmentQuestion {
  const instructions = q.ask.value;
  switch (q.kind) {
    case "choice": return { type: q.kind, instructions, criteria: Object.fromEntries(q.options.map(o => [o.name, o.value])) };
    case "score": return { type: q.kind, instructions, criteria: q.levels.map(o => o.value) };
    case "bool": return { type: q.kind, instructions, ...(q.yes && q.no ? { criteria: { true: q.yes.value, false: q.no.value } } : {}) };
  }
}

export function branchTargets(node: RawNode | CompiledNode): { edge: string; target: Target }[] {
  const edges = (arms: Arm[]) => arms.map((arm, i) => ({ edge: arm.test ? `when ${i + 1}` : "else", target: arm.target }));
  if (node.kind === "leaf") return [{ edge: "return", target: node.target }];
  if (node.kind === "guard") return edges(node.arms);
  if (node.kind === "escalate") return [
    ...(node.then ? [{ edge: "then", target: node.then }] : []),
    { edge: "on error", target: node.error },
  ];
  return [
    ...(node.uncertain ? [{ edge: "on uncertain", target: node.uncertain }] : []),
    ...(node.error ? [{ edge: "on error", target: node.error }] : []),
    ...(node.routing.kind === "match"
      ? node.routing.branches.map(({ name, value }) => ({ edge: name, target: value }))
      : edges(node.routing.arms)),
  ];
}

function inspect(program: Program, policy: CompilePolicy) {
  const diagnostics: Diagnostic[] = [];
  const report = (code: string, message: string, span: Span, hint?: string) => {
    diagnostics.push({ code, message, span, severity: ["JY107", "JY404", "JY501", "JY502"].includes(code) ? "warning" : "error",
      ...(hint ? { hint } : {}) });
  };

  const { header, nodes, start } = program;
  uniqueNames(header, report);
  uniqueNames(nodes, report);
  const model = property(header, "model")?.value as string | undefined;
  const escalateModel = property(header, "escalate_model")?.value as string | undefined;
  const dataCollection = property(header, "data_collection")?.value === "allow" ? "allow" : "deny";
  const maxStateTokens = (property(header, "max_state_tokens")?.value ?? 2048) as number;
  const maxCalls = property(header, "max_calls")?.value as number | undefined;
  const maxCostUsd = property(header, "max_cost_usd")?.value as number | undefined;
  const pricing = { ...DEFAULT_PRICING, ...policy.pricing };

  function positive(entry: Entry<string | number> | undefined, integer: boolean) {
    if (!entry) return;
    if (typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value <= 0
      || (integer && !Number.isSafeInteger(entry.value))) {
      report("JY008", `${entry.name} must be a positive ${integer ? "safe integer" : "number"}`, entry.span);
    }
  }

  positive(property(header, "max_state_tokens"), true);
  positive(property(header, "max_calls"), true);
  positive(property(header, "max_cost_usd"), false);
  if (policy.requireZeroRetention && dataCollection === "allow") {
    report("JY302", "Host policy requires data_collection: deny", property(header, "data_collection")!.span);
  }

  const estimates = new Map<string, PricingRate>();
  const estimateModels = new Set<string>();
  function setEstimate(node: string, requested: string | undefined, kind: PricingRate["kind"], span: Span) {
    const reference = kind === "decisions" ? DEFAULT_OPENROUTER_MODEL : DEFAULT_CHAT_MODEL;
    const name = requested ?? reference;
    let rate = findRate(pricing, name, kind);
    const priced = rate !== undefined;
    if (!rate) {
      const capped = maxCostUsd !== undefined || policy.maxCostUsd !== undefined;
      report(capped ? "JY403" : "JY404", capped
        ? `Cost budget requires valid ${kind} pricing for "${name}"`
        : `No valid ${kind} pricing for "${name}". Estimating with "${reference}".`, span);
      rate = DEFAULT_PRICING[reference];
    }
    estimateModels.add(priced ? name : reference);
    estimates.set(node, rate);
  }

  const nodeMap = new Map(nodes.map(node => [node.name, node]));
  const edges = new Map(nodes.map(node => [node.name, branchTargets(node)
    .map(({ target }) => target)
    .filter(target => target.kind === "goto")]));
  const checkTarget = (target: Named) => {
    if (!nodeMap.has(target.name)) report("JY104", `Unknown target "${target.name}"`, target.span);
  };
  checkTarget(start);
  for (const targets of edges.values()) targets.forEach(checkTarget);

  // Visit reachable nodes first, then inspect dead components too for cycles.
  const colors = new Map<string, "active" | "done">();
  const order: string[] = [];
  const stack: string[] = [];
  function dfs(name: string, at: Span): void {
    if (!nodeMap.has(name) || colors.get(name) === "done") return;
    if (colors.get(name) === "active") {
      report("JY101", "Cycle: " + [...stack.slice(stack.indexOf(name)), name].join(" -> "), at);
      return;
    }
    colors.set(name, "active");
    stack.push(name);
    for (const target of edges.get(name)!) dfs(target.name, target.span);
    stack.pop();
    colors.set(name, "done");
    order.push(name);
  }
  dfs(start.name, start.span);
  for (const node of nodes) {
    if (!colors.has(node.name)) report("JY102", `Unreachable node "${node.name}"`, node.span);
  }
  for (const node of nodes) dfs(node.name, node.span);

  const { resolve, record } = typeResolver(program.types, report);
  const input = record(program.input), output = resolve(program.output);
  if (containsMedia(output)) report("JY204", "Output cannot contain media types", program.output.span);
  const inputScope: Scope = { input };
  function checkTargetType(target: Target, scope: Scope, known?: ReadonlySet<string>) {
    if (target.kind === "goto") return;
    const type = infer(target.expr, scope, report, known);
    if (!isSubtype(type, output, true)) {
      const optional = isSubtype(stripNulls(type), output, true);
      report(optional ? "JY203" : "JY204",
        optional ? "Narrow or coalesce optional values before returning them" : "Return does not conform to output", target.span);
    }
  }

  function checkArms(arms: Arm[], scope: Scope) {
    let dead = false;
    for (const arm of arms) {
      if (dead) report("JY107", "Arm follows an unconditional when true", arm.span);
      if (!arm.test) {
        checkTargetType(arm.target, scope);
        continue;
      }
      const type = infer(arm.test, scope, report);
      if (!isSubtype(type, BOOLEAN)) {
        const optional = isSubtype(stripNulls(type), BOOLEAN);
        report(optional ? "JY203" : "JY202", "when requires a non-null boolean", arm.test.span);
      }
      checkTargetType(arm.target, scope, narrowed(arm.test, true, new Set()));
      dead ||= arm.test.kind === "literal" && arm.test.value === true;
    }
  }

  function checkThresholds(entries: Entry<unknown>[]) {
    uniqueNames(entries, report);
    for (const entry of entries) {
      if (entry.name === "default") continue;
      if (typeof entry.value !== "number" || !(entry.value >= 0 && entry.value <= 1))
        report("JY008", `${entry.name} must be between 0 and 1`, entry.span);
    }
  }

  function lintPrompt(entry: Entry<string>) {
    if (entry.value.includes("${") || entry.value.includes("{{"))
      report("JY501", "Prompt strings are literal and never interpolate", entry.span);
  }

  const compiled: [string, CompiledNode][] = [];
  for (const node of nodes) {
    if (RESERVED.has(node.name)) report("JY006", `Reserved node name "${node.name}"`, node.span);

    if (node.kind === "leaf") checkTargetType(node.target, inputScope);
    if (node.kind === "guard") checkArms(node.arms, inputScope);
    if (node.kind === "leaf" || node.kind === "guard") {
      compiled.push([node.name, node]);
      continue;
    }

    uniqueNames(node.state, report, "JY009");
    const stateTypes = node.state.map(item => infer(item.value, inputScope, report));
    // Only flows that project media carry state types, so other compiled flows (and their hashes) are unchanged.
    const media = stateTypes.some(containsMedia)
      ? { stateTypes: node.state.map((item, i) => stateShape(item.value, stateTypes[i], inputScope)) } : {};

    if (node.kind === "escalate") {
      lintPrompt(node.ask);
      positive(node.maxOutputTokens, true);
      const selected = node.model?.value ?? escalateModel;
      setEstimate(node.name, selected ?? policy.escalationModel, "chat",
        node.model?.span ?? property(header, "escalate_model")?.span ?? node.span);
      const answer = node.returns ? resolve(node.returns) : output;
      if (node.returns && containsMedia(answer))
        report("JY204", "Escalation returns cannot contain media types", node.returns.span);
      if (node.returns && !node.then)
        report("JY204", "Omitting then requires returns: output", node.span);
      const then: Target = node.then ?? {
        kind: "return", span: node.span, expr: { kind: "name", name: "answer", span: node.span },
      };
      if (node.then || !node.returns) checkTargetType(then, { input, answer });
      checkTargetType(node.error, inputScope);
      const schema = diagnostics.some(d => d.severity === "error") ? {} : emitSchema(escalationWire(answer));
      compiled.push([node.name, { ...node, ...media, model: selected, answer, schema, then,
        maxOutputTokens: node.maxOutputTokens?.value ?? 256 }]);
      continue;
    }

    setEstimate(node.name, node.model?.value ?? model ?? policy.model, "decisions",
      node.model?.span ?? property(header, "model")?.span ?? node.span);
    uniqueNames(node.questions, report);
    checkThresholds(node.opts);
    const qTypes = new Map<string, QuestionType>();
    const questions: CompiledQuestion[] = [];
    const readsConfidence = new Set<string>();
    if (node.routing.kind === "route") {
      for (const { test } of node.routing.arms) if (test) visitExpr(test, expr => {
        if (expr.kind === "field" && expr.name === "confident" && expr.base.kind === "name")
          readsConfidence.add(expr.base.name);
      });
    }

    for (const q of node.questions) {
      if (RESERVED.has(q.name)) report("JY006", `Reserved question name "${q.name}"`, q.span);
      if (!PORTABLE_QUESTION_KEY.test(q.name))
        report("JY010", "Question names must match [A-Za-z0-9_-]{1,64}", q.span);
      lintPrompt(q.ask);
      if (q.kind === "choice") uniqueNames(q.options, report);
      if (q.kind === "bool") {
        if (q.yes) lintPrompt(q.yes);
        if (q.no) lintPrompt(q.no);
      } else {
        const descriptions = q.kind === "choice" ? q.options : q.levels;
        descriptions.forEach(lintPrompt);
        if (descriptions.length < 2) report("JY008", "A question needs at least two options or levels", q.span);
        if (q.kind === "score" && descriptions.length > 10)
          report("JY502", "OpenAI Luna rejects more than 10 score levels at runtime", q.span);
      }
      checkThresholds(q.opts);
      const minConfidence = (property(q.opts, "min_confidence")?.value ?? property(node.opts, "min_confidence")?.value) as number | undefined;
      const minMargin = (property(q.opts, "min_margin")?.value ?? property(node.opts, "min_margin")?.value) as number | undefined;
      const def = property(q.opts, "default");
      const hasDefault = def !== undefined;
      const label = q.kind === "choice" ? union(q.options.map(option => literalType(option.name)))
        : q.kind === "bool" ? BOOLEAN : NUMBER;
      if (def) {
        const valid = q.kind === "score"
          ? typeof def.value === "number" && Number.isInteger(def.value) && def.value >= 0 && def.value < q.levels.length
          : isSubtype(literalType(def.value), label);
        if (!valid) report("JY205", `Invalid default for "${q.name}"`, def.span);
      }
      if ((minConfidence !== undefined || minMargin !== undefined)
        && !hasDefault && !node.uncertain && !readsConfidence.has(q.name)) {
        report("JY105", `Threshold on "${q.name}" cannot affect routing`, q.span);
      }
      if (!hasDefault && !node.error && !node.uncertain)
        report("JY106", `Question "${q.name}" has no default or failure path`, q.span);

      qTypes.set(q.name, {
        label,
        levels: q.kind === "score" ? q.levels.length : undefined,
        fields: { kind: "record", fields: [
          { name: "p", type: hasDefault ? nullable(NUMBER) : NUMBER },
          { name: "confidence", type: hasDefault ? nullable(NUMBER) : NUMBER },
          { name: "margin", type: hasDefault ? nullable(NUMBER) : NUMBER },
          { name: "confident", type: BOOLEAN },
          { name: "defaulted", type: BOOLEAN },
          ...(q.kind === "score" ? [{ name: "expected", type: hasDefault ? nullable(NUMBER) : NUMBER }] : []),
        ] },
      });
      questions.push({ name: q.name, spec: questionSpec(q), minConfidence, minMargin,
        default: def?.value as CompiledQuestion["default"], span: q.span });
    }

    const scope: Scope = { input, questions: qTypes };
    if (node.error) checkTargetType(node.error, inputScope);
    if (node.uncertain) checkTargetType(node.uncertain, inputScope);
    if (node.routing.kind === "route") checkArms(node.routing.arms, scope);
    else {
      const { question, branches } = node.routing;
      const q = node.questions.find(item => item.name === question.name);
      if (q?.kind !== "choice") report("JY103", "match must name a choice question in this node", question.span);
      else {
        const options = new Set(q.options.map(o => o.name));
        uniqueNames(branches, report, "JY103");
        for (const branch of branches) {
          if (!options.delete(branch.name) && !q.options.some(o => o.name === branch.name))
            report("JY103", `Unknown match option "${branch.name}"`, branch.span);
        }
        if (options.size) report("JY103", "Missing match options: " + [...options].join(", "), question.span);
      }
      for (const item of branches) checkTargetType(item.value, scope);
    }
    compiled.push([node.name, { ...node, ...media, model: node.model?.value ?? model, questions }]);
  }

  if (diagnostics.some(d => d.severity === "error")) return { diagnostics, flow: null };
  const compiledNodes = Object.fromEntries(compiled);
  const best = new Map<string, number[]>();
  for (const name of order) {
    const node = compiledNodes[name];
    const bound = nodeBound(node, maxStateTokens, estimates.get(name));
    const children = [0, 0, 0, 0, 0];
    for (const next of edges.get(name)!) {
      best.get(next.name)!.forEach((value, i) => { children[i] = Math.max(children[i], value); });
    }
    best.set(name, bound.map((value, i) => value + children[i]));
  }

  const [maxJudgeCalls, maxEscalateCalls, maxTotalCalls, worstCaseCostUsd, worstCaseLatencyMs] = best.get(start.name)!;
  const callCap = Math.min(maxCalls ?? Infinity, policy.maxCalls ?? Infinity);
  const costCap = Math.min(maxCostUsd ?? Infinity, policy.maxCostUsd ?? Infinity);
  if (maxTotalCalls > callCap)
    report("JY401", `Worst path needs ${maxTotalCalls} calls, budget is ${callCap}`, property(header, "max_calls")?.span ?? program.span);
  if (worstCaseCostUsd > costCap)
    report("JY402", `Estimated cost of the worst path is $${worstCaseCostUsd.toPrecision(8)}, budget is $${costCap}`, property(header, "max_cost_usd")?.span ?? program.span);

  const staticAnalysis = { maxJudgeCalls, maxEscalateCalls, maxTotalCalls, worstCaseCostUsd, worstCaseLatencyMs,
    estimateModels: [...estimateModels], nodeCount: nodes.length };
  const flow: CompiledFlow = { name: program.name, version: program.version, start: start.name,
    nodes: compiledNodes, input, output, dataCollection, maxStateTokens, staticAnalysis };
  return { diagnostics, flow: diagnostics.some(d => d.severity === "error") ? null : deepFreeze(flow) };
}

function nodeBound(node: CompiledNode, maxStateTokens: number, rate?: PricingRate): number[] {
  if (node.kind === "guard" || node.kind === "leaf") return [0, 0, 0, 0, 1];
  if (!rate) throw new Error("Missing estimate");
  if (node.kind === "escalate") {
    const input = maxStateTokens + tokenEstimate(node.ask.value + JSON.stringify(node.schema));
    return [0, 1, 1, (input * rate.inputPerM + node.maxOutputTokens * rate.outputPerM) / 1e6, rate.p95Ms];
  }
  const questions = JSON.stringify(Object.fromEntries(node.questions.map(q => [q.name, q.spec])));
  return [1, 0, 1, (maxStateTokens + tokenEstimate(questions)) * rate.inputPerM / 1e6, rate.p95Ms];
}

function compile(source: string, policy: CompilePolicy = {}) {
  try {
    return inspect(parseFlow(source), policy);
  } catch (error) {
    const diagnostic: Diagnostic = error instanceof SyntaxDiagnostic ? error.diagnostic : {
      code: "JY002", severity: "error", message: error instanceof RangeError ? "Flow is too deeply nested" : "Unable to compile flow",
      span: { line: 1, col: 1, endLine: 1, endCol: 1 },
    };
    return { diagnostics: [diagnostic], flow: null };
  }
}

export function checkFlow(source: string, policy?: CompilePolicy):
  { ok: boolean; diagnostics: Diagnostic[]; analysis: StaticAnalysis | null } {
  const { diagnostics, flow } = compile(source, policy);
  return { ok: flow !== null, diagnostics, analysis: flow?.staticAnalysis ?? null };
}

export function compileFlow(source: string, policy?: CompilePolicy):
  { ok: true; flow: CompiledFlow; warnings: Diagnostic[] } | { ok: false; diagnostics: Diagnostic[] } {
  const { diagnostics, flow } = compile(source, policy);
  return flow ? { ok: true, flow, warnings: diagnostics } : { ok: false, diagnostics };
}

/** Whether `candidate` can safely replace `codeDefault` for callers built against `codeDefault`.
 * Top-level inputs are width-contravariant (extra caller fields are ignored at runtime, and new
 * candidate fields are allowed when optional or defaulted); nested records and outputs use strict
 * subtyping (`isSubtype(..., false)`). */
export function isCompatibleOverride(codeDefault: CompiledFlow, candidate: CompiledFlow): boolean {
  if (!isSubtype(candidate.output, codeDefault.output, false)) return false;
  if (codeDefault.input.kind !== "record" || candidate.input.kind !== "record") {
    return isSubtype(codeDefault.input, candidate.input, false);
  }
  const canOmit = (field: ResolvedField) => field.default !== undefined || hasNull(field.type);
  const defaultsByName = new Map(codeDefault.input.fields.map(field => [field.name, field]));
  return candidate.input.fields.every(field => {
    const base = defaultsByName.get(field.name);
    if (!base) return canOmit(field);
    return isSubtype(base.type, field.type, false) && (!canOmit(base) || canOmit(field));
  });
}
