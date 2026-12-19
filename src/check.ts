import { RESERVED, type Arm, type Expr, type Entry, type Named, type Program, type Question, type RawNode, type Target } from "./ast.js";
import { PORTABLE_QUESTION_KEY, PROBE_ERROR_CODES, type JudgmentQuestion } from "./adapters/types.js";
import { deepFreeze, tokenEstimate } from "./data.js";
import { SyntaxDiagnostic, type Diagnostic, type Span } from "./diagnostics.js";
import { infer, outcomes, pathOf, intersect, type Facts, stateShape, visitExpr, type QuestionType, type Scope } from "./expr.js";
import { parseFlow } from "./parser.js";
import { DEFAULT_CHAT_MODEL, DEFAULT_OPENROUTER_MODEL, DEFAULT_PRICING, findRate, type PricingRate, type PricingTable } from "./pricing.js";
import { BOOLEAN, NUMBER, STRING, containsMedia, emitSchema, escalationWire, hasNull, isSubtype, literalType, nullable, stripNulls, typeResolver, union, uniqueNames, type ResolvedField, type StateShape, type Type } from "./types.js";

const PROBE_ERROR_TYPE: Type = {
  kind: "record",
  fields: [
    { name: "code", type: union(PROBE_ERROR_CODES.map(code => literalType(code))) },
    { name: "retryable", type: BOOLEAN },
  ],
};

function typesEqual(a: Type, b: Type): boolean {
  return isSubtype(a, b, false) && isSubtype(b, a, false);
}

export interface StaticAnalysis {
  /** Conservative predicate visits per traversal. Absent on flows without scans. */
  maxPredicateVisits?: number;
  /** Worst-case probe calls across the flow lifetime. Absent on flows without probes. */
  maxProbeCalls?: number;
  /** Worst-case wait resumes across the flow lifetime. Absent on flows without waits. */
  maxResumes?: number;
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
  maxProbes?: number;
  maxResumes?: number;
  maxScanItems?: number;
  maxCostUsd?: number;
  pricing?: PricingTable;
  /** Estimate unbound judgment nodes with this model. Binds requests when a USD cap is set. */
  model?: string;
  /** Estimate unbound escalation nodes with this model. */
  escalationModel?: string;
}

export interface CompiledWaitEvent {
  name: string;
  bind?: string;
  payloadType?: Type;
  schema?: object;
  target: Target;
  span: Span;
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
  })
  | (Omit<Extract<RawNode, { kind: "probe" }>, "source" | "returns" | "bind" | "errorBind"> & {
    source: string;
    returns: Type;
    schema: object;
    bind: string;
    errorBind?: string;
  })
  | (Omit<Extract<RawNode, { kind: "wait" }>, "events"> & {
    events: CompiledWaitEvent[];
    cyclic: boolean;
  });

export interface CompiledFlow {
  readonly name: string;
  readonly version: string;
  readonly start: string;
  readonly nodes: Readonly<Record<string, CompiledNode>>;
  readonly input: Type;
  readonly store?: Type;
  readonly output: Type;
  readonly dataCollection: "allow" | "deny";
  /** Fallback routes priced by a USD-capped compilation. DSL pins still take precedence. */
  readonly pricedModels?: { judge: string; escalate: string };
  readonly bindings?: Entry<Expr>[];
  readonly scans?: { paths: string[]; maxItems: number };
  readonly maxResumes?: number;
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
  if (node.kind === "probe") return [
    { edge: "then", target: node.then },
    { edge: "on error", target: node.error },
  ];
  if (node.kind === "wait") return [
    ...(node.timer ? [{ edge: "on timer", target: node.timer.target }] : []),
    ...node.events.map(ev => ({ edge: `on event ${JSON.stringify(ev.name)}`, target: ev.target })),
    ...(node.onDeadline ? [{ edge: "on deadline", target: node.onDeadline.target }] : []),
    ...(node.limit ? [{ edge: "on limit", target: node.limit.target }] : []),
    { edge: "on cancel", target: node.cancel.target },
  ];
  if (node.kind === "escalate") return [
    ...(node.then ? [{ edge: "then", target: node.then }] : []),
    { edge: "on error", target: node.error },
  ];
  if (node.routing.kind === "route" && node.routing.uncertainAfter !== undefined && node.uncertain) {
    const ordered = edges(node.routing.arms);
    ordered.splice(node.routing.uncertainAfter, 0, { edge: "on uncertain", target: node.uncertain });
    return [...(node.error ? [{ edge: "on error", target: node.error }] : []), ...ordered];
  }
  return [
    ...(node.uncertain ? [{ edge: "on uncertain", target: node.uncertain }] : []),
    ...(node.error ? [{ edge: "on error", target: node.error }] : []),
    ...(node.routing.kind === "match"
      ? node.routing.branches.map(({ name, value }) => ({ edge: name, target: value }))
      : edges(node.routing.arms)),
  ];
}

export function isRepeatingEdge(node: RawNode | CompiledNode, edge: string): boolean {
  return node.kind === "wait" && (edge === "on timer" || edge.startsWith("on event "));
}

function meetBindings(target: Map<string, Map<string, Type>>, name: string, incoming: ReadonlyMap<string, Type>): void {
  const prior = target.get(name);
  if (!prior) {
    target.set(name, new Map(incoming));
    return;
  }
  for (const [key, type] of prior) {
    const other = incoming.get(key);
    if (!other || !typesEqual(type, other)) prior.delete(key);
  }
}

function dropUpdatedFacts(facts: Facts, updates?: Entry<Expr>[]): Facts {
  if (!updates?.length) return facts;
  const dropped = new Set(updates.map(u => `store.${u.name}`));
  return new Set([...facts].filter(path => {
    for (const prefix of dropped) {
      if (path === prefix || path.startsWith(prefix + ".")) return false;
    }
    return true;
  }));
}

function computeDataflow(
  nodes: Map<string, RawNode>,
  startName: string,
  syncOrder: string[],
  immutableRoots: Set<string>,
  hasStore: boolean,
  probeTypes: Map<string, { bind: string; returns: Type; errorBind?: string }>,
  waitEventTypes: Map<string, Map<string, { bind?: string; type?: Type }>>,
) {
  // 1. Burst-local bindings (exact single-pass DAG meet because all wait exits start fresh).
  const bindings = new Map<string, Map<string, Type>>();
  if (nodes.has(startName)) bindings.set(startName, new Map());
  for (const node of nodes.values()) {
    if (node.kind !== "wait") continue;
    const evMap = waitEventTypes.get(node.name);
    for (const { edge, target } of branchTargets(node)) {
      if (target.kind !== "goto" || !nodes.has(target.name)) continue;
      const fresh = new Map<string, Type>();
      if (edge.startsWith("on event ")) {
        const evInfo = evMap?.get(edge);
        if (evInfo?.bind && evInfo.type) fresh.set(evInfo.bind, evInfo.type);
      }
      meetBindings(bindings, target.name, fresh);
    }
  }
  const topo = syncOrder.slice().reverse();
  for (const name of topo) {
    const node = nodes.get(name)!;
    if (node.kind === "wait") continue;
    const base = bindings.get(name);
    if (!base) continue;
    for (const { edge, target } of branchTargets(node)) {
      if (target.kind !== "goto" || !nodes.has(target.name)) continue;
      const out = new Map(base);
      if (node.kind === "probe") {
        const info = probeTypes.get(name)!;
        if (edge === "then") out.set(info.bind, info.returns);
        else if (edge === "on error" && info.errorBind) out.set(info.errorBind, PROBE_ERROR_TYPE);
      }
      meetBindings(bindings, target.name, out);
    }
  }

  // 2. Non-null facts (monotone decreasing fixed-point across full graph).
  const entries = new Map<string, Facts>();
  if (nodes.has(startName)) entries.set(startName, new Set());
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of topo) {
      const node = nodes.get(name)!;
      const entry = entries.get(name);
      if (!entry) continue;
      const arms = node.kind === "guard" ? node.arms
        : node.kind === "judge" && node.routing.kind === "route" ? node.routing.arms : [];
      const exits = new Map<Target, Facts>();
      let remaining = entry;
      for (const { test, target } of arms) {
        const [taken, next] = test ? outcomes(test, remaining) : [remaining, remaining];
        exits.set(target, taken);
        remaining = next;
      }
      for (const { target } of branchTargets(node)) {
        if (target.kind !== "goto" || !nodes.has(target.name)) continue;
        const targetLocals = bindings.get(target.name);
        const raw = dropUpdatedFacts(exits.get(target) ?? entry, target.updates);
        const facts = new Set([...raw].filter(path => {
          const root = path.split(".")[0];
          if (immutableRoots.has(root)) return true;
          if (node.kind === "wait") return false;
          if (hasStore && root === "store") return true;
          return targetLocals?.has(root) ?? false;
        }));
        const prior = entries.get(target.name);
        if (!prior) {
          entries.set(target.name, facts);
          changed = true;
        } else {
          const met = intersect(prior, facts);
          if (met.size !== prior.size) {
            entries.set(target.name, met);
            changed = true;
          }
        }
      }
    }
  }
  return { entries, localBindings: bindings };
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
  const maxProbes = property(header, "max_probes")?.value as number | undefined;
  const maxResumesHeader = property(header, "max_resumes")?.value as number | undefined;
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
  positive(property(header, "max_probes"), true);
  positive(property(header, "max_resumes"), true);
  positive(property(header, "max_scan_items"), true);
  if (policy.maxScanItems !== undefined && (!Number.isSafeInteger(policy.maxScanItems) || policy.maxScanItems <= 0))
    report("JY008", "maxScanItems must be a positive safe integer", program.span);
  if (policy.maxProbes !== undefined && (!Number.isSafeInteger(policy.maxProbes) || policy.maxProbes <= 0))
    report("JY008", "maxProbes must be a positive safe integer", program.span);
  if (policy.maxResumes !== undefined && (!Number.isSafeInteger(policy.maxResumes) || policy.maxResumes <= 0))
    report("JY008", "maxResumes must be a positive safe integer", program.span);
  const maxItems = Math.min((property(header, "max_scan_items")?.value as number) ?? Infinity, policy.maxScanItems ?? Infinity);
  positive(property(header, "max_cost_usd"), false);
  if (policy.requireZeroRetention && dataCollection === "allow") {
    report("JY302", "Host policy requires data_collection: deny", property(header, "data_collection")!.span);
  }

  const estimates = new Map<string, PricingRate>();
  const estimateModels = new Set<string>();
  function setEstimate(node: string, requested: string | undefined, kind: "decisions" | "chat", span: Span) {
    const reference = kind === "decisions" ? DEFAULT_OPENROUTER_MODEL : DEFAULT_CHAT_MODEL;
    const name = requested ?? reference;
    let rate = findRate(pricing, name, kind);
    const priced = rate !== undefined;
    if (!rate) {
      const capped = maxCostUsd !== undefined || policy.maxCostUsd !== undefined;
      report(capped ? "JY403" : "JY404", capped
        ? `Cost budget requires valid ${kind} pricing for "${name}"`
        : `No valid ${kind} pricing for "${name}". Estimating with "${reference}".`, span);
      rate = DEFAULT_PRICING[reference] as Extract<PricingRate, { kind: "decisions" | "chat" }>;
    }
    estimateModels.add(priced ? name : reference);
    estimates.set(node, rate);
  }
  function setProbeEstimate(node: string, source: string, span: Span) {
    const key = `probe:${source}`;
    const rate = findRate(pricing, key, "probe");
    if (!rate) {
      const capped = maxCostUsd !== undefined || policy.maxCostUsd !== undefined;
      if (capped) report("JY403", `Cost budget requires valid probe pricing for "${key}"`, span);
      estimates.set(node, { kind: "probe", perCallUsd: 0, p95Ms: 100 });
      return;
    }
    estimates.set(node, rate);
  }

  const nodeMap = new Map(nodes.map(node => [node.name, node]));
  const fullEdges = new Map(nodes.map(node => [node.name, branchTargets(node)
    .map(({ target }) => target)
    .filter(target => target.kind === "goto")]));
  const syncEdges = new Map(nodes.map(node => [node.name, branchTargets(node)
    .filter(({ edge }) => !isRepeatingEdge(node, edge))
    .map(({ target }) => target)
    .filter(target => target.kind === "goto")]));
  const checkTarget = (target: Named) => {
    if (!nodeMap.has(target.name)) report("JY104", `Unknown target "${target.name}"`, target.span);
  };
  checkTarget(start);
  for (const targets of fullEdges.values()) targets.forEach(checkTarget);

  // Reachability over the full graph (including wait wakeup targets).
  const reachable = new Set<string>();
  function markReachable(name: string): void {
    if (!nodeMap.has(name) || reachable.has(name)) return;
    reachable.add(name);
    for (const target of fullEdges.get(name)!) markReachable(target.name);
  }
  markReachable(start.name);
  for (const node of nodes) {
    if (!reachable.has(node.name)) report("JY102", `Unreachable node "${node.name}"`, node.span);
  }

  // Synchronous cycle check (JY101) and reverse-postorder over non-repeating edges.
  const colors = new Map<string, "active" | "done">();
  const order: string[] = [];
  const stack: string[] = [];
  function dfsSync(name: string, at: Span): void {
    if (!nodeMap.has(name) || colors.get(name) === "done") return;
    if (colors.get(name) === "active") {
      report("JY101", "Cycle: " + [...stack.slice(stack.indexOf(name)), name].join(" -> "), at);
      return;
    }
    colors.set(name, "active");
    stack.push(name);
    for (const target of syncEdges.get(name)!) dfsSync(target.name, target.span);
    stack.pop();
    colors.set(name, "done");
    order.push(name);
  }
  dfsSync(start.name, start.span);
  for (const node of nodes) if (reachable.has(node.name)) dfsSync(node.name, node.span);
  for (const node of nodes) dfsSync(node.name, node.span);

  // Detect waits that sit on a cycle through their own repeating wakeup edges.
  const cyclicWaits = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== "wait") continue;
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const { edge, target } of branchTargets(node)) {
      if (target.kind === "goto" && isRepeatingEdge(node, edge) && nodeMap.has(target.name)) queue.push(target.name);
    }
    while (queue.length) {
      const cur = queue.pop()!;
      if (cur === node.name) { cyclicWaits.add(node.name); break; }
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of fullEdges.get(cur)!) if (nodeMap.has(next.name)) queue.push(next.name);
    }
  }

  const { resolve, record } = typeResolver(program.types, report);
  const input = record(program.input), output = resolve(program.output);
  if (containsMedia(output)) report("JY204", "Output cannot contain media types", program.output.span);
  const store = program.store ? record(program.store) : undefined;
  if (store) {
    if (containsMedia(store)) report("JY204", "Store cannot contain media types", program.span);
    for (const field of program.store!) {
      if (field.default === undefined)
        report("JY204", `Store field "${field.name}" requires a default`, field.span);
    }
  }
  const bindings = new Map<string, Type>();
  const selectors = program.bindings ?? [];
  uniqueNames(selectors, report);
  for (const binding of selectors) {
    if (store && binding.name === "store") report("JY201", "Binding shadows store", binding.span);
    if (binding.value.kind === "scan" && binding.name === binding.value.variable.name)
      report("JY201", "Row variable shadows its binding", binding.value.variable.span);
    bindings.set(binding.name, infer(binding.value, { input }, report));
  }

  const checkBindName = (name: string, span: Span, label: string) => {
    if (RESERVED.has(name)) report("JY006", `Reserved ${label} "${name}"`, span);
    if (bindings.has(name) || (store && name === "store"))
      report("JY201", `${label} "${name}" shadows an existing name`, span);
  };

  // Pre-resolve probe and wait event payload types for DAG-join binding meet.
  const probeTypes = new Map<string, { bind: string; returns: Type; errorBind?: string }>();
  const waitEventTypes = new Map<string, Map<string, { bind?: string; type?: Type }>>();
  for (const node of nodes) {
    if (node.kind === "probe") {
      const returns = resolve(node.returns);
      if (containsMedia(returns)) report("JY204", "Probe returns cannot contain media types", node.returns.span);
      const bind = node.bind?.name ?? node.name;
      checkBindName(bind, node.bind?.span ?? node.span, "probe binding");
      if (node.errorBind) checkBindName(node.errorBind.name, node.errorBind.span, "error binding");
      probeTypes.set(node.name, { bind, returns, errorBind: node.errorBind?.name });
    } else if (node.kind === "wait") {
      const evMap = new Map<string, { bind?: string; type?: Type }>();
      const seenEvents = new Set<string>();
      for (const ev of node.events) {
        if (seenEvents.has(ev.name)) report("JY009", `Duplicate event "${ev.name}"`, ev.span);
        seenEvents.add(ev.name);
        let type: Type | undefined;
        if (ev.type) {
          type = resolve(ev.type);
          if (containsMedia(type)) report("JY204", "Wait event payload cannot contain media types", ev.type.span);
        }
        if (ev.bind) checkBindName(ev.bind.name, ev.bind.span, "event binding");
        evMap.set(`on event ${JSON.stringify(ev.name)}`, { bind: ev.bind?.name, type });
      }
      waitEventTypes.set(node.name, evMap);
    }
  }

  const baseScope: Scope = { input, ...(store ? { store } : {}), bindings };
  function checkTargetType(target: Target, scope: Scope, known?: ReadonlySet<string>) {
    if (target.kind === "goto") {
      if (!target.updates?.length) return;
      if (!store) {
        report("JY201", '"with" requires a top-level store block', target.span);
        return;
      }
      uniqueNames(target.updates, report);
      for (const entry of target.updates) {
        const field = store.fields.find(f => f.name === entry.name);
        if (!field) {
          report("JY201", `Unknown store field "${entry.name}"`, entry.span);
          continue;
        }
        const type = infer(entry.value, scope, report, known);
        if (!isSubtype(type, field.type)) {
          const optional = isSubtype(stripNulls(type), field.type);
          report(optional ? "JY203" : "JY202",
            optional ? "Narrow or coalesce optional values before updating store" : `Store update for "${entry.name}" does not match its field type`, entry.span);
        }
      }
      return;
    }
    const type = infer(target.expr, scope, report, known);
    if (!isSubtype(type, output, true)) {
      const optional = isSubtype(stripNulls(type), output, true);
      report(optional ? "JY203" : "JY204",
        optional ? "Narrow or coalesce optional values before returning them" : "Return does not conform to output", target.span);
    }
  }

  function checkArms(arms: Arm[], scope: Scope, remaining: Facts) {
    let dead = false;
    for (const arm of arms) {
      if (dead) report("JY107", "Arm follows an unconditional when true", arm.span);
      if (!arm.test) {
        checkTargetType(arm.target, scope, remaining);
        continue;
      }
      const type = infer(arm.test, scope, report, remaining);
      if (!isSubtype(type, BOOLEAN)) {
        const optional = isSubtype(stripNulls(type), BOOLEAN);
        report(optional ? "JY203" : "JY202", "when requires a non-null boolean", arm.test.span);
      }
      const [taken, next] = outcomes(arm.test, remaining);
      checkTargetType(arm.target, scope, taken);
      remaining = next;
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

  const { entries, localBindings } = computeDataflow(
    nodeMap, start.name, order, new Set(["input", ...bindings.keys()]), Boolean(store), probeTypes, waitEventTypes,
  );
  const compiled: [string, CompiledNode][] = [];
  for (const node of nodes) {
    const known = entries.get(node.name) ?? new Set<string>();
    const locals = localBindings.get(node.name);
    const nodeScope: Scope = locals?.size ? { ...baseScope, locals } : baseScope;
    if (RESERVED.has(node.name)) report("JY006", `Reserved node name "${node.name}"`, node.span);

    if (node.kind === "leaf") checkTargetType(node.target, nodeScope, known);
    if (node.kind === "guard") checkArms(node.arms, nodeScope, known);
    if (node.kind === "leaf" || node.kind === "guard") {
      compiled.push([node.name, node]);
      continue;
    }

    if (node.kind === "probe") {
      setProbeEstimate(node.name, node.source.value, node.source.span);
      uniqueNames(node.params, report, "JY009");
      for (const item of node.params) {
        const paramType = infer(item.value, nodeScope, report, known);
        if (containsMedia(paramType)) report("JY204", "Probe params cannot contain media types", item.span);
      }
      const info = probeTypes.get(node.name)!;
      const thenLocals = new Map(locals);
      thenLocals.set(info.bind, info.returns);
      checkTargetType(node.then, { ...baseScope, locals: thenLocals }, known);
      const errLocals = new Map(locals);
      if (info.errorBind) errLocals.set(info.errorBind, PROBE_ERROR_TYPE);
      checkTargetType(node.error, errLocals.size ? { ...baseScope, locals: errLocals } : baseScope, known);
      const schema = diagnostics.some(d => d.severity === "error") ? {} : emitSchema(info.returns);
      const { bind: _b, errorBind: _eb, source: _s, returns: _r, ...probeRest } = node;
      compiled.push([node.name, {
        ...probeRest, source: node.source.value, returns: info.returns, schema,
        bind: info.bind, ...(info.errorBind ? { errorBind: info.errorBind } : {}),
      }]);
      continue;
    }

    if (node.kind === "wait") {
      if (node.afterSeconds) {
        const t = infer(node.afterSeconds.value, nodeScope, report, known);
        if (!isSubtype(t, NUMBER)) {
          const optional = isSubtype(stripNulls(t), NUMBER);
          report(optional ? "JY203" : "JY202", "after_seconds requires a non-null number", node.afterSeconds.span);
        } else if (node.afterSeconds.value.kind === "literal"
          && (typeof node.afterSeconds.value.value !== "number" || !Number.isFinite(node.afterSeconds.value.value) || node.afterSeconds.value.value <= 0)) {
          report("JY008", "after_seconds must be a positive finite number", node.afterSeconds.span);
        }
      }
      if (node.deadline) {
        const t = infer(node.deadline.value, nodeScope, report, known);
        if (!isSubtype(t, STRING)) {
          const optional = isSubtype(stripNulls(t), STRING);
          report(optional ? "JY203" : "JY202", "deadline requires a non-null string", node.deadline.span);
        }
      }
      if (Boolean(node.afterSeconds) !== Boolean(node.timer))
        report("JY108", "after_seconds and on timer must be declared together", node.span);
      if (Boolean(node.deadline) !== Boolean(node.onDeadline))
        report("JY108", "deadline and on deadline must be declared together", node.span);
      if (!node.timer && node.events.length === 0)
        report("JY108", "wait requires on timer or at least one on event", node.span);
      const cyclic = cyclicWaits.has(node.name);
      if (cyclic && !node.limit)
        report("JY108", `Cyclic wait "${node.name}" requires on limit`, node.span);

      // Post-suspension exits see only immutable input/let facts (never pre-wait burst locals or store facts).
      const postFacts = new Set([...known].filter(path => {
        const root = path.split(".")[0];
        return root === "input" || bindings.has(root);
      }));
      if (node.timer) checkTargetType(node.timer.target, baseScope, postFacts);
      if (node.onDeadline) checkTargetType(node.onDeadline.target, baseScope, postFacts);
      if (node.limit) checkTargetType(node.limit.target, baseScope, postFacts);
      checkTargetType(node.cancel.target, baseScope, postFacts);
      const evMap = waitEventTypes.get(node.name)!;
      const compiledEvents: CompiledWaitEvent[] = [];
      for (const ev of node.events) {
        const evInfo = evMap.get(`on event ${JSON.stringify(ev.name)}`);
        const evScope = evInfo?.bind && evInfo.type
          ? { ...baseScope, locals: new Map([[evInfo.bind, evInfo.type]]) }
          : baseScope;
        checkTargetType(ev.target, evScope, postFacts);
        const schema = evInfo?.type && !diagnostics.some(d => d.severity === "error")
          ? emitSchema(evInfo.type) : undefined;
        compiledEvents.push({
          name: ev.name,
          ...(evInfo?.bind ? { bind: evInfo.bind } : {}),
          ...(evInfo?.type ? { payloadType: evInfo.type } : {}),
          ...(schema ? { schema } : {}),
          target: ev.target,
          span: ev.span,
        });
      }
      compiled.push([node.name, { ...node, events: compiledEvents, cyclic }]);
      continue;
    }

    uniqueNames(node.state, report, "JY009");
    const stateTypes = node.state.map(item => infer(item.value, nodeScope, report, known));
    // Only flows that project media carry state types, so other compiled flows (and their hashes) are unchanged.
    const media = stateTypes.some(containsMedia)
      ? { stateTypes: node.state.map((item, i) => stateShape(item.value, stateTypes[i], nodeScope, known)) } : {};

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
      if (node.then || !node.returns) checkTargetType(then, { ...nodeScope, answer }, known);
      checkTargetType(node.error, nodeScope, known);
      const schema = diagnostics.some(d => d.severity === "error") ? {} : emitSchema(escalationWire(answer));
      compiled.push([node.name, { ...node, ...media, model: selected, answer, schema, then,
        maxOutputTokens: node.maxOutputTokens?.value ?? 256 }]);
      continue;
    }

    setEstimate(node.name, node.model?.value ?? model ?? policy.model, "decisions",
      node.model?.span ?? property(header, "model")?.span ?? node.span);
    uniqueNames(node.questions, report);
    checkThresholds(node.opts);
    if (node.routing.kind === "route" && node.routing.uncertainAfter !== undefined && !node.error)
      report("JY106", "An ordered on uncertain requires on error", node.span);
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
      if (bindings.has(q.name) || locals?.has(q.name) || (store && q.name === "store"))
        report("JY201", "Question shadows a binding", q.span);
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

    const scope: Scope = { ...nodeScope, questions: qTypes };
    if (node.error) checkTargetType(node.error, nodeScope, known);
    if (node.uncertain) checkTargetType(node.uncertain, nodeScope, known);
    if (node.routing.kind === "route") checkArms(node.routing.arms, scope, known);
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
      for (const item of branches) checkTargetType(item.value, scope, known);
    }
    compiled.push([node.name, { ...node, ...media, model: node.model?.value ?? model, questions }]);
  }

  const resumeCap = Math.min(maxResumesHeader ?? Infinity, policy.maxResumes ?? Infinity);
  if (cyclicWaits.size > 0 && !Number.isFinite(resumeCap))
    report("JY407", "Cyclic wait requires max_resumes or maxResumes", program.span);

  if (diagnostics.some(d => d.severity === "error")) return { diagnostics, flow: null };
  const compiledNodes = Object.fromEntries(compiled);
  const hasProbes = nodes.some(n => n.kind === "probe");
  const waitNodes = nodes.filter(n => n.kind === "wait");
  const hasWaits = waitNodes.length > 0;

  // Count every syntactic site at a node, even when short-circuiting can skip it.
  const paths = new Set<string>();
  function scans(expr: Expr): number {
    let count = 0;
    visitExpr(expr, e => {
      if (e.kind !== "scan") return;
      paths.add(pathOf(e.source)!.slice("input.".length));
      count++;
    });
    return count;
  }
  for (const binding of selectors) scans(binding.value);

  // Per-node local cost vector: [judge, escalate, probe, totalModelCalls, costUsd, latencyMs, resumes, scanSites]
  const localCost = new Map<string, number[]>();
  for (const name of order) {
    const node = compiledNodes[name];
    const bound = nodeBound(node, maxStateTokens, estimates.get(name));
    let sites = 0;
    if (node.kind === "judge" || node.kind === "escalate")
      for (const item of node.state) sites += scans(item.value);
    if (node.kind === "probe")
      for (const item of node.params) sites += scans(item.value);
    if (node.kind === "wait") {
      if (node.afterSeconds) sites += scans(node.afterSeconds.value);
      if (node.deadline) sites += scans(node.deadline.value);
    }
    const arms = node.kind === "guard" ? node.arms :
      node.kind === "judge" && node.routing.kind === "route" ? node.routing.arms : [];
    for (const arm of arms) if (arm.test) sites += scans(arm.test);
    for (const { target } of branchTargets(node)) {
      if (target.kind === "return") sites += scans(target.expr);
      else if (target.updates) for (const u of target.updates) sites += scans(u.value);
    }
    bound.push(sites);
    localCost.set(name, bound);
  }

  // Exact DP over remaining resumes for R <= 1024; sound burst upper bound for larger R.
  const maxLayer = cyclicWaits.size > 0 ? resumeCap : waitNodes.length;
  let totals: number[];
  if (maxLayer <= 1024) {
    let prev = new Map<string, number[]>();
    for (let r = 0; r <= maxLayer; r++) {
      const cur = new Map<string, number[]>();
      for (const name of order) {
        const node = compiledNodes[name];
        const base = localCost.get(name)!;
        const children = base.map(() => 0);
        for (const { edge, target } of branchTargets(node)) {
          const repeating = isRepeatingEdge(node, edge);
          if (target.kind !== "goto") {
            if (repeating && r > 0) children[6] = Math.max(children[6], 1);
            continue;
          }
          if (repeating) {
            if (r === 0) continue;
            const child = prev.get(target.name)!;
            child.forEach((v, i) => {
              const adjusted = i === 6 ? v + 1 : v;
              children[i] = Math.max(children[i], adjusted);
            });
          } else {
            const child = cur.get(target.name)!;
            child.forEach((v, i) => { children[i] = Math.max(children[i], v); });
          }
        }
        cur.set(name, base.map((v, i) => v + children[i]));
      }
      prev = cur;
    }
    totals = prev.get(start.name)!;
  } else {
    // Sound O(|V|+|E|) upper bound: initial burst + R * max wakeup burst.
    const burst = new Map<string, number[]>();
    for (const name of order) {
      const node = compiledNodes[name];
      const base = localCost.get(name)!;
      const children = base.map(() => 0);
      for (const { edge, target } of branchTargets(node)) {
        if (target.kind !== "goto" || isRepeatingEdge(node, edge)) continue;
        burst.get(target.name)!.forEach((v, i) => { children[i] = Math.max(children[i], v); });
      }
      burst.set(name, base.map((v, i) => v + children[i]));
    }
    const maxWake = localCost.get(start.name)!.map(() => 0);
    for (const node of waitNodes) {
      for (const { edge, target } of branchTargets(node)) {
        if (target.kind === "goto" && isRepeatingEdge(node, edge)) {
          burst.get(target.name)!.forEach((v, i) => { maxWake[i] = Math.max(maxWake[i], v); });
        }
      }
    }
    const initial = burst.get(start.name)!;
    totals = initial.map((v, i) => i === 6 ? maxLayer : v + maxLayer * maxWake[i]);
  }

  const [maxJudgeCalls, maxEscalateCalls, maxProbeCalls, maxTotalCalls, worstCaseCostUsd, worstCaseLatencyMs, maxResumes, sites] = totals;
  const visits = (sites + selectors.length) * maxItems;
  if (paths.size && !Number.isSafeInteger(visits))
    report("JY405", "Scans require max_scan_items or maxScanItems with a safe total visit bound", program.span);
  const callCap = Math.min(maxCalls ?? Infinity, policy.maxCalls ?? Infinity);
  const probeCap = Math.min(maxProbes ?? Infinity, policy.maxProbes ?? Infinity);
  const costCap = Math.min(maxCostUsd ?? Infinity, policy.maxCostUsd ?? Infinity);
  if (maxTotalCalls > callCap)
    report("JY401", `Worst path needs ${maxTotalCalls} calls, budget is ${callCap}`, property(header, "max_calls")?.span ?? program.span);
  if (maxProbeCalls > probeCap)
    report("JY406", `Worst path needs ${maxProbeCalls} probes, budget is ${probeCap}`, property(header, "max_probes")?.span ?? program.span);
  if (maxResumes > resumeCap)
    report("JY407", `Worst path needs ${maxResumes} resumes, budget is ${resumeCap}`, property(header, "max_resumes")?.span ?? program.span);
  if (worstCaseCostUsd > costCap)
    report("JY402", `Estimated cost of the worst path is $${worstCaseCostUsd.toPrecision(8)}, budget is $${costCap}`, property(header, "max_cost_usd")?.span ?? program.span);

  const staticAnalysis: StaticAnalysis = {
    ...(paths.size ? { maxPredicateVisits: visits } : {}),
    ...(hasProbes ? { maxProbeCalls } : {}),
    ...(hasWaits ? { maxResumes } : {}),
    maxJudgeCalls, maxEscalateCalls, maxTotalCalls, worstCaseCostUsd, worstCaseLatencyMs,
    estimateModels: [...estimateModels], nodeCount: nodes.length,
  };
  const flow: CompiledFlow = {
    name: program.name, version: program.version, start: start.name,
    nodes: compiledNodes, input, ...(store ? { store } : {}), output, dataCollection, maxStateTokens, staticAnalysis,
    ...(maxCostUsd !== undefined || policy.maxCostUsd !== undefined ? {
      pricedModels: { judge: policy.model ?? DEFAULT_OPENROUTER_MODEL, escalate: policy.escalationModel ?? DEFAULT_CHAT_MODEL },
    } : {}),
    ...(paths.size ? { scans: { paths: [...paths], maxItems } } : {}),
    ...(hasWaits && Number.isFinite(resumeCap) ? { maxResumes: resumeCap } : {}),
    ...(selectors.length ? { bindings: selectors } : {}),
  };
  return { diagnostics, flow: diagnostics.some(d => d.severity === "error") ? null : deepFreeze(flow) };
}

function nodeBound(node: CompiledNode, maxStateTokens: number, rate?: PricingRate): number[] {
  // [judge, escalate, probe, totalModelCalls, costUsd, latencyMs, resumes]
  if (node.kind === "guard" || node.kind === "leaf") return [0, 0, 0, 0, 0, 1, 0];
  if (node.kind === "wait") return [0, 0, 0, 0, 0, 0, 0];
  if (!rate) throw new Error("Missing estimate");
  if (node.kind === "probe") {
    if (rate.kind !== "probe") throw new Error("Missing probe estimate");
    return [0, 0, 1, 0, rate.perCallUsd, rate.p95Ms ?? 100, 0];
  }
  if (rate.kind === "probe") throw new Error("Missing model estimate");
  if (node.kind === "escalate") {
    const input = maxStateTokens + tokenEstimate(node.ask.value + JSON.stringify(node.schema));
    return [0, 1, 0, 1, (input * rate.inputPerM + node.maxOutputTokens * rate.outputPerM) / 1e6, rate.p95Ms, 0];
  }
  const questions = JSON.stringify(Object.fromEntries(node.questions.map(q => [q.name, q.spec])));
  return [1, 0, 0, 1, (maxStateTokens + tokenEstimate(questions)) * rate.inputPerM / 1e6, rate.p95Ms, 0];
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

function isCompatibleRecord(baseType: Type, candidateType: Type): boolean {
  if (baseType.kind !== "record" || candidateType.kind !== "record") {
    return isSubtype(baseType, candidateType, false);
  }
  const canOmit = (field: ResolvedField) => field.default !== undefined || hasNull(field.type);
  const defaultsByName = new Map(baseType.fields.map(field => [field.name, field]));
  return candidateType.fields.every(field => {
    const base = defaultsByName.get(field.name);
    if (!base) return canOmit(field);
    return isSubtype(base.type, field.type, false) && (!canOmit(base) || canOmit(field));
  });
}

/** Whether `candidate` can safely replace `codeDefault` for callers built against `codeDefault`.
 * Top-level inputs are width-contravariant (extra caller fields are ignored at runtime, and new
 * candidate fields are allowed when optional or defaulted); nested records and outputs use strict
 * subtyping (`isSubtype(..., false)`). */
export function isCompatibleOverride(codeDefault: CompiledFlow, candidate: CompiledFlow): boolean {
  if (!isSubtype(candidate.output, codeDefault.output, false)) return false;
  return isCompatibleRecord(codeDefault.input, candidate.input);
}

export interface ResumeCompatibility {
  ok: boolean;
  reasons: string[];
}

/** Whether `newFlow` can safely resume durable checkpoints suspended by `oldFlow`. */
export function isResumeCompatible(oldFlow: CompiledFlow, newFlow: CompiledFlow): ResumeCompatibility {
  const reasons: string[] = [];
  if (oldFlow.name !== newFlow.name)
    reasons.push(`Flow name changed from "${oldFlow.name}" to "${newFlow.name}"`);
  if (!isCompatibleRecord(oldFlow.input, newFlow.input))
    reasons.push("Input schema is not backwards-compatible");
  const oldStore: Type = oldFlow.store ?? { kind: "record", fields: [] };
  const newStore: Type = newFlow.store ?? { kind: "record", fields: [] };
  if (!isCompatibleRecord(oldStore, newStore))
    reasons.push("Store schema is not backwards-compatible");
  if (!isSubtype(newFlow.output, oldFlow.output, false))
    reasons.push("Output schema is not a subtype of the prior flow's output");
  for (const node of Object.values(oldFlow.nodes)) {
    if (node.kind !== "wait") continue;
    const next = newFlow.nodes[node.name];
    if (!next || next.kind !== "wait") {
      reasons.push(`Wait node "${node.name}" was removed or changed kind`);
      continue;
    }
    if (node.timer && !next.timer)
      reasons.push(`Wait node "${node.name}" removed on timer`);
    if (node.onDeadline && !next.onDeadline)
      reasons.push(`Wait node "${node.name}" removed on deadline`);
    for (const ev of node.events) {
      const nextEv = next.events.find(candidate => candidate.name === ev.name);
      if (!nextEv) {
        reasons.push(`Wait node "${node.name}" removed event "${ev.name}"`);
        continue;
      }
      if (ev.payloadType && !nextEv.payloadType) continue; // dropping a payload requirement is safe
      if (!ev.payloadType && nextEv.payloadType) {
        reasons.push(`Wait node "${node.name}" event "${ev.name}" now requires a payload`);
      } else if (ev.payloadType && nextEv.payloadType && !isSubtype(ev.payloadType, nextEv.payloadType, false)) {
        reasons.push(`Wait node "${node.name}" event "${ev.name}" payload type is not backwards-compatible`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}
