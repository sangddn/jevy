//! Static checker: names, graph soundness, types, data minimization, fail-closed judgments,
//! and worst-case call, cost, and latency budgets. Diagnostics appear in the reference order.

use crate::ast::*;
use crate::diagnostics::{Diagnostic, Reporter, Span};
use crate::expr::indexmap_lite::IndexMap;
use crate::expr::{infer, outcomes, state_shape, visit_expr, Known, QuestionType, Scope};
use crate::json::{get, num, number_to_string, object, quote, stringify, to_precision, token_estimate};
use crate::normalize::QuestionSpec;
use crate::parser::parse_flow;
use crate::pricing::*;
use crate::types::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const PROBE_ERROR_CODES: [&str; 8] = [
    "source_error", "timeout", "rate_limited", "network",
    "bad_json", "schema_violation", "unsupported", "aborted",
];

fn probe_error_type() -> Ty {
    let code = union(PROBE_ERROR_CODES.iter().map(|c| literal_type(&Scalar::Str((*c).into()))).collect());
    Arc::new(Type::Record(vec![
        ResolvedField { name: "code".into(), ty: code, default: None },
        ResolvedField { name: "retryable".into(), ty: boolean(), default: None },
    ]))
}

fn types_equal(a: &Ty, b: &Ty) -> bool {
    is_subtype(a, b, false) && is_subtype(b, a, false)
}

#[derive(Clone, Debug, PartialEq)]
pub struct StaticAnalysis {
    pub max_predicate_visits: Option<f64>,
    pub max_probe_calls: Option<f64>,
    pub max_resumes: Option<f64>,
    pub max_judge_calls: f64,
    pub max_escalate_calls: f64,
    pub max_total_calls: f64,
    /// Estimated USD for the most expensive path, from reference pricing and token estimates.
    pub worst_case_cost_usd: f64,
    /// Longest path under reference latencies, not a measured or guaranteed bound.
    pub worst_case_latency_ms: f64,
    pub estimate_models: Vec<String>,
    pub node_count: usize,
}

impl StaticAnalysis {
    pub fn to_json(&self) -> Value {
        let mut result = object([
            ("maxJudgeCalls", num(self.max_judge_calls)),
            ("maxEscalateCalls", num(self.max_escalate_calls)),
            ("maxTotalCalls", num(self.max_total_calls)),
            ("worstCaseCostUsd", num(self.worst_case_cost_usd)),
            ("worstCaseLatencyMs", num(self.worst_case_latency_ms)),
            ("estimateModels", self.estimate_models.iter().map(|m| Value::from(m.clone())).collect()),
            ("nodeCount", Value::from(self.node_count)),
        ]);
        if let Some(visits) = self.max_predicate_visits {
            result["maxPredicateVisits"] = num(visits);
        }
        if let Some(probes) = self.max_probe_calls {
            result["maxProbeCalls"] = num(probes);
        }
        if let Some(resumes) = self.max_resumes {
            result["maxResumes"] = num(resumes);
        }
        result
    }
}

/// Host policy layered over the flow header.
#[derive(Clone, Debug, Default)]
pub struct CompilePolicy {
    pub require_zero_retention: bool,
    pub max_calls: Option<f64>,
    pub max_probes: Option<f64>,
    pub max_resumes: Option<f64>,
    pub max_scan_items: Option<f64>,
    pub max_cost_usd: Option<f64>,
    /// Merged over the default reference pricing.
    pub pricing: PricingTable,
    /// Estimate unbound judgment nodes with this model. Binds requests when a USD cap is set.
    pub model: Option<String>,
    /// Estimate unbound escalation nodes with this model.
    pub escalation_model: Option<String>,
}

impl CompilePolicy {
    /// Reads `{ requireZeroRetention?, maxCalls?, maxProbes?, maxResumes?, maxScanItems?, maxCostUsd?, pricing?, model?, escalationModel? }`.
    pub fn from_json(value: &Value) -> Self {
        let pricing = get(value, "pricing")
            .and_then(Value::as_object)
            .map(|table| table.iter().map(|(model, rate)| (model.clone(), PricingRate::from_json(rate))).collect())
            .unwrap_or_default();
        CompilePolicy {
            require_zero_retention: get(value, "requireZeroRetention").and_then(Value::as_bool).unwrap_or(false),
            max_scan_items: get(value, "maxScanItems").map(|v| v.as_f64().unwrap_or(f64::NAN)),
            max_calls: get(value, "maxCalls").and_then(Value::as_f64),
            max_probes: get(value, "maxProbes").map(|v| v.as_f64().unwrap_or(f64::NAN)),
            max_resumes: get(value, "maxResumes").map(|v| v.as_f64().unwrap_or(f64::NAN)),
            max_cost_usd: get(value, "maxCostUsd").and_then(Value::as_f64),
            pricing,
            model: get(value, "model").and_then(Value::as_str).map(str::to_owned),
            escalation_model: get(value, "escalationModel").and_then(Value::as_str).map(str::to_owned),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct CompiledWaitEvent {
    pub name: String,
    pub bind: Option<String>,
    pub payload_type: Option<Ty>,
    pub schema: Option<Value>,
    pub target: Target,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CompiledQuestion {
    pub name: String,
    pub spec: QuestionSpec,
    pub min_confidence: Option<f64>,
    pub min_margin: Option<f64>,
    pub default: Option<Scalar>,
}

#[derive(Clone, Debug)]
pub enum CompiledNode {
    Guard {
        arms: Vec<Arm>,
    },
    Leaf {
        target: Target,
    },
    Judge {
        model: Option<String>,
        state: Vec<Entry<Expr>>,
        /// Media shape of each state entry, used to locate media values at runtime.
        state_types: Vec<StateShape>,
        questions: Vec<CompiledQuestion>,
        uncertain: Option<Target>,
        error: Option<Target>,
        routing: Routing,
    },
    Escalate {
        model: Option<String>,
        state: Vec<Entry<Expr>>,
        state_types: Vec<StateShape>,
        ask: String,
        answer: Ty,
        schema: Value,
        max_output_tokens: f64,
        then: Target,
        error: Target,
    },
    Probe {
        source: String,
        params: Vec<Entry<Expr>>,
        returns: Ty,
        schema: Value,
        bind: String,
        error_bind: Option<String>,
        error: Target,
        then: Target,
    },
    Wait {
        after_seconds: Option<Expr>,
        deadline: Option<Expr>,
        timer: Option<Target>,
        events: Vec<CompiledWaitEvent>,
        on_deadline: Option<Target>,
        limit: Option<Target>,
        cancel: Target,
        cyclic: bool,
    },
}

impl CompiledNode {
    pub fn kind(&self) -> &'static str {
        match self {
            CompiledNode::Guard { .. } => "guard",
            CompiledNode::Leaf { .. } => "leaf",
            CompiledNode::Judge { .. } => "judge",
            CompiledNode::Escalate { .. } => "escalate",
            CompiledNode::Probe { .. } => "probe",
            CompiledNode::Wait { .. } => "wait",
        }
    }
}

/// A checked flow, ready to execute.
#[derive(Clone, Debug)]
pub struct CompiledFlow {
    pub name: String,
    pub version: String,
    pub start: String,
    pub nodes: IndexMap<CompiledNode>,
    /// Fallback judge and escalation routes for USD-capped flows.
    pub priced_models: Option<(String, String)>,
    pub bindings: Vec<Entry<Expr>>,
    pub scan_paths: Vec<String>,
    pub max_scan_items: f64,
    pub max_resumes: Option<u64>,
    pub input: Ty,
    pub store: Option<Ty>,
    pub output: Ty,
    /// `"deny"` unless the header says `data_collection: allow`.
    pub data_collection: String,
    pub max_state_tokens: f64,
    pub static_analysis: StaticAnalysis,
}

/// All `(edge_name, target, repeating)` of a parsed node, in branch order.
fn branch_edges(node: &Node) -> Vec<(String, &Target, bool)> {
    let mut out = Vec::new();
    match &node.kind {
        NodeKind::Leaf { target } => out.push(("return".into(), target, false)),
        NodeKind::Guard { arms } => {
            for (i, arm) in arms.iter().enumerate() {
                let edge = if arm.test.is_some() { format!("when {}", i + 1) } else { "else".into() };
                out.push((edge, &arm.target, false));
            }
        }
        NodeKind::Probe { then, error, .. } => {
            out.push(("then".into(), then, false));
            out.push(("on error".into(), error, false));
        }
        NodeKind::Wait { timer, events, on_deadline, limit, cancel, .. } => {
            if let Some(t) = timer {
                out.push(("on timer".into(), &t.target, true));
            }
            for ev in events {
                out.push((format!("on event {}", quote(&ev.name)), &ev.target, true));
            }
            if let Some(d) = on_deadline {
                out.push(("on deadline".into(), &d.target, false));
            }
            if let Some(l) = limit {
                out.push(("on limit".into(), &l.target, false));
            }
            out.push(("on cancel".into(), &cancel.target, false));
        }
        NodeKind::Escalate { then, error, .. } => {
            if let Some(t) = then {
                out.push(("then".into(), t, false));
            }
            out.push(("on error".into(), error, false));
        }
        NodeKind::Judge { uncertain, error, routing, .. } => {
            if !matches!(routing, Routing::Route { uncertain_after: Some(_), .. }) {
                if let Some(u) = uncertain {
                    out.push(("on uncertain".into(), u, false));
                }
            }
            if let Some(e) = error {
                out.push(("on error".into(), e, false));
            }
            match routing {
                Routing::Match { branches, .. } => {
                    for b in branches {
                        out.push((b.name.clone(), &b.value, false));
                    }
                }
                Routing::Route { arms, uncertain_after } => {
                    for (i, arm) in arms.iter().enumerate() {
                        if *uncertain_after == Some(i) {
                            if let Some(u) = uncertain {
                                out.push(("on uncertain".into(), u, false));
                            }
                        }
                        let edge = if arm.test.is_some() { format!("when {}", i + 1) } else { "else".into() };
                        out.push((edge, &arm.target, false));
                    }
                }
            }
        }
    }
    out
}

fn goto_targets(node: &Node, sync_only: bool) -> Vec<Named> {
    branch_edges(node)
        .into_iter()
        .filter(|(_, _, repeating)| !sync_only || !*repeating)
        .filter_map(|(_, t, _)| t.goto_name().map(|name| Named { name: name.to_owned(), span: t.span }))
        .collect()
}

fn meet_bindings(map: &mut HashMap<String, IndexMap<Ty>>, target: &str, incoming: &IndexMap<Ty>) {
    match map.get_mut(target) {
        None => {
            map.insert(target.to_owned(), incoming.clone());
        }
        Some(prior) => {
            let keep: Vec<String> = prior
                .iter()
                .filter(|(k, t)| incoming.get(k).is_some_and(|other| types_equal(t, other)))
                .map(|(k, _)| k.clone())
                .collect();
            let mut next = IndexMap::new();
            for k in keep {
                if let Some(t) = prior.get(&k) {
                    next.insert(k, t.clone());
                }
            }
            *prior = next;
        }
    }
}

fn drop_updated_facts(facts: &Known, updates: &[Entry<Expr>]) -> Known {
    if updates.is_empty() {
        return facts.clone();
    }
    let prefixes: Vec<String> = updates.iter().map(|u| format!("store.{}", u.name)).collect();
    facts
        .iter()
        .filter(|path| !prefixes.iter().any(|p| *path == p || path.starts_with(&format!("{p}."))))
        .cloned()
        .collect()
}

struct ProbeInfo {
    bind: String,
    returns: Ty,
    error_bind: Option<String>,
}

fn compute_dataflow(
    nodes: &IndexMap<&Node>,
    start_name: &str,
    sync_order: &[String],
    immutable_roots: &Known,
    has_store: bool,
    probe_types: &HashMap<String, ProbeInfo>,
    wait_event_types: &HashMap<String, HashMap<String, (Option<String>, Option<Ty>)>>,
) -> (HashMap<String, Known>, HashMap<String, IndexMap<Ty>>) {
    // 1. Burst-local bindings (single-pass DAG meet because all wait exits start fresh).
    let mut local_bindings: HashMap<String, IndexMap<Ty>> = HashMap::new();
    if nodes.contains_key(start_name) {
        local_bindings.insert(start_name.to_owned(), IndexMap::new());
    }
    for (name, node) in nodes.iter() {
        if !matches!(node.kind, NodeKind::Wait { .. }) {
            continue;
        }
        let ev_map = wait_event_types.get(name);
        for (edge, target, _) in branch_edges(node) {
            let Some(next) = target.goto_name() else { continue };
            if !nodes.contains_key(next) {
                continue;
            }
            let mut fresh = IndexMap::new();
            if edge.starts_with("on event ") {
                if let Some((Some(b), Some(t))) = ev_map.and_then(|m| m.get(&edge)) {
                    fresh.insert(b.clone(), t.clone());
                }
            }
            meet_bindings(&mut local_bindings, next, &fresh);
        }
    }
    for name in sync_order.iter().rev() {
        let node = nodes.get(name).expect("node exists");
        if matches!(node.kind, NodeKind::Wait { .. }) {
            continue;
        }
        let Some(base) = local_bindings.get(name).cloned() else { continue };
        for (edge, target, _) in branch_edges(node) {
            let Some(next) = target.goto_name() else { continue };
            if !nodes.contains_key(next) {
                continue;
            }
            let mut out = base.clone();
            if matches!(node.kind, NodeKind::Probe { .. }) {
                let info = &probe_types[name];
                if edge == "then" {
                    out.insert(info.bind.clone(), info.returns.clone());
                } else if edge == "on error" {
                    if let Some(eb) = &info.error_bind {
                        out.insert(eb.clone(), probe_error_type());
                    }
                }
            }
            meet_bindings(&mut local_bindings, next, &out);
        }
    }

    // 2. Non-null facts (monotone decreasing fixed-point across full graph).
    let mut entries: HashMap<String, Known> = HashMap::new();
    if nodes.contains_key(start_name) {
        entries.insert(start_name.to_owned(), Known::new());
    }
    let mut changed = true;
    while changed {
        changed = false;
        for name in sync_order.iter().rev() {
            let Some(entry) = entries.get(name).cloned() else { continue };
            let node = nodes.get(name).expect("node exists");
            let is_wait = matches!(node.kind, NodeKind::Wait { .. });
            let mut send = |target: &Target, facts: &Known, changed: &mut bool| {
                let Some(next) = target.goto_name() else { return };
                if !nodes.contains_key(next) {
                    return;
                }
                let target_locals = local_bindings.get(next);
                let raw = drop_updated_facts(facts, target.goto_updates());
                let kept: Known = raw
                    .into_iter()
                    .filter(|p| {
                        let root = p.split('.').next().unwrap_or_default();
                        if immutable_roots.contains(root) {
                            return true;
                        }
                        if is_wait {
                            return false;
                        }
                        if has_store && root == "store" {
                            return true;
                        }
                        target_locals.is_some_and(|l| l.contains_key(root))
                    })
                    .collect();
                match entries.get_mut(next) {
                    None => {
                        entries.insert(next.to_owned(), kept);
                        *changed = true;
                    }
                    Some(prev) => {
                        let before = prev.len();
                        prev.retain(|p| kept.contains(p));
                        if prev.len() != before {
                            *changed = true;
                        }
                    }
                }
            };
            let arms = match &node.kind {
                NodeKind::Guard { arms } => Some(arms),
                NodeKind::Judge { error, uncertain, routing, .. } => {
                    for t in error.iter().chain(uncertain) {
                        send(t, &entry, &mut changed);
                    }
                    match routing {
                        Routing::Route { arms, .. } => Some(arms),
                        Routing::Match { branches, .. } => {
                            for b in branches {
                                send(&b.value, &entry, &mut changed);
                            }
                            None
                        }
                    }
                }
                _ => {
                    for (_, t, _) in branch_edges(node) {
                        send(t, &entry, &mut changed);
                    }
                    None
                }
            };
            if let Some(arms) = arms {
                let mut remaining = entry;
                for arm in arms {
                    if let Some(test) = &arm.test {
                        let (taken, next) = outcomes(test, &remaining);
                        send(&arm.target, &taken, &mut changed);
                        remaining = next;
                    } else {
                        send(&arm.target, &remaining, &mut changed);
                    }
                }
            }
        }
    }
    (entries, local_bindings)
}

fn property<'a, T>(entries: &'a [Entry<T>], name: &str) -> Option<&'a Entry<T>> {
    entries.iter().find(|e| e.name == name)
}

fn question_spec(q: &Question) -> QuestionSpec {
    let instructions = q.ask.value.clone();
    match &q.kind {
        QuestionKind::Choice { options } => {
            let mut criteria: Vec<(String, String)> = Vec::new();
            for option in options {
                match criteria.iter_mut().find(|(k, _)| *k == option.name) {
                    Some(entry) => entry.1 = option.value.clone(),
                    None => criteria.push((option.name.clone(), option.value.clone())),
                }
            }
            QuestionSpec::Choice { instructions, criteria }
        }
        QuestionKind::Score { levels } => {
            QuestionSpec::Score { instructions, criteria: levels.iter().map(|l| l.value.clone()).collect() }
        }
        QuestionKind::Bool { yes, no } => QuestionSpec::Bool {
            instructions,
            criteria: yes.as_ref().zip(no.as_ref()).map(|(y, n)| (y.value.clone(), n.value.clone())),
        },
    }
}

fn portable_question_key(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

struct Inspector<'p> {
    policy: &'p CompilePolicy,
    reporter: Reporter,
    max_cost_usd: Option<f64>,
    pricing: PricingTable,
    estimates: HashMap<String, PricingRate>,
    estimate_models: Vec<String>,
}

impl<'p> Inspector<'p> {
    fn report(&mut self, code: &str, message: impl Into<String>, span: Span) {
        self.reporter.report(code, message, span);
    }

    fn positive(&mut self, entry: Option<&Entry<HeaderValue>>, integer: bool) {
        let Some(entry) = entry else { return };
        let ok = match entry.value {
            HeaderValue::Num(n) => n.is_finite() && n > 0.0 && (!integer || (n.fract() == 0.0 && n <= 9_007_199_254_740_991.0)),
            HeaderValue::Str(_) => false,
        };
        if !ok {
            let what = if integer { "safe integer" } else { "number" };
            self.report("JY008", format!("{} must be a positive {what}", entry.name), entry.span);
        }
    }

    fn set_estimate(&mut self, node: &str, requested: Option<String>, kind: RateKind, span: Span) {
        let reference = match kind {
            RateKind::Decisions => DEFAULT_OPENROUTER_MODEL,
            RateKind::Chat => DEFAULT_CHAT_MODEL,
            RateKind::Probe => unreachable!("use set_probe_estimate"),
        };
        let name = requested.unwrap_or_else(|| reference.to_owned());
        let mut rate = find_rate(&self.pricing, &name, kind);
        let priced = rate.is_some();
        if rate.is_none() {
            let capped = self.max_cost_usd.is_some() || self.policy.max_cost_usd.is_some();
            let kind = kind.as_str();
            if capped {
                self.report("JY403", format!("Cost budget requires valid {kind} pricing for \"{name}\""), span);
            } else {
                self.report("JY404", format!("No valid {kind} pricing for \"{name}\". Estimating with \"{reference}\"."), span);
            }
            rate = lookup(&default_pricing(), reference).cloned();
        }
        let model = if priced { name } else { reference.to_owned() };
        if !self.estimate_models.contains(&model) {
            self.estimate_models.push(model);
        }
        self.estimates.insert(node.to_owned(), rate.expect("reference models are priced"));
    }

    fn set_probe_estimate(&mut self, node: &str, source: &str, span: Span) {
        let key = format!("probe:{source}");
        if let Some(rate) = find_rate(&self.pricing, &key, RateKind::Probe) {
            self.estimates.insert(node.to_owned(), rate);
            return;
        }
        let capped = self.max_cost_usd.is_some() || self.policy.max_cost_usd.is_some();
        if capped {
            self.report("JY403", format!("Cost budget requires valid probe pricing for \"{key}\""), span);
        }
        self.estimates.insert(node.to_owned(), PricingRate::probe(0.0, 100.0));
    }

    fn check_target_type(&mut self, target: &Target, scope: &Scope, output: &Ty, known: &Known) {
        match &target.kind {
            TargetKind::Goto { updates, .. } => {
                if updates.is_empty() {
                    return;
                }
                let Some(store_ty) = &scope.store else {
                    self.report("JY201", "\"with\" requires a top-level store block", target.span);
                    return;
                };
                let Type::Record(fields) = &**store_ty else { return };
                unique_names(updates.iter().map(|u| (u.name.as_str(), u.span)), &mut self.reporter, "JY004");
                for entry in updates {
                    let Some(field) = fields.iter().find(|f| f.name == entry.name) else {
                        self.report("JY201", format!("Unknown store field \"{}\"", entry.name), entry.span);
                        continue;
                    };
                    let ty = infer(&entry.value, scope, &mut self.reporter, known);
                    if !is_subtype(&ty, &field.ty, false) {
                        if is_subtype(&strip_nulls(&ty), &field.ty, false) {
                            self.report("JY203", "Narrow or coalesce optional values before updating store", entry.span);
                        } else {
                            self.report("JY202", format!("Store update for \"{}\" does not match its field type", entry.name), entry.span);
                        }
                    }
                }
            }
            TargetKind::Return(expr) => {
                let ty = infer(expr, scope, &mut self.reporter, known);
                if !is_subtype(&ty, output, true) {
                    if is_subtype(&strip_nulls(&ty), output, true) {
                        self.report("JY203", "Narrow or coalesce optional values before returning them", target.span);
                    } else {
                        self.report("JY204", "Return does not conform to output", target.span);
                    }
                }
            }
        }
    }

    fn check_arms(&mut self, arms: &[Arm], scope: &Scope, output: &Ty, entry: &Known) {
        let mut remaining = entry.clone();
        let mut dead = false;
        for arm in arms {
            if dead {
                self.report("JY107", "Arm follows an unconditional when true", arm.span);
            }
            let Some(test) = &arm.test else {
                self.check_target_type(&arm.target, scope, output, &remaining);
                continue;
            };
            let ty = infer(test, scope, &mut self.reporter, &remaining);
            if !is_subtype(&ty, &boolean(), false) {
                let optional = is_subtype(&strip_nulls(&ty), &boolean(), false);
                self.report(if optional { "JY203" } else { "JY202" }, "when requires a non-null boolean", test.span);
            }
            let (known, next) = outcomes(test, &remaining);
            remaining = next;
            self.check_target_type(&arm.target, scope, output, &known);
            dead |= matches!(test.kind, ExprKind::Literal(Scalar::Bool(true)));
        }
    }

    fn check_thresholds<T>(&mut self, entries: &[Entry<T>], value: impl Fn(&T) -> Option<f64>) {
        crate::types::unique_names(entries.iter().map(|e| (e.name.as_str(), e.span)), &mut self.reporter, "JY004");
        for entry in entries {
            if entry.name == "default" {
                continue;
            }
            if !value(&entry.value).is_some_and(|n| (0.0..=1.0).contains(&n)) {
                self.report("JY008", format!("{} must be between 0 and 1", entry.name), entry.span);
            }
        }
    }

    fn lint_prompt(&mut self, entry: &Entry<String>) {
        if entry.value.contains("${") || entry.value.contains("{{") {
            self.report("JY501", "Prompt strings are literal and never interpolate", entry.span);
        }
    }
}

fn header_str<'a>(header: &'a [Entry<HeaderValue>], name: &str) -> Option<&'a str> {
    property(header, name).and_then(|e| match &e.value {
        HeaderValue::Str(s) => Some(s.as_str()),
        HeaderValue::Num(_) => None,
    })
}

fn header_num(header: &[Entry<HeaderValue>], name: &str) -> Option<f64> {
    property(header, name).and_then(|e| match e.value {
        HeaderValue::Num(n) => Some(n),
        HeaderValue::Str(_) => None,
    })
}

enum Failure {
    /// The reference throws a non-syntax error and reports `Unable to compile flow`.
    Internal,
}

fn inspect(program: &Program, policy: &CompilePolicy) -> Result<(Vec<Diagnostic>, Option<CompiledFlow>), Failure> {
    let header = &program.header;
    let mut pricing = default_pricing();
    merge(&mut pricing, policy.pricing.iter().cloned());
    let mut ins = Inspector {
        policy,
        reporter: Reporter::default(),
        max_cost_usd: header_num(header, "max_cost_usd"),
        pricing,
        estimates: HashMap::new(),
        estimate_models: Vec::new(),
    };
    unique_names(header.iter().map(|e| (e.name.as_str(), e.span)), &mut ins.reporter, "JY004");
    unique_names(program.nodes.iter().map(|n| (n.name.as_str(), n.span)), &mut ins.reporter, "JY004");
    let model = header_str(header, "model").map(str::to_owned);
    let escalate_model = header_str(header, "escalate_model").map(str::to_owned);
    let data_collection = if header_str(header, "data_collection") == Some("allow") { "allow" } else { "deny" };
    let max_state_tokens = header_num(header, "max_state_tokens").unwrap_or(2048.0);
    let max_calls = header_num(header, "max_calls");
    let max_probes = header_num(header, "max_probes");
    let max_resumes_header = header_num(header, "max_resumes");

    ins.positive(property(header, "max_state_tokens"), true);
    ins.positive(property(header, "max_calls"), true);
    ins.positive(property(header, "max_probes"), true);
    ins.positive(property(header, "max_resumes"), true);
    ins.positive(property(header, "max_scan_items"), true);
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    let bad_int = |n: f64| !n.is_finite() || n <= 0.0 || n > MAX_SAFE || n.fract() != 0.0;
    if policy.max_scan_items.is_some_and(bad_int) {
        ins.report("JY008", "maxScanItems must be a positive safe integer", program.span);
    }
    if policy.max_probes.is_some_and(bad_int) {
        ins.report("JY008", "maxProbes must be a positive safe integer", program.span);
    }
    if policy.max_resumes.is_some_and(bad_int) {
        ins.report("JY008", "maxResumes must be a positive safe integer", program.span);
    }
    let max_scan_items = header_num(header, "max_scan_items").unwrap_or(f64::INFINITY).min(policy.max_scan_items.unwrap_or(f64::INFINITY));
    ins.positive(property(header, "max_cost_usd"), false);
    if policy.require_zero_retention && data_collection == "allow" {
        let span = property(header, "data_collection").expect("allow comes from the header").span;
        ins.report("JY302", "Host policy requires data_collection: deny", span);
    }

    // JavaScript `Map` semantics: first position, last value.
    let mut node_map: IndexMap<&Node> = IndexMap::new();
    let mut full_edges: IndexMap<Vec<Named>> = IndexMap::new();
    let mut sync_edges: IndexMap<Vec<Named>> = IndexMap::new();
    for node in &program.nodes {
        node_map.insert(node.name.clone(), node);
        full_edges.insert(node.name.clone(), goto_targets(node, false));
        sync_edges.insert(node.name.clone(), goto_targets(node, true));
    }
    let start = &program.start;
    let check_target = |ins: &mut Inspector, target: &Named| {
        if !node_map.contains_key(&target.name) {
            ins.report("JY104", format!("Unknown target \"{}\"", target.name), target.span);
        }
    };
    check_target(&mut ins, start);
    for targets in full_edges.values() {
        for target in targets {
            check_target(&mut ins, target);
        }
    }

    // Reachability over the full graph (including wait wakeup targets).
    let mut reachable: HashSet<String> = HashSet::new();
    fn mark_reachable(edges: &IndexMap<Vec<Named>>, name: &str, seen: &mut HashSet<String>) {
        if !edges.contains_key(name) || !seen.insert(name.to_owned()) {
            return;
        }
        for target in edges.get(name).expect("node exists") {
            mark_reachable(edges, &target.name, seen);
        }
    }
    mark_reachable(&full_edges, &start.name, &mut reachable);
    for node in &program.nodes {
        if !reachable.contains(&node.name) {
            ins.report("JY102", format!("Unreachable node \"{}\"", node.name), node.span);
        }
    }

    // Synchronous cycle check (JY101) and reverse-postorder over non-repeating edges.
    #[derive(PartialEq)]
    enum Color {
        Active,
        Done,
    }
    struct Walk<'e> {
        edges: &'e IndexMap<Vec<Named>>,
        colors: HashMap<String, Color>,
        order: Vec<String>,
        stack: Vec<String>,
    }
    fn dfs(walk: &mut Walk, reporter: &mut Reporter, name: &str, at: Span) {
        if !walk.edges.contains_key(name) || walk.colors.get(name) == Some(&Color::Done) {
            return;
        }
        if walk.colors.get(name) == Some(&Color::Active) {
            let from = walk.stack.iter().position(|n| n == name).unwrap_or(0);
            let mut cycle = walk.stack[from..].to_vec();
            cycle.push(name.to_owned());
            reporter.report("JY101", format!("Cycle: {}", cycle.join(" -> ")), at);
            return;
        }
        walk.colors.insert(name.to_owned(), Color::Active);
        walk.stack.push(name.to_owned());
        let edges = walk.edges;
        for target in edges.get(name).expect("node exists") {
            dfs(walk, reporter, &target.name, target.span);
        }
        walk.stack.pop();
        walk.colors.insert(name.to_owned(), Color::Done);
        walk.order.push(name.to_owned());
    }
    let mut walk = Walk { edges: &sync_edges, colors: HashMap::new(), order: Vec::new(), stack: Vec::new() };
    dfs(&mut walk, &mut ins.reporter, &start.name, start.span);
    for node in &program.nodes {
        if reachable.contains(&node.name) {
            dfs(&mut walk, &mut ins.reporter, &node.name, node.span);
        }
    }
    for node in &program.nodes {
        dfs(&mut walk, &mut ins.reporter, &node.name, node.span);
    }
    let order = walk.order;

    // Detect waits that sit on a cycle through their own repeating wakeup edges.
    let mut cyclic_waits: HashSet<String> = HashSet::new();
    for node in &program.nodes {
        if !matches!(node.kind, NodeKind::Wait { .. }) {
            continue;
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut queue: Vec<String> = branch_edges(node)
            .into_iter()
            .filter(|(_, _, repeating)| *repeating)
            .filter_map(|(_, t, _)| t.goto_name().filter(|n| node_map.contains_key(n)).map(str::to_owned))
            .collect();
        while let Some(cur) = queue.pop() {
            if cur == node.name {
                cyclic_waits.insert(node.name.clone());
                break;
            }
            if !seen.insert(cur.clone()) {
                continue;
            }
            for next in full_edges.get(&cur).into_iter().flatten() {
                if node_map.contains_key(&next.name) {
                    queue.push(next.name.clone());
                }
            }
        }
    }

    let mut resolver = Resolver::new(&program.types, &mut ins.reporter);
    let input = resolver.record(&program.input, &mut ins.reporter);
    let output = resolver.resolve(&program.output, &mut ins.reporter);
    if contains_media(&output) {
        ins.report("JY204", "Output cannot contain media types", program.output.span);
    }
    let store = program.store.as_ref().map(|fields| {
        let ty = resolver.record(fields, &mut ins.reporter);
        if contains_media(&ty) {
            ins.report("JY204", "Store cannot contain media types", program.span);
        }
        for field in fields {
            if field.default.is_none() {
                ins.report("JY204", format!("Store field \"{}\" requires a default", field.name), field.span);
            }
        }
        ty
    });

    let base = Scope { input: input.clone(), store: None, answer: None, questions: None, bindings: None, locals: None, row: None };
    let mut bindings = IndexMap::new();
    unique_names(program.bindings.iter().map(|b| (b.name.as_str(), b.span)), &mut ins.reporter, "JY004");
    for binding in &program.bindings {
        if store.is_some() && binding.name == "store" {
            ins.report("JY201", "Binding shadows store", binding.span);
        }
        if let ExprKind::Scan { variable, .. } = &binding.value.kind {
            if binding.name == variable.name {
                ins.report("JY201", "Row variable shadows its binding", variable.span);
            }
        }
        bindings.insert(&binding.name, infer(&binding.value, &base, &mut ins.reporter, &Known::new()));
    }

    let has_store = store.is_some();
    let check_bind = |ins: &mut Inspector, name: &str, span: Span, label: &str| {
        if is_reserved(name) {
            ins.report("JY006", format!("Reserved {label} \"{name}\""), span);
        }
        if bindings.contains_key(name) || (has_store && name == "store") {
            ins.report("JY201", format!("{label} \"{name}\" shadows an existing name"), span);
        }
    };

    let mut probe_types: HashMap<String, ProbeInfo> = HashMap::new();
    let mut wait_event_types: HashMap<String, HashMap<String, (Option<String>, Option<Ty>)>> = HashMap::new();
    for node in &program.nodes {
        match &node.kind {
            NodeKind::Probe { returns, bind, error_bind, .. } => {
                let ret_ty = resolver.resolve(returns, &mut ins.reporter);
                if contains_media(&ret_ty) {
                    ins.report("JY204", "Probe returns cannot contain media types", returns.span);
                }
                let (bname, bspan) = match bind {
                    Some(b) => (b.name.clone(), b.span),
                    None => (node.name.clone(), node.span),
                };
                check_bind(&mut ins, &bname, bspan, "probe binding");
                if let Some(eb) = error_bind {
                    check_bind(&mut ins, &eb.name, eb.span, "error binding");
                }
                probe_types.insert(
                    node.name.clone(),
                    ProbeInfo { bind: bname, returns: ret_ty, error_bind: error_bind.as_ref().map(|b| b.name.clone()) },
                );
            }
            NodeKind::Wait { events, .. } => {
                let mut ev_map = HashMap::new();
                let mut seen_events = HashSet::new();
                for ev in events {
                    if !seen_events.insert(ev.name.clone()) {
                        ins.report("JY009", format!("Duplicate event \"{}\"", ev.name), ev.span);
                    }
                    let ty = ev.ty.as_ref().map(|t| {
                        let resolved = resolver.resolve(t, &mut ins.reporter);
                        if contains_media(&resolved) {
                            ins.report("JY204", "Wait event payload cannot contain media types", t.span);
                        }
                        resolved
                    });
                    if let Some(b) = &ev.bind {
                        check_bind(&mut ins, &b.name, b.span, "event binding");
                    }
                    ev_map.insert(format!("on event {}", quote(&ev.name)), (ev.bind.as_ref().map(|b| b.name.clone()), ty));
                }
                wait_event_types.insert(node.name.clone(), ev_map);
            }
            _ => {}
        }
    }

    let base_scope = Scope { bindings: Some(&bindings), store: store.clone(), ..base };
    let mut roots = Known::from(["input".to_owned()]);
    roots.extend(bindings.keys().cloned());
    let (entries, local_bindings) = compute_dataflow(&node_map, &start.name, &order, &roots, has_store, &probe_types, &wait_event_types);
    let mut compiled: Vec<(String, CompiledNode)> = Vec::new();
    for node in &program.nodes {
        let entry = entries.get(&node.name).cloned().unwrap_or_default();
        let locals = local_bindings.get(&node.name);
        let node_scope = Scope {
            locals: locals.filter(|m| !m.is_empty()),
            ..base_scope.clone()
        };
        if is_reserved(&node.name) {
            ins.report("JY006", format!("Reserved node name \"{}\"", node.name), node.span);
        }
        match &node.kind {
            NodeKind::Leaf { target } => {
                ins.check_target_type(target, &node_scope, &output, &entry);
                compiled.push((node.name.clone(), CompiledNode::Leaf { target: target.clone() }));
                continue;
            }
            NodeKind::Guard { arms } => {
                ins.check_arms(arms, &node_scope, &output, &entry);
                compiled.push((node.name.clone(), CompiledNode::Guard { arms: arms.clone() }));
                continue;
            }
            NodeKind::Probe { source, params, error, then, .. } => {
                ins.set_probe_estimate(&node.name, &source.value, source.span);
                unique_names(params.iter().map(|e| (e.name.as_str(), e.span)), &mut ins.reporter, "JY009");
                for item in params {
                    let pt = infer(&item.value, &node_scope, &mut ins.reporter, &entry);
                    if contains_media(&pt) {
                        ins.report("JY204", "Probe params cannot contain media types", item.span);
                    }
                }
                let info = &probe_types[&node.name];
                let mut then_locals = locals.cloned().unwrap_or_default();
                then_locals.insert(info.bind.clone(), info.returns.clone());
                let then_scope = Scope { locals: Some(&then_locals), ..base_scope.clone() };
                ins.check_target_type(then, &then_scope, &output, &entry);
                let mut err_locals = locals.cloned().unwrap_or_default();
                if let Some(eb) = &info.error_bind {
                    err_locals.insert(eb.clone(), probe_error_type());
                }
                let err_scope = Scope { locals: (!err_locals.is_empty()).then_some(&err_locals), ..base_scope.clone() };
                ins.check_target_type(error, &err_scope, &output, &entry);
                let schema = if ins.reporter.has_errors() {
                    object(Vec::<(String, Value)>::new())
                } else {
                    emit_schema(&info.returns).ok_or(Failure::Internal)?
                };
                compiled.push((
                    node.name.clone(),
                    CompiledNode::Probe {
                        source: source.value.clone(),
                        params: params.clone(),
                        returns: info.returns.clone(),
                        schema,
                        bind: info.bind.clone(),
                        error_bind: info.error_bind.clone(),
                        error: error.clone(),
                        then: then.clone(),
                    },
                ));
                continue;
            }
            NodeKind::Wait { after_seconds, deadline, timer, events, on_deadline, limit, cancel } => {
                if let Some(a) = after_seconds {
                    let t = infer(&a.value, &node_scope, &mut ins.reporter, &entry);
                    if !is_subtype(&t, &number(), false) {
                        let optional = is_subtype(&strip_nulls(&t), &number(), false);
                        ins.report(if optional { "JY203" } else { "JY202" }, "after_seconds requires a non-null number", a.span);
                    } else if let ExprKind::Literal(Scalar::Num(n)) = a.value.kind {
                        if !n.is_finite() || n <= 0.0 {
                            ins.report("JY008", "after_seconds must be a positive finite number", a.span);
                        }
                    }
                }
                if let Some(d) = deadline {
                    let t = infer(&d.value, &node_scope, &mut ins.reporter, &entry);
                    if !is_subtype(&t, &string(), false) {
                        let optional = is_subtype(&strip_nulls(&t), &string(), false);
                        ins.report(if optional { "JY203" } else { "JY202" }, "deadline requires a non-null string", d.span);
                    }
                }
                if after_seconds.is_some() != timer.is_some() {
                    ins.report("JY108", "after_seconds and on timer must be declared together", node.span);
                }
                if deadline.is_some() != on_deadline.is_some() {
                    ins.report("JY108", "deadline and on deadline must be declared together", node.span);
                }
                if timer.is_none() && events.is_empty() {
                    ins.report("JY108", "wait requires on timer or at least one on event", node.span);
                }
                let cyclic = cyclic_waits.contains(&node.name);
                if cyclic && limit.is_none() {
                    ins.report("JY108", format!("Cyclic wait \"{}\" requires on limit", node.name), node.span);
                }
                let post_facts: Known = entry
                    .iter()
                    .filter(|p| {
                        let root = p.split('.').next().unwrap_or_default();
                        root == "input" || bindings.contains_key(root)
                    })
                    .cloned()
                    .collect();
                if let Some(t) = timer {
                    ins.check_target_type(&t.target, &base_scope, &output, &post_facts);
                }
                if let Some(d) = on_deadline {
                    ins.check_target_type(&d.target, &base_scope, &output, &post_facts);
                }
                if let Some(l) = limit {
                    ins.check_target_type(&l.target, &base_scope, &output, &post_facts);
                }
                ins.check_target_type(&cancel.target, &base_scope, &output, &post_facts);
                let ev_map = &wait_event_types[&node.name];
                let mut compiled_events = Vec::new();
                for ev in events {
                    let key = format!("on event {}", quote(&ev.name));
                    let (bind, payload_type) = ev_map.get(&key).cloned().unwrap_or((None, None));
                    let mut ev_locals = IndexMap::new();
                    if let (Some(b), Some(t)) = (&bind, &payload_type) {
                        ev_locals.insert(b.clone(), t.clone());
                    }
                    let ev_scope = Scope { locals: (!ev_locals.is_empty()).then_some(&ev_locals), ..base_scope.clone() };
                    ins.check_target_type(&ev.target, &ev_scope, &output, &post_facts);
                    let schema = match &payload_type {
                        Some(t) if !ins.reporter.has_errors() => Some(emit_schema(t).ok_or(Failure::Internal)?),
                        _ => None,
                    };
                    compiled_events.push(CompiledWaitEvent {
                        name: ev.name.clone(),
                        bind,
                        payload_type,
                        schema,
                        target: ev.target.clone(),
                    });
                }
                compiled.push((
                    node.name.clone(),
                    CompiledNode::Wait {
                        after_seconds: after_seconds.as_ref().map(|e| e.value.clone()),
                        deadline: deadline.as_ref().map(|e| e.value.clone()),
                        timer: timer.as_ref().map(|t| t.target.clone()),
                        events: compiled_events,
                        on_deadline: on_deadline.as_ref().map(|d| d.target.clone()),
                        limit: limit.as_ref().map(|l| l.target.clone()),
                        cancel: cancel.target.clone(),
                        cyclic,
                    },
                ));
                continue;
            }
            _ => {}
        }
        let state = match &node.kind {
            NodeKind::Judge { state, .. } | NodeKind::Escalate { state, .. } => state,
            _ => unreachable!(),
        };
        unique_names(state.iter().map(|e| (e.name.as_str(), e.span)), &mut ins.reporter, "JY009");
        let state_types: Vec<StateShape> = state
            .iter()
            .map(|item| {
                let ty = infer(&item.value, &node_scope, &mut ins.reporter, &entry);
                state_shape(&item.value, ty, &node_scope, &entry)
            })
            .collect();

        if let NodeKind::Escalate { model: node_model, ask, returns, max_output_tokens, then, error, .. } = &node.kind {
            ins.lint_prompt(ask);
            ins.positive(
                max_output_tokens
                    .as_ref()
                    .map(|e| Entry { name: e.name.clone(), span: e.span, value: HeaderValue::Num(e.value) })
                    .as_ref(),
                true,
            );
            let selected = node_model.as_ref().map(|m| m.value.clone()).or_else(|| escalate_model.clone());
            let span = node_model
                .as_ref()
                .map(|m| m.span)
                .or_else(|| property(header, "escalate_model").map(|e| e.span))
                .unwrap_or(node.span);
            ins.set_estimate(&node.name, selected.clone().or_else(|| policy.escalation_model.clone()), RateKind::Chat, span);
            let answer = match returns {
                Some(returns) => resolver.resolve(returns, &mut ins.reporter),
                None => output.clone(),
            };
            if let Some(returns) = returns.as_ref().filter(|_| contains_media(&answer)) {
                ins.report("JY204", "Escalation returns cannot contain media types", returns.span);
            }
            if returns.is_some() && then.is_none() {
                ins.report("JY204", "Omitting then requires returns: output", node.span);
            }
            let then = then.clone().unwrap_or_else(|| Target {
                kind: TargetKind::Return(Expr { kind: ExprKind::Name("answer".into()), span: node.span }),
                span: node.span,
            });
            if node_has_then(node) || returns.is_none() {
                let scope = Scope { answer: Some(answer.clone()), ..node_scope.clone() };
                ins.check_target_type(&then, &scope, &output, &entry);
            }
            ins.check_target_type(error, &node_scope, &output, &entry);
            let schema = if ins.reporter.has_errors() {
                object(Vec::<(String, Value)>::new())
            } else {
                emit_schema(&escalation_wire(&answer)).ok_or(Failure::Internal)?
            };
            compiled.push((
                node.name.clone(),
                CompiledNode::Escalate {
                    model: selected,
                    state: state.clone(),
                    state_types,
                    ask: ask.value.clone(),
                    answer,
                    schema,
                    max_output_tokens: max_output_tokens.as_ref().map_or(256.0, |e| e.value),
                    then,
                    error: error.clone(),
                },
            ));
            continue;
        }

        let NodeKind::Judge { model: node_model, opts, questions, uncertain, error, routing, .. } = &node.kind else {
            unreachable!()
        };
        let requested = node_model.as_ref().map(|m| m.value.clone()).or_else(|| model.clone()).or_else(|| policy.model.clone());
        let span = node_model.as_ref().map(|m| m.span).or_else(|| property(header, "model").map(|e| e.span)).unwrap_or(node.span);
        ins.set_estimate(&node.name, requested, RateKind::Decisions, span);
        unique_names(questions.iter().map(|q| (q.name.as_str(), q.span)), &mut ins.reporter, "JY004");
        ins.check_thresholds(opts, |n| Some(*n));
        if matches!(routing, Routing::Route { uncertain_after: Some(_), .. }) && error.is_none() {
            ins.report("JY106", "An ordered on uncertain requires on error", node.span);
        }
        let mut q_types: IndexMap<QuestionType> = IndexMap::new();
        let mut compiled_questions = Vec::new();
        let mut reads_confidence: HashSet<String> = HashSet::new();
        if let Routing::Route { arms, .. } = routing {
            for test in arms.iter().filter_map(|a| a.test.as_ref()) {
                visit_expr(test, &mut |expr| {
                    if let ExprKind::Field { base, name } = &expr.kind {
                        if let ExprKind::Name(base) = &base.kind {
                            if name == "confident" {
                                reads_confidence.insert(base.clone());
                            }
                        }
                    }
                    true
                });
            }
        }

        for q in questions {
            if bindings.contains_key(&q.name)
                || locals.is_some_and(|l| l.contains_key(&q.name))
                || (has_store && q.name == "store")
            {
                ins.report("JY201", "Question shadows a binding", q.span);
            }
            if is_reserved(&q.name) {
                ins.report("JY006", format!("Reserved question name \"{}\"", q.name), q.span);
            }
            if !portable_question_key(&q.name) {
                ins.report("JY010", "Question names must match [A-Za-z0-9_-]{1,64}", q.span);
            }
            ins.lint_prompt(&q.ask);
            if let QuestionKind::Choice { options } = &q.kind {
                unique_names(options.iter().map(|o| (o.name.as_str(), o.span)), &mut ins.reporter, "JY004");
            }
            match &q.kind {
                QuestionKind::Bool { yes, no } => {
                    if let Some(yes) = yes {
                        ins.lint_prompt(yes);
                    }
                    if let Some(no) = no {
                        ins.lint_prompt(no);
                    }
                }
                QuestionKind::Choice { options: descriptions } | QuestionKind::Score { levels: descriptions } => {
                    for d in descriptions {
                        ins.lint_prompt(d);
                    }
                    if descriptions.len() < 2 {
                        ins.report("JY008", "A question needs at least two options or levels", q.span);
                    }
                    if matches!(q.kind, QuestionKind::Score { .. }) && descriptions.len() > 10 {
                        ins.report("JY502", "OpenAI Luna rejects more than 10 score levels at runtime", q.span);
                    }
                }
            }
            ins.check_thresholds(&q.opts, |s| match s {
                Scalar::Num(n) => Some(*n),
                _ => None,
            });
            let threshold = |name: &str| {
                let value = property(&q.opts, name).map(|e| e.value.clone()).or_else(|| property(opts, name).map(|e| Scalar::Num(e.value)));
                value.and_then(|v| match v {
                    Scalar::Num(n) => Some(n),
                    _ => None,
                })
            };
            let min_confidence = threshold("min_confidence");
            let min_margin = threshold("min_margin");
            let def = property(&q.opts, "default");
            let has_default = def.is_some();
            let label = match &q.kind {
                QuestionKind::Choice { options } => {
                    union(options.iter().map(|o| literal_type(&Scalar::Str(o.name.clone()))).collect())
                }
                QuestionKind::Bool { .. } => boolean(),
                QuestionKind::Score { .. } => number(),
            };
            if let Some(def) = def {
                let valid = match &q.kind {
                    QuestionKind::Score { levels } => {
                        matches!(def.value, Scalar::Num(n) if n.fract() == 0.0 && n >= 0.0 && n < levels.len() as f64)
                    }
                    _ => is_subtype(&literal_type(&def.value), &label, false),
                };
                if !valid {
                    ins.report("JY205", format!("Invalid default for \"{}\"", q.name), def.span);
                }
            }
            if (min_confidence.is_some() || min_margin.is_some())
                && !has_default
                && uncertain.is_none()
                && !reads_confidence.contains(&q.name)
            {
                ins.report("JY105", format!("Threshold on \"{}\" cannot affect routing", q.name), q.span);
            }
            if !has_default && error.is_none() && uncertain.is_none() {
                ins.report("JY106", format!("Question \"{}\" has no default or failure path", q.name), q.span);
            }

            let metric = || if has_default { nullable(number()) } else { number() };
            let field = |name: &str, ty: Ty| ResolvedField { name: name.into(), ty, default: None };
            let mut fields = vec![
                field("p", metric()),
                field("confidence", metric()),
                field("margin", metric()),
                field("confident", boolean()),
                field("defaulted", boolean()),
            ];
            let levels = match &q.kind {
                QuestionKind::Score { levels } => {
                    fields.push(field("expected", metric()));
                    Some(levels.len())
                }
                _ => None,
            };
            q_types.insert(q.name.clone(), QuestionType { label, fields: Arc::new(Type::Record(fields)), levels });
            compiled_questions.push(CompiledQuestion {
                name: q.name.clone(),
                spec: question_spec(q),
                min_confidence,
                min_margin,
                default: def.map(|d| d.value.clone()),
            });
        }

        let scope = Scope { questions: Some(&q_types), ..node_scope.clone() };
        if let Some(error) = error {
            ins.check_target_type(error, &node_scope, &output, &entry);
        }
        if let Some(uncertain) = uncertain {
            ins.check_target_type(uncertain, &node_scope, &output, &entry);
        }
        match routing {
            Routing::Route { arms, .. } => ins.check_arms(arms, &scope, &output, &entry),
            Routing::Match { question, branches } => {
                let q = questions.iter().find(|q| q.name == question.name);
                match q.map(|q| &q.kind) {
                    Some(QuestionKind::Choice { options }) => {
                        let mut remaining: Vec<&str> = Vec::new();
                        for option in options {
                            if !remaining.contains(&option.name.as_str()) {
                                remaining.push(&option.name);
                            }
                        }
                        unique_names(branches.iter().map(|b| (b.name.as_str(), b.span)), &mut ins.reporter, "JY103");
                        for branch in branches {
                            let deleted = remaining.iter().position(|o| *o == branch.name).map(|i| remaining.remove(i));
                            if deleted.is_none() && !options.iter().any(|o| o.name == branch.name) {
                                ins.report("JY103", format!("Unknown match option \"{}\"", branch.name), branch.span);
                            }
                        }
                        if !remaining.is_empty() {
                            ins.report("JY103", format!("Missing match options: {}", remaining.join(", ")), question.span);
                        }
                    }
                    _ => ins.report("JY103", "match must name a choice question in this node", question.span),
                }
                for branch in branches {
                    ins.check_target_type(&branch.value, &scope, &output, &entry);
                }
            }
        }
        compiled.push((
            node.name.clone(),
            CompiledNode::Judge {
                model: node_model.as_ref().map(|m| m.value.clone()).or_else(|| model.clone()),
                state: state.clone(),
                state_types,
                questions: compiled_questions,
                uncertain: uncertain.clone(),
                error: error.clone(),
                routing: routing.clone(),
            },
        ));
    }

    let resume_cap = max_resumes_header.unwrap_or(f64::INFINITY).min(policy.max_resumes.unwrap_or(f64::INFINITY));
    if !cyclic_waits.is_empty() && !resume_cap.is_finite() {
        ins.report("JY407", "Cyclic wait requires max_resumes or maxResumes", program.span);
    }

    if ins.reporter.has_errors() {
        return Ok((ins.reporter.diagnostics, None));
    }
    let mut nodes: IndexMap<CompiledNode> = IndexMap::new();
    for (name, node) in compiled {
        nodes.insert(name, node);
    }
    let has_probes = program.nodes.iter().any(|n| matches!(n.kind, NodeKind::Probe { .. }));
    let wait_nodes: Vec<&Node> = program.nodes.iter().filter(|n| matches!(n.kind, NodeKind::Wait { .. })).collect();
    let has_waits = !wait_nodes.is_empty();

    let mut scan_paths = Vec::new();
    let mut scans = |expr: &Expr| {
        let mut sites = 0.0;
        visit_expr(expr, &mut |e| {
            if let ExprKind::Scan { source, .. } = &e.kind {
                let path = crate::expr::path_of(source).expect("checked input path")[6..].to_owned();
                if !scan_paths.contains(&path) {
                    scan_paths.push(path);
                }
                sites += 1.0;
            }
            true
        });
        sites
    };
    for b in &program.bindings {
        scans(&b.value);
    }

    // Per-node local cost vector: [judge, escalate, probe, totalModelCalls, costUsd, latencyMs, resumes, scanSites]
    let mut local_cost: HashMap<String, [f64; 8]> = HashMap::new();
    for name in &order {
        let node = nodes.get(name).expect("compiled node");
        let raw = node_map.get(name).expect("parsed node");
        let mut sites = 0.0;
        if let NodeKind::Judge { state, .. } | NodeKind::Escalate { state, .. } = &raw.kind {
            for item in state {
                sites += scans(&item.value);
            }
        }
        if let NodeKind::Probe { params, .. } = &raw.kind {
            for item in params {
                sites += scans(&item.value);
            }
        }
        if let NodeKind::Wait { after_seconds, deadline, .. } = &raw.kind {
            if let Some(a) = after_seconds {
                sites += scans(&a.value);
            }
            if let Some(d) = deadline {
                sites += scans(&d.value);
            }
        }
        if let NodeKind::Guard { arms } | NodeKind::Judge { routing: Routing::Route { arms, .. }, .. } = &raw.kind {
            for test in arms.iter().filter_map(|a| a.test.as_ref()) {
                sites += scans(test);
            }
        }
        for (_, target, _) in branch_edges(raw) {
            match &target.kind {
                TargetKind::Return(expr) => sites += scans(expr),
                TargetKind::Goto { updates, .. } => {
                    for u in updates {
                        sites += scans(&u.value);
                    }
                }
            }
        }
        let [judges, escalations, probes, calls, cost, latency, resumes] = node_bound(node, max_state_tokens, ins.estimates.get(name));
        local_cost.insert(name.clone(), [judges, escalations, probes, calls, cost, latency, resumes, sites]);
    }

    let max_layer = if !cyclic_waits.is_empty() { resume_cap as u64 } else { wait_nodes.len() as u64 };
    let totals: [f64; 8] = if max_layer <= 1024 {
        let mut prev: HashMap<String, [f64; 8]> = HashMap::new();
        for r in 0..=max_layer {
            let mut cur: HashMap<String, [f64; 8]> = HashMap::new();
            for name in &order {
                let raw = node_map.get(name).expect("parsed node");
                let base = local_cost[name];
                let mut children = [0.0f64; 8];
                for (_, target, repeating) in branch_edges(raw) {
                    let Some(next) = target.goto_name() else {
                        if repeating && r > 0 {
                            children[6] = children[6].max(1.0);
                        }
                        continue;
                    };
                    if repeating {
                        if r == 0 {
                            continue;
                        }
                        let child = prev[next];
                        for i in 0..8 {
                            let adj = if i == 6 { child[i] + 1.0 } else { child[i] };
                            children[i] = children[i].max(adj);
                        }
                    } else {
                        let child = cur[next];
                        for i in 0..8 {
                            children[i] = children[i].max(child[i]);
                        }
                    }
                }
                let mut total = [0.0; 8];
                for i in 0..8 {
                    total[i] = base[i] + children[i];
                }
                cur.insert(name.clone(), total);
            }
            prev = cur;
        }
        prev[&start.name]
    } else {
        let mut burst: HashMap<String, [f64; 8]> = HashMap::new();
        for name in &order {
            let raw = node_map.get(name).expect("parsed node");
            let base = local_cost[name];
            let mut children = [0.0f64; 8];
            for (_, target, repeating) in branch_edges(raw) {
                if repeating {
                    continue;
                }
                if let Some(next) = target.goto_name() {
                    let child = burst[next];
                    for i in 0..8 {
                        children[i] = children[i].max(child[i]);
                    }
                }
            }
            let mut total = [0.0; 8];
            for i in 0..8 {
                total[i] = base[i] + children[i];
            }
            burst.insert(name.clone(), total);
        }
        let mut max_wake = [0.0f64; 8];
        for node in &wait_nodes {
            for (_, target, repeating) in branch_edges(node) {
                if repeating {
                    if let Some(next) = target.goto_name() {
                        let child = burst[next];
                        for i in 0..8 {
                            max_wake[i] = max_wake[i].max(child[i]);
                        }
                    }
                }
            }
        }
        let initial = burst[&start.name];
        let mut out = [0.0; 8];
        let r_f = max_layer as f64;
        for i in 0..8 {
            out[i] = if i == 6 { r_f } else { initial[i] + r_f * max_wake[i] };
        }
        out
    };

    let [max_judge_calls, max_escalate_calls, max_probe_calls, max_total_calls, worst_case_cost_usd, worst_case_latency_ms, max_resumes, sites] = totals;
    let visits = (sites + program.bindings.len() as f64) * max_scan_items;
    if !scan_paths.is_empty() && visits > MAX_SAFE {
        ins.report("JY405", "Scans require max_scan_items or maxScanItems with a safe total visit bound", program.span);
    }
    let call_cap = max_calls.unwrap_or(f64::INFINITY).min(policy.max_calls.unwrap_or(f64::INFINITY));
    let probe_cap = max_probes.unwrap_or(f64::INFINITY).min(policy.max_probes.unwrap_or(f64::INFINITY));
    let cost_cap = ins.max_cost_usd.unwrap_or(f64::INFINITY).min(policy.max_cost_usd.unwrap_or(f64::INFINITY));
    if max_total_calls > call_cap {
        let span = property(header, "max_calls").map_or(program.span, |e| e.span);
        ins.report(
            "JY401",
            format!("Worst path needs {} calls, budget is {}", number_to_string(max_total_calls), number_to_string(call_cap)),
            span,
        );
    }
    if max_probe_calls > probe_cap {
        let span = property(header, "max_probes").map_or(program.span, |e| e.span);
        ins.report(
            "JY406",
            format!("Worst path needs {} probes, budget is {}", number_to_string(max_probe_calls), number_to_string(probe_cap)),
            span,
        );
    }
    if max_resumes > resume_cap {
        let span = property(header, "max_resumes").map_or(program.span, |e| e.span);
        ins.report(
            "JY407",
            format!("Worst path needs {} resumes, budget is {}", number_to_string(max_resumes), number_to_string(resume_cap)),
            span,
        );
    }
    if worst_case_cost_usd > cost_cap {
        let span = property(header, "max_cost_usd").map_or(program.span, |e| e.span);
        ins.report(
            "JY402",
            format!(
                "Estimated cost of the worst path is ${}, budget is ${}",
                to_precision(worst_case_cost_usd, 8),
                number_to_string(cost_cap)
            ),
            span,
        );
    }

    let static_analysis = StaticAnalysis {
        max_predicate_visits: (!scan_paths.is_empty()).then_some(visits),
        max_probe_calls: has_probes.then_some(max_probe_calls),
        max_resumes: has_waits.then_some(max_resumes),
        max_judge_calls,
        max_escalate_calls,
        max_total_calls,
        worst_case_cost_usd,
        worst_case_latency_ms,
        estimate_models: ins.estimate_models.clone(),
        node_count: program.nodes.len(),
    };
    let has_errors = ins.reporter.has_errors();
    let flow = CompiledFlow {
        name: program.name.clone(),
        version: program.version.clone(),
        start: start.name.clone(),
        priced_models: (ins.max_cost_usd.is_some() || policy.max_cost_usd.is_some()).then(|| {
            (
                policy.model.clone().unwrap_or_else(|| DEFAULT_OPENROUTER_MODEL.into()),
                policy.escalation_model.clone().unwrap_or_else(|| DEFAULT_CHAT_MODEL.into()),
            )
        }),
        bindings: program.bindings.clone(),
        scan_paths,
        max_scan_items,
        max_resumes: (has_waits && resume_cap.is_finite()).then_some(resume_cap as u64),
        nodes,
        input,
        store,
        output,
        data_collection: data_collection.to_owned(),
        max_state_tokens,
        static_analysis,
    };
    Ok((ins.reporter.diagnostics, (!has_errors).then_some(flow)))
}

fn node_has_then(node: &Node) -> bool {
    matches!(&node.kind, NodeKind::Escalate { then: Some(_), .. })
}

fn node_bound(node: &CompiledNode, max_state_tokens: f64, rate: Option<&PricingRate>) -> [f64; 7] {
    match node {
        CompiledNode::Guard { .. } | CompiledNode::Leaf { .. } => [0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
        CompiledNode::Wait { .. } => [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        CompiledNode::Probe { .. } => {
            let rate = rate.expect("probe estimate");
            [0.0, 0.0, 1.0, 0.0, rate.per_call_usd, rate.p95_ms, 0.0]
        }
        CompiledNode::Escalate { ask, schema, max_output_tokens, .. } => {
            let rate = rate.expect("estimate");
            let input = max_state_tokens + token_estimate(&format!("{ask}{}", stringify(schema)));
            [0.0, 1.0, 0.0, 1.0, (input * rate.input_per_m + max_output_tokens * rate.output_per_m) / 1e6, rate.p95_ms, 0.0]
        }
        CompiledNode::Judge { questions, .. } => {
            let rate = rate.expect("estimate");
            let specs = object(questions.iter().map(|q| (q.name.clone(), q.spec.to_json())));
            [1.0, 0.0, 0.0, 1.0, (max_state_tokens + token_estimate(&stringify(&specs))) * rate.input_per_m / 1e6, rate.p95_ms, 0.0]
        }
    }
}

fn is_compatible_record(base_ty: &Ty, candidate_ty: &Ty) -> bool {
    let (Type::Record(base_fields), Type::Record(cand_fields)) = (&**base_ty, &**candidate_ty) else {
        return is_subtype(base_ty, candidate_ty, false);
    };
    let can_omit = |f: &ResolvedField| f.default.is_some() || has_null(&f.ty);
    cand_fields.iter().all(|field| {
        match base_fields.iter().find(|b| b.name == field.name) {
            None => can_omit(field),
            Some(base) => is_subtype(&base.ty, &field.ty, false) && (!can_omit(base) || can_omit(field)),
        }
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResumeCompatibility {
    pub ok: bool,
    pub reasons: Vec<String>,
}

impl ResumeCompatibility {
    pub fn to_json(&self) -> Value {
        object([
            ("ok", Value::from(self.ok)),
            ("reasons", self.reasons.iter().map(|r| Value::from(r.clone())).collect()),
        ])
    }
}

/// Whether `new_flow` can safely resume durable checkpoints suspended by `old_flow`.
pub fn is_resume_compatible(old_flow: &CompiledFlow, new_flow: &CompiledFlow) -> ResumeCompatibility {
    let mut reasons = Vec::new();
    if old_flow.name != new_flow.name {
        reasons.push(format!("Flow name changed from \"{}\" to \"{}\"", old_flow.name, new_flow.name));
    }
    if !is_compatible_record(&old_flow.input, &new_flow.input) {
        reasons.push("Input schema is not backwards-compatible".into());
    }
    let empty_record = Arc::new(Type::Record(Vec::new()));
    let old_store = old_flow.store.as_ref().unwrap_or(&empty_record);
    let new_store = new_flow.store.as_ref().unwrap_or(&empty_record);
    if !is_compatible_record(old_store, new_store) {
        reasons.push("Store schema is not backwards-compatible".into());
    }
    if !is_subtype(&new_flow.output, &old_flow.output, false) {
        reasons.push("Output schema is not a subtype of the prior flow's output".into());
    }
    for (name, node) in old_flow.nodes.iter() {
        let CompiledNode::Wait { timer, on_deadline, events, .. } = node else { continue };
        let Some(CompiledNode::Wait { timer: n_timer, on_deadline: n_deadline, events: n_events, .. }) = new_flow.nodes.get(name) else {
            reasons.push(format!("Wait node \"{name}\" was removed or changed kind"));
            continue;
        };
        if timer.is_some() && n_timer.is_none() {
            reasons.push(format!("Wait node \"{name}\" removed on timer"));
        }
        if on_deadline.is_some() && n_deadline.is_none() {
            reasons.push(format!("Wait node \"{name}\" removed on deadline"));
        }
        for ev in events {
            let Some(next_ev) = n_events.iter().find(|candidate| candidate.name == ev.name) else {
                reasons.push(format!("Wait node \"{name}\" removed event \"{}\"", ev.name));
                continue;
            };
            match (&ev.payload_type, &next_ev.payload_type) {
                (Some(_), None) => {}
                (None, Some(_)) => reasons.push(format!("Wait node \"{name}\" event \"{}\" now requires a payload", ev.name)),
                (Some(old_t), Some(new_t)) if !is_subtype(old_t, new_t, false) => {
                    reasons.push(format!("Wait node \"{name}\" event \"{}\" payload type is not backwards-compatible", ev.name));
                }
                _ => {}
            }
        }
    }
    ResumeCompatibility { ok: reasons.is_empty(), reasons }
}

/// Result of [`check_flow`].
#[derive(Clone, Debug)]
pub struct CheckResult {
    pub ok: bool,
    pub diagnostics: Vec<Diagnostic>,
    pub analysis: Option<StaticAnalysis>,
}

impl CheckResult {
    pub fn to_json(&self) -> Value {
        object([
            ("ok", Value::from(self.ok)),
            ("diagnostics", self.diagnostics.iter().map(Diagnostic::to_json).collect()),
            ("analysis", self.analysis.as_ref().map_or(Value::Null, StaticAnalysis::to_json)),
        ])
    }
}

/// Compiles `source`; on failure, returns every diagnostic (warnings included).
pub fn compile_flow(source: &str, policy: &CompilePolicy) -> (Vec<Diagnostic>, Option<CompiledFlow>) {
    let result = parse_flow(source).map_err(|d| vec![d]).and_then(|program| {
        inspect(&program, policy).map_err(|Failure::Internal| {
            vec![Diagnostic::error("JY002", "Unable to compile flow", Span::START)]
        })
    });
    match result {
        Ok(result) => result,
        Err(diagnostics) => (diagnostics, None),
    }
}

/// Checks `source` and reports diagnostics plus the worst-case analysis of a sound flow.
pub fn check_flow(source: &str, policy: &CompilePolicy) -> CheckResult {
    let (diagnostics, flow) = compile_flow(source, policy);
    CheckResult { ok: flow.is_some(), diagnostics, analysis: flow.map(|f| f.static_analysis) }
}
