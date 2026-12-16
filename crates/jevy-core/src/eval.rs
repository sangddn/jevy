//! Sans-IO stepping evaluator.
//!
//! A [`Session`] never performs I/O. It walks the flow until a node needs a model, then
//! returns [`Step::NeedJudgment`] (or [`Step::NeedEscalation`]) with a provider-agnostic
//! request. The host calls any provider with its own HTTP client and hands the raw answer
//! back; the core normalizes probabilities, applies thresholds and defaults, routes, and
//! records the trace. Every host language therefore shares one implementation:
//!
//! ```
//! use jevy_core::{compile, CompilePolicy, JudgmentResponse, Session, SessionOptions, Step};
//! use serde_json::json;
//!
//! let source = r#"flow Demo 1.0.0 {}
//! input { text: string }
//! output { urgent: boolean }
//! start -> read
//! judge read {
//!   state: [input.text]
//!   urgent: bool { ask: "Is this urgent?" }
//!   on error -> return { urgent: true }
//!   route { when urgent -> return { urgent: true } else -> return { urgent: false } }
//! }"#;
//! let flow = compile(source, &CompilePolicy::default()).unwrap();
//! let mut session = Session::new(flow, &json!({ "text": "Server is on fire" }), SessionOptions::default());
//! let mut step = session.step();
//! let output = loop {
//!     step = match step {
//!         // A real host sends `request.to_json()` to its provider here.
//!         Step::NeedJudgment(_request) => session.supply_judgment(JudgmentResponse::from_json(
//!             &json!({ "answers": { "urgent": { "type": "bool", "p": 0.97 } } }),
//!         )),
//!         Step::NeedEscalation(_) => unreachable!("no escalate nodes"),
//!         Step::Done { output, .. } => break output,
//!         Step::Failed(error) => panic!("{error}"),
//!     };
//! };
//! assert_eq!(output, json!({ "urgent": true }));
//! ```

use crate::ast::{Arm, Entry, Expr, Scalar, Target, TargetKind};
use crate::check::{CompiledFlow, CompiledNode, CompiledQuestion};
use crate::diagnostics::Diagnostic;
use crate::expr::{describe_expr, evaluate, evaluate_checked, EvalScope};
use crate::json::{get, num, object, opt_string, stringify};
use crate::media::{find_media, resolve_state, state_tokens, summarize_media, MediaRef, PathKey};
use crate::normalize::{normalize, passes_thresholds, QuestionObservation, QuestionSpec};
use crate::types::{decode_escalation, validate, Issue, Mode};
use serde_json::{Map, Value};
use std::fmt;
use std::sync::Arc;

/// Host-side bindings that the flow source leaves open.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionOptions {
    /// Model for judge nodes without a DSL model.
    pub model: Option<String>,
    /// Model for escalate nodes without a DSL model.
    pub escalation_model: Option<String>,
    /// Name of the judgment provider, recorded in the trace.
    pub provider: Option<String>,
    /// Name of the escalation provider (defaults to `provider`).
    pub escalation_provider: Option<String>,
    pub session_id: Option<String>,
    /// Record projected state values in the trace.
    pub include_state: bool,
}

impl SessionOptions {
    /// Reads `{ model?, escalationModel?, provider?, escalationProvider?, sessionId?, includeState? }`.
    pub fn from_json(value: &Value) -> Self {
        let text = |key: &str| get(value, key).and_then(Value::as_str).map(str::to_owned);
        SessionOptions {
            model: text("model"),
            escalation_model: text("escalationModel"),
            provider: text("provider"),
            escalation_provider: text("escalationProvider"),
            session_id: text("sessionId"),
            include_state: get(value, "includeState").and_then(Value::as_bool).unwrap_or(false),
        }
    }
}

/// What a judge node asks the host to send to a judgment provider.
#[derive(Clone, Debug, PartialEq)]
pub struct JudgmentRequest {
    pub node_id: String,
    pub model: Option<String>,
    /// Projected state from the node's allowlist. The only input data that leaves the process.
    pub state: Value,
    pub questions: Vec<(String, QuestionSpec)>,
    pub data_collection: String,
    pub session_id: Option<String>,
    /// Media values inside `state`, in projection order. Empty when the state carries no media.
    pub media: Vec<MediaRef>,
}

fn push_media(fields: &mut Vec<(&str, Value)>, media: &[MediaRef]) {
    if !media.is_empty() {
        fields.push(("media", media.iter().map(MediaRef::to_json).collect()));
    }
}

impl JudgmentRequest {
    pub fn to_json(&self) -> Value {
        let mut fields = vec![("nodeId", Value::from(self.node_id.clone()))];
        if let Some(model) = &self.model {
            fields.push(("model", Value::from(model.clone())));
        }
        fields.push(("state", self.state.clone()));
        fields.push(("dataCollection", Value::from(self.data_collection.clone())));
        if let Some(id) = &self.session_id {
            fields.push(("sessionId", Value::from(id.clone())));
        }
        push_media(&mut fields, &self.media);
        fields.push(("questions", object(self.questions.iter().map(|(name, q)| (name.clone(), q.to_json())))));
        object(fields)
    }
}

/// What an escalate node asks the host to send to a chat model.
#[derive(Clone, Debug, PartialEq)]
pub struct EscalateRequest {
    pub node_id: String,
    pub model: Option<String>,
    pub instructions: String,
    pub state: Value,
    /// JSON Schema the answer must satisfy.
    pub schema: Value,
    pub max_output_tokens: f64,
    pub data_collection: String,
    /// Media values inside `state`, in projection order.
    pub media: Vec<MediaRef>,
}

impl EscalateRequest {
    pub fn to_json(&self) -> Value {
        let mut fields = vec![("nodeId", Value::from(self.node_id.clone()))];
        if let Some(model) = &self.model {
            fields.push(("model", Value::from(model.clone())));
        }
        fields.extend([
            ("instructions", Value::from(self.instructions.clone())),
            ("state", self.state.clone()),
            ("schema", self.schema.clone()),
            ("maxOutputTokens", num(self.max_output_tokens)),
            ("dataCollection", Value::from(self.data_collection.clone())),
        ]);
        push_media(&mut fields, &self.media);
        object(fields)
    }
}

/// Provider metadata recorded in the trace.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ResponseMeta {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub id: Option<String>,
    /// `{ inputTokens?, cachedInputTokens?, outputTokens?, cost?, costEstimated? }`.
    pub usage: Option<Value>,
}

impl ResponseMeta {
    fn from_json(value: &Value) -> Self {
        let text = |key: &str| get(value, key).and_then(Value::as_str).map(str::to_owned);
        ResponseMeta { provider: text("provider"), model: text("model"), id: text("id"), usage: get(value, "usage").cloned() }
    }
}

/// Default for whether a failed call reached the provider.
fn attempted_by_default(code: &str) -> bool {
    !matches!(code, "invalid_request" | "unsupported" | "unsupported_media")
}

/// A judgment provider's reply, or the transport error the host hit.
#[derive(Clone, Debug, PartialEq)]
pub enum JudgmentResponse {
    /// Raw answers keyed by question name: `{ "type": "bool", "p": 0.9 }`,
    /// `{ "type": "choice" | "score", "probabilities": { ... } }`, or `{ "type": "refusal" }`.
    Answers { answers: Map<String, Value>, meta: ResponseMeta },
    /// `http`, `timeout`, `network`, `bad_json`, `provider_error`, `invalid_request`,
    /// `unsupported`, `unsupported_media`, `refusal`, or `aborted`. `attempted` defaults to whether a request was sent.
    Error { code: String, attempted: Option<bool> },
}

impl JudgmentResponse {
    /// Reads `{ "answers": {...}, provider?, model?, id?, usage? }` or `{ "error": code, attempted? }`.
    pub fn from_json(value: &Value) -> Self {
        if let Some(code) = get(value, "error") {
            return JudgmentResponse::Error {
                code: code.as_str().unwrap_or("provider_error").to_owned(),
                attempted: get(value, "attempted").and_then(Value::as_bool),
            };
        }
        let answers = get(value, "answers").and_then(Value::as_object).cloned().unwrap_or_default();
        JudgmentResponse::Answers { answers, meta: ResponseMeta::from_json(value) }
    }
}

/// An escalation model's reply, or the transport error the host hit.
#[derive(Clone, Debug, PartialEq)]
pub enum EscalationResponse {
    /// The model's raw text, which must be JSON matching the request schema. A non-record
    /// answer arrives in its `{ "value": ... }` envelope and is unwrapped here.
    Content { content: String, meta: ResponseMeta },
    /// The already-decoded content, shaped like the request schema (envelope included).
    Value { value: Value, meta: ResponseMeta },
    Error { code: String, attempted: Option<bool> },
}

impl EscalationResponse {
    /// Reads `{ "content": "..." }`, `{ "value": ... }`, or `{ "error": code, attempted? }`, plus metadata.
    pub fn from_json(value: &Value) -> Self {
        if let Some(code) = get(value, "error") {
            return EscalationResponse::Error {
                code: code.as_str().unwrap_or("provider_error").to_owned(),
                attempted: get(value, "attempted").and_then(Value::as_bool),
            };
        }
        let meta = ResponseMeta::from_json(value);
        match (get(value, "content"), get(value, "value")) {
            (Some(Value::String(content)), _) => EscalationResponse::Content { content: content.clone(), meta },
            (_, Some(v)) => EscalationResponse::Value { value: v.clone(), meta },
            _ => EscalationResponse::Error { code: "bad_json".into(), attempted: Some(true) },
        }
    }
}

/// Why a run stopped without an output.
#[derive(Clone, Debug, PartialEq)]
pub enum EvalError {
    /// The input does not match the flow's `input` block.
    Input { issues: Vec<Issue> },
    /// A judgment failed with no failure branch, or the host aborted.
    Execution { code: String, node_id: String },
    /// The source does not compile.
    Compile { diagnostics: Vec<Diagnostic> },
    /// The host broke the stepping protocol (e.g. supplied a response nobody asked for).
    Protocol { message: String },
}

impl fmt::Display for EvalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EvalError::Input { issues } => {
                let parts: Vec<String> = issues.iter().map(|i| format!("{} {}", i.path, i.message)).collect();
                write!(f, "Invalid jevy input: {}", parts.join("; "))
            }
            EvalError::Execution { code, node_id } => {
                let suffix = if code == "aborted" || code == "model_mismatch" { "" } else { " with no failure branch" };
                write!(f, "jevy stopped at \"{node_id}\" ({code}){suffix}")
            }
            EvalError::Compile { diagnostics } => {
                let codes: Vec<&str> = diagnostics.iter().filter(|d| d.is_error()).map(|d| d.code.as_str()).collect();
                write!(f, "jevy compilation failed: {}", codes.join(", "))
            }
            EvalError::Protocol { message } => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for EvalError {}

impl EvalError {
    pub fn to_json(&self) -> Value {
        let message = Value::from(self.to_string());
        match self {
            EvalError::Input { issues } => object([
                ("kind", Value::from("input")),
                ("message", message),
                ("issues", issues.iter().map(Issue::to_json).collect()),
            ]),
            EvalError::Execution { code, node_id } => object([
                ("kind", Value::from("execution")),
                ("message", message),
                ("code", Value::from(code.clone())),
                ("nodeId", Value::from(node_id.clone())),
            ]),
            EvalError::Compile { diagnostics } => object([
                ("kind", Value::from("compile")),
                ("message", message),
                ("diagnostics", diagnostics.iter().map(Diagnostic::to_json).collect()),
            ]),
            EvalError::Protocol { .. } => object([("kind", Value::from("protocol")), ("message", message)]),
        }
    }
}

/// The execution receipt: every judgment and every rule checked.
#[derive(Clone, Debug, PartialEq)]
pub struct Trace {
    pub flow_name: String,
    pub flow_version: String,
    pub judge_calls: u32,
    pub escalate_calls: u32,
    /// `None` when any attempted call had unknown cost.
    pub total_cost_usd: Option<f64>,
    /// Steps in the reference `TraceStep` shape (without wall-clock latency or memo hashes).
    pub steps: Vec<Value>,
}

impl Trace {
    pub fn to_json(&self) -> Value {
        object([
            ("steps", Value::Array(self.steps.clone())),
            ("totalCostUsd", self.total_cost_usd.map_or(Value::Null, num)),
            ("judgeCalls", Value::from(self.judge_calls)),
            ("escalateCalls", Value::from(self.escalate_calls)),
            ("flowName", Value::from(self.flow_name.clone())),
            ("flowVersion", Value::from(self.flow_version.clone())),
        ])
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    NeedJudgment(JudgmentRequest),
    NeedEscalation(EscalateRequest),
    Done { output: Value, trace: Trace },
    Failed(EvalError),
}

impl Step {
    pub fn to_json(&self) -> Value {
        match self {
            Step::NeedJudgment(request) => {
                object([("status", Value::from("need_judgment")), ("request", request.to_json())])
            }
            Step::NeedEscalation(request) => {
                object([("status", Value::from("need_escalation")), ("request", request.to_json())])
            }
            Step::Done { output, trace } => object([
                ("status", Value::from("done")),
                ("output", output.clone()),
                ("trace", trace.to_json()),
            ]),
            Step::Failed(error) => object([("status", Value::from("failed")), ("error", error.to_json())]),
        }
    }
}

struct Metrics {
    response_model: Option<String>,
    response_id: Option<String>,
    provider: Option<String>,
    usage: Option<Value>,
    cost_usd: Option<f64>,
    attempted: bool,
}

impl Metrics {
    fn from_meta(meta: ResponseMeta, fallback_provider: Option<String>) -> Self {
        let cost = meta.usage.as_ref().and_then(|u| get(u, "cost")).and_then(Value::as_f64);
        Metrics {
            response_model: meta.model,
            response_id: meta.id,
            provider: meta.provider.or(fallback_provider),
            usage: meta.usage,
            cost_usd: cost,
            attempted: true,
        }
    }

    fn failed(provider: Option<String>, attempted: bool) -> Self {
        Metrics {
            response_model: None,
            response_id: None,
            provider,
            usage: None,
            cost_usd: if attempted { None } else { Some(0.0) },
            attempted,
        }
    }

    fn fields(&self) -> Vec<(&'static str, Value)> {
        let usage_field = |key: &str| self.usage.as_ref().and_then(|u| get(u, key)).cloned().unwrap_or(Value::Null);
        let mut fields = vec![
            ("responseModel", opt_string(self.response_model.as_deref())),
            ("responseId", opt_string(self.response_id.as_deref())),
            ("provider", opt_string(self.provider.as_deref())),
        ];
        if let Some(usage) = &self.usage {
            fields.push(("usage", usage.clone()));
        }
        fields.extend([
            ("costUsd", self.cost_usd.map_or(Value::Null, num)),
            ("inputTokens", usage_field("inputTokens")),
            ("outputTokens", usage_field("outputTokens")),
            ("replayed", Value::from(false)),
            ("attempted", Value::from(self.attempted)),
        ]);
        fields
    }
}

enum CallResult {
    Judge { metrics: Metrics, observations: Map<String, Value>, error_code: Option<String> },
    Escalate { metrics: Metrics, result: Result<Value, String> },
}

struct Selection {
    output: Option<Value>,
    branch: String,
    target: Target,
    rules: Option<Vec<Value>>,
    answers: Option<Map<String, Value>>,
    answer: Option<Value>,
}

enum Phase {
    Ready,
    Waiting(Step, Value), // request and trace projection, evaluated once
    Finished(Step),
}

/// One run of a compiled flow over one input.
pub struct Session {
    flow: Arc<CompiledFlow>,
    options: SessionOptions,
    input: Value,
    bindings: Map<String, Value>,
    node_id: String,
    trace: Trace,
    phase: Phase,
}

fn rule(text: impl Into<String>, taken: bool) -> Value {
    object([("text", Value::from(text.into())), ("taken", Value::from(taken))])
}

fn return_id(node_id: &str, branch: &str) -> String {
    format!("{node_id}:return:{branch}")
}

fn next_id(node_id: &str, selection: &Selection) -> String {
    match &selection.target.kind {
        TargetKind::Goto(name) => name.clone(),
        TargetKind::Return(_) => return_id(node_id, &selection.branch),
    }
}

fn add_cost(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    Some(a? + b?)
}

fn label_json(question: &CompiledQuestion, default: &Scalar) -> Vec<(String, Value)> {
    let mut fields = vec![("label".to_owned(), default.to_json())];
    if matches!(question.spec, QuestionSpec::Score { .. }) {
        fields.push(("level".to_owned(), default.to_json()));
    }
    fields
}

/// Applies thresholds and defaults to one observation, producing the traced answer.
fn apply_answer(question: &CompiledQuestion, observation: &QuestionObservation) -> Option<Value> {
    match observation {
        QuestionObservation::Failure(_) => {
            let default = question.default.as_ref()?;
            let mut map = Map::new();
            for (k, v) in label_json(question, default) {
                map.insert(k, v);
            }
            map.insert("defaulted".into(), Value::from(true));
            map.insert("confident".into(), Value::from(false));
            Some(Value::Object(map))
        }
        QuestionObservation::Answer(answer) => {
            let confident = passes_thresholds(answer, question.min_confidence, question.min_margin);
            let Value::Object(mut map) = answer.to_json() else { unreachable!() };
            match (&question.default, confident) {
                (Some(default), false) => {
                    for (k, v) in label_json(question, default) {
                        map.insert(k, v);
                    }
                    map.insert("observedLabel".into(), answer.label.to_json());
                    map.insert("confident".into(), Value::from(false));
                    map.insert("defaulted".into(), Value::from(true));
                }
                _ => {
                    map.insert("confident".into(), Value::from(confident));
                    map.insert("defaulted".into(), Value::from(false));
                }
            }
            Some(Value::Object(map))
        }
    }
}

impl Session {
    /// Starts a run. Input validation happens on the first [`Session::step`].
    pub fn new(flow: impl Into<Arc<CompiledFlow>>, input: &Value, options: SessionOptions) -> Self {
        let flow = flow.into();
        let trace = Trace {
            flow_name: flow.name.clone(),
            flow_version: flow.version.clone(),
            judge_calls: 0,
            escalate_calls: 0,
            total_cost_usd: Some(0.0),
            steps: Vec::new(),
        };
        let mut bindings = Map::new();
        let checked = validate(&flow.input, input, Mode::Input, "$").and_then(|input| {
            for path in &flow.scan_paths {
                let list = path.split('.').try_fold(&input, get).and_then(Value::as_array);
                if list.is_some_and(|rows| rows.len() as f64 > flow.max_scan_items) {
                    return Err(vec![Issue { path: format!("$.{path}"), message: "Array exceeds max_scan_items".into() }]);
                }
            }
            let scope = EvalScope { input: &input, answer: None, questions: None, bindings: None, row: None };
            for b in &flow.bindings {
                bindings.insert(b.name.clone(), evaluate(&b.value, &scope));
            }
            Ok(input)
        });
        let (input, mut phase) = match checked {
            Ok(input) => (input, Phase::Ready),
            Err(issues) => (Value::Null, Phase::Finished(Step::Failed(EvalError::Input { issues }))),
        };
        let mut options = options;
        if let Some((judge, chat)) = &flow.priced_models {
            if matches!(phase, Phase::Ready) {
                for (id, node) in flow.nodes.iter() {
                    let conflict = match node {
                        CompiledNode::Judge { model: None, .. } => options.model.as_ref().is_some_and(|m| m != judge),
                        CompiledNode::Escalate { model: None, .. } => options.escalation_model.as_ref().is_some_and(|m| m != chat),
                        _ => false,
                    };
                    if conflict {
                        phase = Phase::Finished(Step::Failed(EvalError::Execution { code: "model_mismatch".into(), node_id: id.clone() }));
                        break;
                    }
                }
            }
            options.model = Some(judge.clone());
            options.escalation_model = Some(chat.clone());
        }
        Session { node_id: flow.start.clone(), flow, options, input, bindings, trace, phase }
    }

    pub fn flow(&self) -> &CompiledFlow {
        &self.flow
    }

    /// The trace so far (complete once the session is done).
    pub fn trace(&self) -> &Trace {
        &self.trace
    }

    /// Advances to the next request, or returns the pending request or final result again.
    pub fn step(&mut self) -> Step {
        match &self.phase {
            Phase::Ready => self.run(None),
            Phase::Waiting(step, _) | Phase::Finished(step) => step.clone(),
        }
    }

    /// Supplies the answer to a pending [`Step::NeedJudgment`].
    pub fn supply_judgment(&mut self, response: JudgmentResponse) -> Step {
        if !matches!(self.phase, Phase::Waiting(Step::NeedJudgment(_), _)) {
            return self.protocol_error("No judgment is pending");
        }
        let provider = self.options.provider.clone();
        let result = match response {
            JudgmentResponse::Answers { answers, meta } => {
                CallResult::Judge { metrics: Metrics::from_meta(meta, provider), observations: answers, error_code: None }
            }
            JudgmentResponse::Error { code, attempted } => CallResult::Judge {
                metrics: Metrics::failed(provider, attempted.unwrap_or_else(|| attempted_by_default(&code))),
                observations: Map::new(),
                error_code: Some(code),
            },
        };
        self.run(Some(result))
    }

    /// Supplies the answer to a pending [`Step::NeedEscalation`].
    pub fn supply_escalation(&mut self, response: EscalationResponse) -> Step {
        let Phase::Waiting(Step::NeedEscalation(_), _) = &self.phase else {
            return self.protocol_error("No escalation is pending");
        };
        let CompiledNode::Escalate { answer, .. } = self.flow.nodes.get(&self.node_id).expect("pending node") else {
            unreachable!()
        };
        let answer = answer.clone();
        let provider = self.escalation_provider();
        let decode = |value: Value| decode_escalation(&answer, &value).map_err(|_| "schema_violation".to_owned());
        let result = match response {
            EscalationResponse::Content { content, meta } => CallResult::Escalate {
                metrics: Metrics::from_meta(meta, provider),
                result: serde_json::from_str::<Value>(&content).map_err(|_| "bad_json".to_owned()).and_then(decode),
            },
            EscalationResponse::Value { value, meta } => {
                CallResult::Escalate { metrics: Metrics::from_meta(meta, provider), result: decode(value) }
            }
            EscalationResponse::Error { code, attempted } => CallResult::Escalate {
                metrics: Metrics::failed(provider, attempted.unwrap_or_else(|| attempted_by_default(&code))),
                result: Err(code),
            },
        };
        self.run(Some(result))
    }

    /// Supplies a JSON response to whichever request is pending.
    pub fn supply_json(&mut self, response: &Value) -> Step {
        match &self.phase {
            Phase::Waiting(Step::NeedJudgment(_), _) => self.supply_judgment(JudgmentResponse::from_json(response)),
            Phase::Waiting(Step::NeedEscalation(_), _) => self.supply_escalation(EscalationResponse::from_json(response)),
            _ => self.protocol_error("No request is pending"),
        }
    }

    /// Drives the session to completion with a synchronous host callback.
    pub fn run_with(
        mut self,
        mut judge: impl FnMut(&JudgmentRequest) -> JudgmentResponse,
        mut escalate: impl FnMut(&EscalateRequest) -> EscalationResponse,
    ) -> Result<(Value, Trace), EvalError> {
        let mut step = self.step();
        loop {
            step = match step {
                Step::NeedJudgment(request) => self.supply_judgment(judge(&request)),
                Step::NeedEscalation(request) => self.supply_escalation(escalate(&request)),
                Step::Done { output, trace } => return Ok((output, trace)),
                Step::Failed(error) => return Err(error),
            }
        }
    }

    fn escalation_provider(&self) -> Option<String> {
        self.options.escalation_provider.clone().or_else(|| self.options.provider.clone())
    }

    fn protocol_error(&mut self, message: &str) -> Step {
        let step = Step::Failed(EvalError::Protocol { message: message.into() });
        if let Phase::Finished(done) = &self.phase {
            return done.clone();
        }
        self.phase = Phase::Finished(step.clone());
        step
    }

    fn finish(&mut self, step: Step) -> Step {
        self.phase = Phase::Finished(step.clone());
        step
    }

    fn scope<'a>(&'a self, selection: &'a Selection) -> EvalScope<'a> {
        EvalScope {
            input: &self.input,
            bindings: Some(&self.bindings),
            row: None,
            answer: selection.answer.as_ref(),
            questions: selection.answers.as_ref(),
        }
    }

    fn arm_selection(&self, arms: &[Arm], answers: Option<Map<String, Value>>) -> (Selection, Value) {
        let mut rules = Vec::new();
        let scope = EvalScope { input: &self.input, bindings: Some(&self.bindings), row: None, answer: None, questions: answers.as_ref() };
        for (index, arm) in arms.iter().enumerate() {
            let taken = arm.test.as_ref().map_or(true, |test| evaluate(test, &scope) == Value::Bool(true));
            let text = arm.test.as_ref().map_or_else(|| "else".to_owned(), |t| format!("when {}", describe_expr(t)));
            rules.push(rule(text, taken));
            if taken {
                let (matched, branch) = match arm.test {
                    Some(_) => (Value::from(index), format!("when {}", index + 1)),
                    None => (Value::from("else"), "else".to_owned()),
                };
                let selection = Selection { output: None, branch, target: arm.target.clone(), rules: Some(rules), answers, answer: None };
                return (selection, matched);
            }
        }
        unreachable!("every arm list ends in else")
    }

    fn ordered_selection(&self, arms: &[Arm], after: usize, handler: &Target, answers: &Map<String, Value>, unresolved: &str) -> Selection {
        let scope = EvalScope { input: &self.input, bindings: Some(&self.bindings), row: None, answer: None, questions: Some(answers) };
        let mut rules = Vec::new();
        let mut blocked = unresolved.to_owned();
        for (index, arm) in arms.iter().take(after).enumerate() {
            let test = arm.test.as_ref().expect("handler precedes else");
            let text = format!("when {}", describe_expr(test));
            match evaluate_checked(test, &scope, true) {
                Err(q) => {
                    blocked = q;
                    break;
                }
                Ok(Value::Bool(true)) => {}
                _ => {
                    rules.push(rule(text, false));
                    continue;
                }
            }
            let output = match &arm.target.kind {
                TargetKind::Return(expr) => match evaluate_checked(expr, &scope, true) {
                    Ok(value) => Some(value),
                    Err(q) => {
                        blocked = q;
                        break;
                    }
                },
                _ => None,
            };
            rules.push(rule(text, true));
            return Selection {
                branch: format!("when {}", index + 1),
                target: arm.target.clone(),
                output,
                rules: Some(rules),
                answers: None,
                answer: None,
            };
        }
        rules.push(rule(format!("on uncertain ({blocked})"), true));
        Selection { branch: "on uncertain".into(), target: handler.clone(), output: None, rules: Some(rules), answers: None, answer: None }
    }

    fn projection(&self, state: &[Entry<Expr>], values: &Map<String, Value>, skipped: bool) -> Value {
        state
            .iter()
            .map(|item| {
                let mut fields = vec![
                    ("name", Value::from(item.name.clone())),
                    ("expression", Value::from(describe_expr(&item.value))),
                ];
                if self.options.include_state && !skipped {
                    fields.push(("value", values.get(&item.name).cloned().unwrap_or(Value::Null)));
                }
                object(fields)
            })
            .collect()
    }

    fn run(&mut self, mut incoming: Option<CallResult>) -> Step {
        loop {
            let flow = self.flow.clone();
            let node_id = self.node_id.clone();
            let node = flow.nodes.get(&node_id).expect("compiled targets exist");
            let selection = match node {
                CompiledNode::Guard { arms } => {
                    let (selection, matched) = self.arm_selection(arms, None);
                    let step = object([
                        ("kind", Value::from("guard")),
                        ("nodeId", Value::from(node_id.clone())),
                        ("matchedArm", matched),
                        ("rules", Value::Array(selection.rules.clone().unwrap_or_default())),
                        ("next", Value::from(next_id(&node_id, &selection))),
                    ]);
                    self.trace.steps.push(step);
                    selection
                }
                CompiledNode::Leaf { target } => {
                    Selection { output: None, branch: "return".into(), target: target.clone(), rules: None, answers: None, answer: None }
                }
                CompiledNode::Judge { model, state, state_types, .. }
                | CompiledNode::Escalate { model, state, state_types, .. } => {
                    let judge = matches!(node, CompiledNode::Judge { .. });
                    let model = model.clone().or_else(|| {
                        if judge {
                            self.options.model.clone()
                        } else {
                            self.options.escalation_model.clone()
                        }
                    });
                    let (projection, result) = if let Some(result) = incoming.take() {
                        let Phase::Waiting(_, projection) = &mut self.phase else { unreachable!() };
                        (projection.take(), result)
                    } else {
                        let scope =
                            EvalScope { input: &self.input, bindings: Some(&self.bindings), row: None, answer: None, questions: None };
                        let mut values = Map::new();
                        let mut media = Vec::new();
                        for (item, ty) in state.iter().zip(state_types) {
                            let (value, resolved) = resolve_state(&item.value, ty, &scope);
                            find_media(&resolved, &value, vec![PathKey::Key(item.name.clone())], &mut media);
                            values.insert(item.name.clone(), value);
                        }
                        let values_json = Value::Object(values.clone());
                        let skipped = state_tokens(&values_json, &media) > flow.max_state_tokens;
                        // Traces summarize media (`<image image/png 42 KB>`) rather than copying base64 payloads.
                        let traced = if media.is_empty() { values.clone() } else { summarize_media(&values, &media) };
                        let projection = self.projection(state, &traced, skipped);
                        let provider = if judge { self.options.provider.clone() } else { self.escalation_provider() };
                        let result = if skipped {
                            let metrics = Metrics { cost_usd: Some(0.0), ..Metrics::failed(provider, false) };
                            if judge {
                                CallResult::Judge { metrics, observations: Map::new(), error_code: Some("state_too_large".into()) }
                            } else {
                                CallResult::Escalate { metrics, result: Err("state_too_large".into()) }
                            }
                        } else {
                            let step = match node {
                                CompiledNode::Judge { questions, .. } => Step::NeedJudgment(JudgmentRequest {
                                    node_id: node_id.clone(),
                                    model,
                                    state: values_json,
                                    questions: questions.iter().map(|q| (q.name.clone(), q.spec.clone())).collect(),
                                    data_collection: flow.data_collection.clone(),
                                    session_id: self.options.session_id.clone(),
                                    media,
                                }),
                                CompiledNode::Escalate { ask, schema, max_output_tokens, .. } => Step::NeedEscalation(EscalateRequest {
                                    node_id: node_id.clone(),
                                    model,
                                    instructions: ask.clone(),
                                    state: values_json,
                                    schema: schema.clone(),
                                    max_output_tokens: *max_output_tokens,
                                    data_collection: flow.data_collection.clone(),
                                    media,
                                }),
                                _ => unreachable!(),
                            };
                            self.phase = Phase::Waiting(step.clone(), projection);
                            return step;
                        };
                        (projection, result)
                    };
                    self.phase = Phase::Ready;
                    match self.observe(node, &node_id, model, projection, result) {
                        Ok(selection) => selection,
                        Err(error) => return self.finish(Step::Failed(error)),
                    }
                }
            };

            let TargetKind::Return(expr) = &selection.target.kind else {
                self.node_id = selection.target.goto_name().expect("goto").to_owned();
                continue;
            };
            let value = selection.output.as_ref().cloned().unwrap_or_else(|| evaluate(expr, &self.scope(&selection)));
            let output = match validate(&flow.output, &value, Mode::Output, "$") {
                Ok(output) => output,
                Err(_) => {
                    return self.finish(Step::Failed(EvalError::Protocol {
                        message: "Output violated compiler invariant".into(),
                    }))
                }
            };
            self.trace.steps.push(object([
                ("kind", Value::from("return")),
                ("nodeId", Value::from(node_id.clone())),
                ("output", output.clone()),
            ]));
            return self.finish(Step::Done { output, trace: self.trace.clone() });
        }
    }

    fn observe(
        &mut self,
        node: &CompiledNode,
        node_id: &str,
        model: Option<String>,
        projection: Value,
        result: CallResult,
    ) -> Result<Selection, EvalError> {
        let aborted = |code: &Option<String>| code.as_deref() == Some("aborted");
        let simple = |branch: &str, target: &Target| Selection {
            output: None,
            branch: branch.into(),
            target: target.clone(),
            rules: None,
            answers: None,
            answer: None,
        };
        let (metrics, cancelled) = match &result {
            CallResult::Judge { metrics, error_code, .. } => (metrics, aborted(error_code)),
            CallResult::Escalate { metrics, result } => (metrics, matches!(result, Err(e) if e == "aborted")),
        };
        if self.flow.priced_models.is_some() && !cancelled && metrics.response_model.is_some() && metrics.response_model != model {
            return Err(EvalError::Execution { code: "model_mismatch".into(), node_id: node_id.into() });
        }
        match (node, result) {
            (
                CompiledNode::Judge { questions, uncertain, error, routing, .. },
                CallResult::Judge { metrics, observations, error_code },
            ) => {
                if aborted(&error_code) {
                    return Err(EvalError::Execution { code: "aborted".into(), node_id: node_id.into() });
                }
                let mut answers = Map::new();
                let mut failed: Vec<(String, String)> = Vec::new();
                let mut missing = error_code.is_some();
                for question in questions {
                    if let Some(code) = &error_code {
                        failed.push((question.name.clone(), code.clone()));
                        continue;
                    }
                    let observed = normalize(observations.get(&question.name), &question.spec);
                    if let QuestionObservation::Failure(code) = &observed {
                        failed.push((question.name.clone(), code.clone()));
                        if error.is_some() || code == "refusal" {
                            missing = true;
                            continue;
                        }
                    }
                    match apply_answer(question, &observed) {
                        Some(answer) => {
                            answers.insert(question.name.clone(), answer);
                        }
                        None => missing = true,
                    }
                }
                let failure = (error_code.is_some() || !failed.is_empty()).then(|| {
                    let code = error_code.clone().unwrap_or_else(|| {
                        if failed.len() == 1 {
                            failed[0].1.clone()
                        } else {
                            "question_failure".into()
                        }
                    });
                    let mut fields = vec![
                        ("code", Value::from(code)),
                        ("questions", failed.iter().map(|(n, _)| Value::from(n.clone())).collect()),
                        ("details", object(failed.iter().map(|(n, c)| (n.clone(), Value::from(c.clone()))))),
                    ];
                    if error_code.is_some() {
                        fields.push(("request", Value::from(true)));
                    }
                    object(fields)
                });
                let unresolved =
                    questions.iter().find(|q| answers.get(&q.name).is_some_and(|a| a["confident"] == false && a["defaulted"] == false));
                let selection = if missing {
                    match (error, uncertain) {
                        (Some(error), _) => simple("on error", error),
                        (None, Some(uncertain)) => simple("on uncertain", uncertain),
                        (None, None) => {
                            let code = failure
                                .as_ref()
                                .and_then(|f| get(f, "code"))
                                .and_then(Value::as_str)
                                .unwrap_or("missing_answer")
                                .to_owned();
                            return Err(EvalError::Execution { code, node_id: node_id.into() });
                        }
                    }
                } else if let (Some(q), Some(handler)) = (unresolved, uncertain) {
                    match routing {
                        crate::ast::Routing::Route { arms, uncertain_after: Some(after) } => {
                            self.ordered_selection(arms, *after, handler, &answers, &q.name)
                        }
                        _ => simple("on uncertain", handler),
                    }
                } else {
                    match routing {
                        crate::ast::Routing::Match { question, branches } => {
                            let label = get(&answers[&question.name], "label").cloned().unwrap_or(Value::Null);
                            let branch = branches
                                .iter()
                                .find(|b| label.as_str() == Some(b.name.as_str()))
                                .expect("match is exhaustive");
                            Selection {
                                output: None,
                                branch: branch.name.clone(),
                                target: branch.value.clone(),
                                rules: Some(vec![rule(format!("match {} = {}", question.name, stringify(&label)), true)]),
                                answers: Some(answers.clone()),
                                answer: None,
                            }
                        }
                        crate::ast::Routing::Route { arms, .. } => self.arm_selection(arms, Some(answers.clone())).0,
                    }
                };
                let mut fields = metrics.fields();
                fields.extend([
                    ("kind", Value::from("judge")),
                    ("nodeId", Value::from(node_id)),
                    ("model", opt_string(model.as_deref())),
                    ("answers", Value::Object(answers)),
                    ("projection", projection),
                    ("rules", Value::Array(selection.rules.clone().unwrap_or_else(|| vec![rule(&selection.branch, true)]))),
                    ("uncertainTriggered", Value::from(selection.branch == "on uncertain")),
                    ("matchedBranch", Value::from(selection.branch.clone())),
                    ("next", Value::from(next_id(node_id, &selection))),
                ]);
                if let Some(failure) = failure {
                    fields.push(("failure", failure));
                }
                self.trace.steps.push(object(fields));
                self.trace.judge_calls += u32::from(metrics.attempted);
                self.trace.total_cost_usd = add_cost(self.trace.total_cost_usd, metrics.cost_usd);
                Ok(selection)
            }
            (CompiledNode::Escalate { then, error, .. }, CallResult::Escalate { metrics, result }) => {
                if let Err(code) = &result {
                    if code == "aborted" {
                        return Err(EvalError::Execution { code: "aborted".into(), node_id: node_id.into() });
                    }
                }
                let selection = match &result {
                    Ok(value) => Selection {
                        output: None,
                        branch: "then".into(),
                        target: then.clone(),
                        rules: None,
                        answers: None,
                        answer: Some(value.clone()),
                    },
                    Err(_) => simple("on error", error),
                };
                let mut fields = metrics.fields();
                match &result {
                    Ok(value) => fields.push(("value", value.clone())),
                    Err(code) => fields.push(("errorCode", Value::from(code.clone()))),
                }
                fields.extend([
                    ("kind", Value::from("escalate")),
                    ("nodeId", Value::from(node_id)),
                    ("model", opt_string(model.as_deref())),
                    ("projection", projection),
                    ("rules", Value::Array(vec![rule(&selection.branch, true)])),
                    ("succeeded", Value::from(result.is_ok())),
                    ("matchedBranch", Value::from(selection.branch.clone())),
                    ("next", Value::from(next_id(node_id, &selection))),
                ]);
                self.trace.steps.push(object(fields));
                self.trace.escalate_calls += u32::from(metrics.attempted);
                self.trace.total_cost_usd = add_cost(self.trace.total_cost_usd, metrics.cost_usd);
                Ok(selection)
            }
            _ => Err(EvalError::Protocol { message: "Response kind does not match the pending request".into() }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compile, CompilePolicy};
    use serde_json::json;

    const SCALAR: &str = r#"flow Pick 0.2.0 {}
input { text: string }
output: "red" | "blue"
start -> read
judge read {
  state: [input.text]
  warm: bool { ask: "Is this warm?" min_confidence: 0.8 }
  on uncertain -> retry
  on error -> return "blue"
  route { when warm -> return "red" else -> return "blue" }
}
escalate retry { state: [input.text] ask: "Pick a color." returns: output on error -> return "blue" }"#;

    fn session(source: &str) -> (Session, Step) {
        let flow = compile(source, &CompilePolicy::default()).expect("compiles");
        let mut session = Session::new(flow, &json!({ "text": "sunset" }), SessionOptions::default());
        let step = session.step();
        (session, step)
    }

    fn judged(p: f64) -> (Session, Step) {
        let (mut session, _) = session(SCALAR);
        let step = session.supply_judgment(JudgmentResponse::from_json(&json!({ "answers": { "warm": { "type": "bool", "p": p } } })));
        (session, step)
    }

    fn escalated(response: Value) -> Value {
        let (mut session, step) = judged(0.6);
        let Step::NeedEscalation(request) = step else { panic!("expected an escalation") };
        assert_eq!(
            request.schema,
            json!({ "type": "object", "properties": { "value": { "type": "string", "enum": ["red", "blue"] } },
              "required": ["value"], "additionalProperties": false })
        );
        match session.supply_escalation(EscalationResponse::from_json(&response)) {
            Step::Done { output, trace } => {
                let escalate = trace.steps.iter().find(|s| get(s, "kind") == Some(&json!("escalate"))).unwrap();
                json!([output, get(escalate, "errorCode"), get(escalate, "value")])
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn scalar_outputs_return_directly() {
        let Step::Done { output, trace } = judged(0.95).1 else { panic!("expected done") };
        assert_eq!(output, json!("red"));
        assert_eq!(trace.steps.last(), Some(&json!({ "kind": "return", "nodeId": "read", "output": "red" })));
    }

    #[test]
    fn scalar_escalations_unwrap_their_envelope() {
        assert_eq!(escalated(json!({ "content": r#"{"value":"red"}"# })), json!(["red", null, "red"]));
        assert_eq!(escalated(json!({ "value": { "value": "red" } })), json!(["red", null, "red"]));
        assert_eq!(escalated(json!({ "content": r#""red""# })), json!(["blue", "schema_violation", null]));
        assert_eq!(escalated(json!({ "content": r#"{"value":"green"}"# })), json!(["blue", "schema_violation", null]));
    }

    #[test]
    fn record_escalations_are_not_wrapped() {
        let source = SCALAR
            .replace(r#"output: "red" | "blue""#, r#"output { color: "red" | "blue" }"#)
            .replace(r#"return "red""#, r#"return { color: "red" }"#)
            .replace(r#"return "blue""#, r#"return { color: "blue" }"#);
        let (mut session, _) = session(&source);
        let step = session.supply_judgment(JudgmentResponse::from_json(&json!({ "answers": { "warm": { "type": "bool", "p": 0.6 } } })));
        let Step::NeedEscalation(request) = step else { panic!("expected an escalation") };
        assert_eq!(get(&request.schema, "required"), Some(&json!(["color"])));
        let Step::Done { output, .. } = session.supply_escalation(EscalationResponse::from_json(&json!({ "content": r#"{"color":"red"}"# })))
        else {
            panic!("expected done")
        };
        assert_eq!(output, json!({ "color": "red" }));
    }
}
