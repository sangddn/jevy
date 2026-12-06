//! Static checker: names, graph soundness, types, data minimization, fail-closed judgments,
//! and worst-case call, cost, and latency budgets. Diagnostics appear in the reference order.

use crate::ast::*;
use crate::diagnostics::{Diagnostic, Reporter, Span};
use crate::expr::indexmap_lite::IndexMap;
use crate::expr::{accesses_input, infer, input_reads, narrowed, visit_expr, Known, QuestionType, Scope};
use crate::json::{get, num, number_to_string, object, stringify, to_precision, token_estimate};
use crate::normalize::QuestionSpec;
use crate::parser::parse_flow;
use crate::pricing::*;
use crate::types::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq)]
pub struct StaticAnalysis {
    pub max_judge_calls: f64,
    pub max_escalate_calls: f64,
    pub max_total_calls: f64,
    /// Estimated USD for the most expensive path, from reference pricing and token estimates.
    pub worst_case_cost_usd: f64,
    /// Longest path under reference latencies, not a measured or guaranteed bound.
    pub worst_case_latency_ms: f64,
    pub estimate_models: Vec<String>,
    pub node_count: usize,
    pub sensitive_fields: Vec<String>,
}

impl StaticAnalysis {
    pub fn to_json(&self) -> Value {
        object([
            ("maxJudgeCalls", num(self.max_judge_calls)),
            ("maxEscalateCalls", num(self.max_escalate_calls)),
            ("maxTotalCalls", num(self.max_total_calls)),
            ("worstCaseCostUsd", num(self.worst_case_cost_usd)),
            ("worstCaseLatencyMs", num(self.worst_case_latency_ms)),
            ("estimateModels", self.estimate_models.iter().map(|m| Value::from(m.clone())).collect()),
            ("nodeCount", Value::from(self.node_count)),
            ("sensitiveFields", self.sensitive_fields.iter().map(|m| Value::from(m.clone())).collect()),
        ])
    }
}

/// Host policy layered over the flow header.
#[derive(Clone, Debug, Default)]
pub struct CompilePolicy {
    pub require_zero_retention: bool,
    pub max_calls: Option<f64>,
    pub max_cost_usd: Option<f64>,
    /// Merged over the default reference pricing.
    pub pricing: PricingTable,
    /// Estimate unbound judgment nodes with this model. Does not bind requests at runtime.
    pub model: Option<String>,
    /// Estimate unbound escalation nodes with this model.
    pub escalation_model: Option<String>,
}

impl CompilePolicy {
    /// Reads `{ requireZeroRetention?, maxCalls?, maxCostUsd?, pricing?, model?, escalationModel? }`.
    pub fn from_json(value: &Value) -> Self {
        let pricing = get(value, "pricing")
            .and_then(Value::as_object)
            .map(|table| table.iter().map(|(model, rate)| (model.clone(), PricingRate::from_json(rate))).collect())
            .unwrap_or_default();
        CompilePolicy {
            require_zero_retention: get(value, "requireZeroRetention").and_then(Value::as_bool).unwrap_or(false),
            max_calls: get(value, "maxCalls").and_then(Value::as_f64),
            max_cost_usd: get(value, "maxCostUsd").and_then(Value::as_f64),
            pricing,
            model: get(value, "model").and_then(Value::as_str).map(str::to_owned),
            escalation_model: get(value, "escalationModel").and_then(Value::as_str).map(str::to_owned),
        }
    }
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
        questions: Vec<CompiledQuestion>,
        uncertain: Option<Target>,
        error: Option<Target>,
        routing: Routing,
    },
    Escalate {
        model: Option<String>,
        state: Vec<Entry<Expr>>,
        ask: String,
        answer: Ty,
        schema: Value,
        max_output_tokens: f64,
        then: Target,
        error: Target,
    },
}

impl CompiledNode {
    pub fn kind(&self) -> &'static str {
        match self {
            CompiledNode::Guard { .. } => "guard",
            CompiledNode::Leaf { .. } => "leaf",
            CompiledNode::Judge { .. } => "judge",
            CompiledNode::Escalate { .. } => "escalate",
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
    pub input: Ty,
    pub output: Ty,
    /// `"deny"` unless the header says `data_collection: allow`.
    pub data_collection: String,
    pub max_state_tokens: f64,
    pub static_analysis: StaticAnalysis,
}

/// Goto targets of a node, in branch order.
fn goto_targets(node: &Node) -> Vec<Named> {
    let mut targets: Vec<&Target> = Vec::new();
    match &node.kind {
        NodeKind::Leaf { target } => targets.push(target),
        NodeKind::Guard { arms } => targets.extend(arms.iter().map(|a| &a.target)),
        NodeKind::Escalate { then, error, .. } => {
            targets.extend(then.iter());
            targets.push(error);
        }
        NodeKind::Judge { uncertain, error, routing, .. } => {
            targets.extend(uncertain.iter());
            targets.extend(error.iter());
            match routing {
                Routing::Match { branches, .. } => targets.extend(branches.iter().map(|b| &b.value)),
                Routing::Route { arms } => targets.extend(arms.iter().map(|a| &a.target)),
            }
        }
    }
    targets
        .into_iter()
        .filter_map(|t| t.goto_name().map(|name| Named { name: name.to_owned(), span: t.span }))
        .collect()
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
    sensitive: IndexMap<Span>,
    read: HashSet<String>,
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

    fn inspect_reads(&mut self, expr: &Expr, wire: bool) {
        let keys: Vec<String> = self.sensitive.keys().cloned().collect();
        let mut hits: Vec<(String, Span)> = Vec::new();
        input_reads(expr, &mut |path, node| {
            for name in &keys {
                if accesses_input(path, name) {
                    hits.push((name.clone(), node.span));
                }
            }
        });
        for (name, span) in hits {
            self.read.insert(name.clone());
            if wire {
                self.report("JY301", format!("Sensitive input \"{name}\" cannot enter a model's state"), span);
            }
        }
    }

    fn check_target_type(&mut self, target: &Target, scope: &Scope, output: &Ty, known: &Known) {
        let TargetKind::Return(expr) = &target.kind else { return };
        self.inspect_reads(expr, false);
        let ty = infer(expr, scope, &mut self.reporter, known);
        if !is_subtype(&ty, output, true) {
            if is_subtype(&strip_nulls(&ty), output, true) {
                self.report("JY203", "Narrow or coalesce optional values before returning them", target.span);
            } else {
                self.report("JY204", "Return does not conform to output", target.span);
            }
        }
    }

    fn check_arms(&mut self, arms: &[Arm], scope: &Scope, output: &Ty) {
        let mut dead = false;
        for arm in arms {
            if dead {
                self.report("JY107", "Arm follows an unconditional when true", arm.span);
            }
            let Some(test) = &arm.test else {
                self.check_target_type(&arm.target, scope, output, &Known::new());
                continue;
            };
            self.inspect_reads(test, false);
            let ty = infer(test, scope, &mut self.reporter, &Known::new());
            if !is_subtype(&ty, &boolean(), false) {
                let optional = is_subtype(&strip_nulls(&ty), &boolean(), false);
                self.report(if optional { "JY203" } else { "JY202" }, "when requires a non-null boolean", test.span);
            }
            let known = narrowed(test, true, &Known::new());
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
        sensitive: IndexMap::new(),
        read: HashSet::new(),
    };
    unique_names(header.iter().map(|e| (e.name.as_str(), e.span)), &mut ins.reporter, "JY004");
    unique_names(program.nodes.iter().map(|n| (n.name.as_str(), n.span)), &mut ins.reporter, "JY004");
    let model = header_str(header, "model").map(str::to_owned);
    let escalate_model = header_str(header, "escalate_model").map(str::to_owned);
    let data_collection = if header_str(header, "data_collection") == Some("allow") { "allow" } else { "deny" };
    let max_state_tokens = header_num(header, "max_state_tokens").unwrap_or(2048.0);
    let max_calls = header_num(header, "max_calls");

    ins.positive(property(header, "max_state_tokens"), true);
    ins.positive(property(header, "max_calls"), true);
    ins.positive(property(header, "max_cost_usd"), false);
    if policy.require_zero_retention && data_collection == "allow" {
        let span = property(header, "data_collection").expect("allow comes from the header").span;
        ins.report("JY302", "Host policy requires data_collection: deny", span);
    }

    // JavaScript `Map` semantics: first position, last value.
    let mut node_map: IndexMap<&Node> = IndexMap::new();
    let mut edges: IndexMap<Vec<Named>> = IndexMap::new();
    for node in &program.nodes {
        node_map.insert(node.name.clone(), node);
        edges.insert(node.name.clone(), goto_targets(node));
    }
    let start = &program.start;
    let check_target = |ins: &mut Inspector, target: &Named| {
        if !node_map.contains_key(&target.name) {
            ins.report("JY104", format!("Unknown target \"{}\"", target.name), target.span);
        }
    };
    check_target(&mut ins, start);
    for targets in edges.values() {
        for target in targets {
            check_target(&mut ins, target);
        }
    }

    // Visit reachable nodes first, then inspect dead components too for cycles.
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
    let mut walk = Walk { edges: &edges, colors: HashMap::new(), order: Vec::new(), stack: Vec::new() };
    dfs(&mut walk, &mut ins.reporter, &start.name, start.span);
    for node in &program.nodes {
        if !walk.colors.contains_key(&node.name) {
            ins.report("JY102", format!("Unreachable node \"{}\"", node.name), node.span);
        }
    }
    for node in &program.nodes {
        dfs(&mut walk, &mut ins.reporter, &node.name, node.span);
    }
    let order = walk.order;

    let mut resolver = Resolver::new(&program.types, &mut ins.reporter);
    let input = resolver.record(&program.input, &mut ins.reporter);
    let output = resolver.record(&program.output, &mut ins.reporter);
    let aliases: HashMap<&str, &TypeExpr> = program.types.iter().map(|t| (t.name.as_str(), &t.value)).collect();
    fn collect_sensitive(
        expr: &TypeExpr,
        key: &str,
        seen: &HashSet<String>,
        aliases: &HashMap<&str, &TypeExpr>,
        out: &mut IndexMap<Span>,
    ) {
        match &expr.kind {
            TypeExprKind::Record(fields) => {
                for field in fields {
                    let path = format!("{key}.{}", field.name);
                    if field.sensitive {
                        out.insert(path, field.span);
                    } else {
                        collect_sensitive(&field.ty, &path, seen, aliases, out);
                    }
                }
            }
            TypeExprKind::Union(members) => {
                for member in members {
                    collect_sensitive(member, key, seen, aliases, out);
                }
            }
            TypeExprKind::Array(item) | TypeExprKind::Optional(item) => collect_sensitive(item, key, seen, aliases, out),
            TypeExprKind::Alias(name) => {
                if let Some(alias) = aliases.get(name.as_str()) {
                    if !seen.contains(name) {
                        let mut next = seen.clone();
                        next.insert(name.clone());
                        collect_sensitive(alias, key, &next, aliases, out);
                    }
                }
            }
            _ => {}
        }
    }
    for field in &program.input {
        if field.sensitive {
            ins.sensitive.insert(field.name.clone(), field.span);
        } else {
            collect_sensitive(&field.ty, &field.name, &HashSet::new(), &aliases, &mut ins.sensitive);
        }
    }

    let input_scope = Scope { input: input.clone(), answer: None, questions: None };
    let none = Known::new();
    let mut compiled: Vec<(String, CompiledNode)> = Vec::new();
    for node in &program.nodes {
        if is_reserved(&node.name) {
            ins.report("JY006", format!("Reserved node name \"{}\"", node.name), node.span);
        }
        match &node.kind {
            NodeKind::Leaf { target } => {
                ins.check_target_type(target, &input_scope, &output, &none);
                compiled.push((node.name.clone(), CompiledNode::Leaf { target: target.clone() }));
                continue;
            }
            NodeKind::Guard { arms } => {
                ins.check_arms(arms, &input_scope, &output);
                compiled.push((node.name.clone(), CompiledNode::Guard { arms: arms.clone() }));
                continue;
            }
            _ => {}
        }
        let state = match &node.kind {
            NodeKind::Judge { state, .. } | NodeKind::Escalate { state, .. } => state,
            _ => unreachable!(),
        };
        unique_names(state.iter().map(|e| (e.name.as_str(), e.span)), &mut ins.reporter, "JY009");
        for item in state {
            ins.inspect_reads(&item.value, true);
            infer(&item.value, &input_scope, &mut ins.reporter, &none);
        }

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
            if returns.is_some() && then.is_none() {
                ins.report("JY204", "Omitting then requires returns: output", node.span);
            }
            let then = then.clone().unwrap_or_else(|| Target {
                kind: TargetKind::Return(Expr { kind: ExprKind::Name("answer".into()), span: node.span }),
                span: node.span,
            });
            if node_has_then(node) || returns.is_none() {
                let scope = Scope { input: input.clone(), answer: Some(answer.clone()), questions: None };
                ins.check_target_type(&then, &scope, &output, &none);
            }
            ins.check_target_type(error, &input_scope, &output, &none);
            let schema = if ins.reporter.has_errors() {
                object(Vec::<(String, Value)>::new())
            } else {
                emit_schema(&answer).ok_or(Failure::Internal)?
            };
            compiled.push((
                node.name.clone(),
                CompiledNode::Escalate {
                    model: selected,
                    state: state.clone(),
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
        let mut q_types: IndexMap<QuestionType> = IndexMap::new();
        let mut compiled_questions = Vec::new();
        let mut reads_confidence: HashSet<String> = HashSet::new();
        if let Routing::Route { arms } = routing {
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

        let scope = Scope { input: input.clone(), answer: None, questions: Some(&q_types) };
        if let Some(error) = error {
            ins.check_target_type(error, &input_scope, &output, &none);
        }
        if let Some(uncertain) = uncertain {
            ins.check_target_type(uncertain, &input_scope, &output, &none);
        }
        match routing {
            Routing::Route { arms } => ins.check_arms(arms, &scope, &output),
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
                    ins.check_target_type(&branch.value, &scope, &output, &none);
                }
            }
        }
        compiled.push((
            node.name.clone(),
            CompiledNode::Judge {
                model: node_model.as_ref().map(|m| m.value.clone()).or_else(|| model.clone()),
                state: state.clone(),
                questions: compiled_questions,
                uncertain: uncertain.clone(),
                error: error.clone(),
                routing: routing.clone(),
            },
        ));
    }
    let unread: Vec<(String, Span)> = ins
        .sensitive
        .iter()
        .filter(|(name, _)| !ins.read.contains(*name))
        .map(|(name, span)| (name.clone(), *span))
        .collect();
    for (name, span) in unread {
        ins.report("JY303", format!("Sensitive input \"{name}\" is never read"), span);
    }

    if ins.reporter.has_errors() {
        return Ok((ins.reporter.diagnostics, None));
    }
    let mut nodes: IndexMap<CompiledNode> = IndexMap::new();
    for (name, node) in compiled {
        nodes.insert(name, node);
    }
    let mut best: HashMap<String, [f64; 5]> = HashMap::new();
    for name in &order {
        let node = nodes.get(name).expect("compiled node");
        let bound = node_bound(node, max_state_tokens, ins.estimates.get(name));
        let mut children = [0.0f64; 5];
        for next in edges.get(name).expect("edges") {
            for (i, value) in best[&next.name].iter().enumerate() {
                children[i] = children[i].max(*value);
            }
        }
        let mut total = [0.0; 5];
        for i in 0..5 {
            total[i] = bound[i] + children[i];
        }
        best.insert(name.clone(), total);
    }

    let [max_judge_calls, max_escalate_calls, max_total_calls, worst_case_cost_usd, worst_case_latency_ms] = best[&start.name];
    let call_cap = max_calls.unwrap_or(f64::INFINITY).min(policy.max_calls.unwrap_or(f64::INFINITY));
    let cost_cap = ins.max_cost_usd.unwrap_or(f64::INFINITY).min(policy.max_cost_usd.unwrap_or(f64::INFINITY));
    if max_total_calls > call_cap {
        let span = property(header, "max_calls").map_or(program.span, |e| e.span);
        ins.report(
            "JY401",
            format!("Worst path needs {} calls, budget is {}", number_to_string(max_total_calls), number_to_string(call_cap)),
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
        max_judge_calls,
        max_escalate_calls,
        max_total_calls,
        worst_case_cost_usd,
        worst_case_latency_ms,
        estimate_models: ins.estimate_models.clone(),
        node_count: program.nodes.len(),
        sensitive_fields: ins.sensitive.keys().cloned().collect(),
    };
    let has_errors = ins.reporter.has_errors();
    let flow = CompiledFlow {
        name: program.name.clone(),
        version: program.version.clone(),
        start: start.name.clone(),
        nodes,
        input,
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

fn node_bound(node: &CompiledNode, max_state_tokens: f64, rate: Option<&PricingRate>) -> [f64; 5] {
    match node {
        CompiledNode::Guard { .. } | CompiledNode::Leaf { .. } => [0.0, 0.0, 0.0, 0.0, 1.0],
        CompiledNode::Escalate { ask, schema, max_output_tokens, .. } => {
            let rate = rate.expect("estimate");
            let input = max_state_tokens + token_estimate(&format!("{ask}{}", stringify(schema)));
            [0.0, 1.0, 1.0, (input * rate.input_per_m + max_output_tokens * rate.output_per_m) / 1e6, rate.p95_ms]
        }
        CompiledNode::Judge { questions, .. } => {
            let rate = rate.expect("estimate");
            let specs = object(questions.iter().map(|q| (q.name.clone(), q.spec.to_json())));
            [1.0, 0.0, 1.0, (max_state_tokens + token_estimate(&stringify(&specs))) * rate.input_per_m / 1e6, rate.p95_ms]
        }
    }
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
