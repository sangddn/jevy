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
//!         Step::NeedEscalation(_) | Step::NeedProbe(_) | Step::Suspended { .. } => unreachable!(),
//!         Step::Done { output, .. } => break output,
//!         Step::Failed(error) => panic!("{error}"),
//!     };
//! };
//! assert_eq!(output, json!({ "urgent": true }));
//! ```

use crate::ast::{Arm, Entry, Expr, Scalar, Target, TargetKind};
use crate::check::{CompiledFlow, CompiledNode, CompiledQuestion, PROBE_ERROR_CODES};
use crate::diagnostics::Diagnostic;
use crate::expr::{describe_expr, evaluate_checked, EvalScope, ExprError};
use crate::json::{get, is_valid_iso_timestamp, num, object, opt_string, sha256_canonical, stringify};
use crate::media::{find_media, resolve_state, state_tokens, summarize_media, MediaRef, PathKey};
use crate::normalize::{normalize, passes_thresholds, QuestionObservation, QuestionSpec};
use crate::types::{decode_escalation, validate, Issue, Mode};
use serde_json::{Map, Value};
use std::fmt;
use std::sync::Arc;

pub const DEFAULT_MAX_CHECKPOINT_BYTES: usize = 65536;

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
    /// Name of the probe provider, recorded in the trace.
    pub probe_provider: Option<String>,
    pub session_id: Option<String>,
    /// Optional host-supplied run identifier included in waitToken and probe idempotencyKey.
    pub run_id: Option<String>,
    /// Optional ISO-8601 timestamp for deterministic checkpoint `suspendedAt`.
    pub now: Option<String>,
    /// Maximum serialized checkpoint size in UTF-8 bytes (default 65536).
    pub max_checkpoint_bytes: Option<usize>,
    /// Record projected state values in the trace.
    pub include_state: bool,
}

impl SessionOptions {
    /// Reads `{ model?, escalationModel?, provider?, escalationProvider?, probeProvider?, sessionId?, runId?, now?, maxCheckpointBytes?, includeState? }`.
    pub fn from_json(value: &Value) -> Self {
        let text = |key: &str| get(value, key).and_then(Value::as_str).map(str::to_owned);
        SessionOptions {
            model: text("model"),
            escalation_model: text("escalationModel"),
            provider: text("provider"),
            escalation_provider: text("escalationProvider"),
            probe_provider: text("probeProvider"),
            session_id: text("sessionId"),
            run_id: text("runId"),
            now: text("now"),
            max_checkpoint_bytes: get(value, "maxCheckpointBytes").and_then(Value::as_u64).map(|n| n as usize),
            include_state: get(value, "includeState").and_then(Value::as_bool).unwrap_or(false),
        }
    }
}

/// Deterministic wait token matching TypeScript `computeWaitToken`.
pub fn compute_wait_token(run_id: Option<&str>, flow_name: &str, current_node: &str, resumes: u64) -> String {
    sha256_canonical(&Value::Array(vec![
        Value::from(run_id.unwrap_or("")),
        Value::from(flow_name),
        Value::from(current_node),
        Value::from(resumes),
    ]))
}

/// Deterministic probe idempotency key matching TypeScript `computeProbeIdempotencyKey`.
pub fn compute_probe_idempotency_key(
    run_id: Option<&str>,
    flow_name: &str,
    node_id: &str,
    resumes: u64,
    params: &Value,
) -> String {
    sha256_canonical(&Value::Array(vec![
        Value::from(run_id.unwrap_or("")),
        Value::from(flow_name),
        Value::from(node_id),
        Value::from(resumes),
        params.clone(),
    ]))
}

/// What a probe node asks the host to fetch from an external read-only source.
#[derive(Clone, Debug, PartialEq)]
pub struct ProbeRequest {
    pub node_id: String,
    pub source: String,
    pub params: Value,
    pub schema: Value,
    pub data_collection: String,
    pub idempotency_key: String,
}

impl ProbeRequest {
    pub fn to_json(&self) -> Value {
        object([
            ("nodeId", Value::from(self.node_id.clone())),
            ("source", Value::from(self.source.clone())),
            ("params", self.params.clone()),
            ("schema", self.schema.clone()),
            ("dataCollection", Value::from(self.data_collection.clone())),
            ("idempotencyKey", Value::from(self.idempotency_key.clone())),
        ])
    }
}

fn default_retryable(code: &str) -> bool {
    matches!(code, "source_error" | "timeout" | "rate_limited" | "network")
}

fn to_probe_error_code(code: &str) -> String {
    if PROBE_ERROR_CODES.contains(&code) {
        code.to_owned()
    } else {
        "source_error".to_owned()
    }
}

/// A probe adapter's reply, or the error the host hit.
#[derive(Clone, Debug, PartialEq)]
pub enum ProbeResponse {
    Ok { value: Value, receipt_id: Option<String>, meta: ResponseMeta },
    Error {
        code: String,
        retryable: Option<bool>,
        receipt_id: Option<String>,
        attempted: Option<bool>,
        meta: ResponseMeta,
    },
}

impl ProbeResponse {
    /// Reads `{ outcome: { status: "ok", value, receiptId? } | { status: "error", code, retryable?, receiptId? }, provider?, id?, usage? }`,
    /// or shorthand `{ value, ... }` / `{ error: code, retryable?, attempted?, ... }`.
    pub fn from_json(value: &Value) -> Self {
        let meta = ResponseMeta::from_json(value);
        if let Some(outcome) = get(value, "outcome") {
            let status = get(outcome, "status").and_then(Value::as_str);
            let receipt_id = get(outcome, "receiptId").and_then(Value::as_str).map(str::to_owned).or_else(|| meta.id.clone());
            if status == Some("ok") {
                return ProbeResponse::Ok {
                    value: get(outcome, "value").cloned().unwrap_or(Value::Null),
                    receipt_id,
                    meta,
                };
            }
            let code = to_probe_error_code(get(outcome, "code").and_then(Value::as_str).unwrap_or("source_error"));
            let attempted = get(value, "attempted").and_then(Value::as_bool).or(Some(code != "unsupported"));
            return ProbeResponse::Error {
                code,
                retryable: get(outcome, "retryable").and_then(Value::as_bool),
                receipt_id,
                attempted,
                meta,
            };
        }
        if let Some(code) = get(value, "error") {
            let code = to_probe_error_code(code.as_str().unwrap_or("source_error"));
            let receipt_id = get(value, "receiptId").and_then(Value::as_str).map(str::to_owned).or_else(|| meta.id.clone());
            return ProbeResponse::Error {
                attempted: get(value, "attempted").and_then(Value::as_bool).or(Some(code != "unsupported")),
                code,
                retryable: get(value, "retryable").and_then(Value::as_bool),
                receipt_id,
                meta,
            };
        }
        let receipt_id = get(value, "receiptId").and_then(Value::as_str).map(str::to_owned).or_else(|| meta.id.clone());
        if let Some(v) = get(value, "value") {
            return ProbeResponse::Ok { value: v.clone(), receipt_id, meta };
        }
        ProbeResponse::Error {
            code: "bad_json".into(),
            retryable: Some(false),
            receipt_id,
            attempted: Some(true),
            meta,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResumeTriggerEvent {
    pub name: String,
    pub schema: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResumeTrigger {
    pub after_ms: Option<u64>,
    pub deadline_at: Option<String>,
    pub events: Vec<ResumeTriggerEvent>,
    pub cancellable: bool,
}

impl ResumeTrigger {
    pub fn to_json(&self) -> Value {
        let mut fields = Vec::new();
        if let Some(ms) = self.after_ms {
            fields.push(("afterMs", Value::from(ms)));
        }
        if let Some(d) = &self.deadline_at {
            fields.push(("deadlineAt", Value::from(d.clone())));
        }
        if !self.events.is_empty() {
            let evs = self
                .events
                .iter()
                .map(|e| {
                    let mut ef = vec![("name", Value::from(e.name.clone()))];
                    if let Some(s) = &e.schema {
                        ef.push(("schema", s.clone()));
                    }
                    object(ef)
                })
                .collect();
            fields.push(("events", Value::Array(evs)));
        }
        fields.push(("cancellable", Value::from(self.cancellable)));
        object(fields)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CheckpointUsage {
    pub judge_calls: u32,
    pub escalate_calls: u32,
    pub probe_calls: u32,
    pub total_cost_usd: Option<f64>,
}

impl CheckpointUsage {
    pub fn to_json(&self) -> Value {
        object([
            ("judgeCalls", Value::from(self.judge_calls)),
            ("escalateCalls", Value::from(self.escalate_calls)),
            ("probeCalls", Value::from(self.probe_calls)),
            ("totalCostUsd", self.total_cost_usd.map_or(Value::Null, num)),
        ])
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Checkpoint {
    pub checkpoint_version: u32,
    pub flow_name: String,
    pub flow_version: String,
    pub flow_hash: String,
    pub run_id: Option<String>,
    pub current_node: String,
    pub input: Value,
    pub store: Value,
    pub resumes: u64,
    pub usage: CheckpointUsage,
    pub resume_trigger: ResumeTrigger,
    pub suspended_at: String,
    pub wait_token: String,
}

impl Checkpoint {
    pub fn to_json(&self) -> Value {
        let mut fields = vec![
            ("checkpointVersion", Value::from(self.checkpoint_version)),
            ("flowName", Value::from(self.flow_name.clone())),
            ("flowVersion", Value::from(self.flow_version.clone())),
            ("flowHash", Value::from(self.flow_hash.clone())),
        ];
        if let Some(run_id) = &self.run_id {
            fields.push(("runId", Value::from(run_id.clone())));
        }
        fields.extend([
            ("currentNode", Value::from(self.current_node.clone())),
            ("input", self.input.clone()),
            ("store", self.store.clone()),
            ("resumes", Value::from(self.resumes)),
            ("usage", self.usage.to_json()),
            ("resumeTrigger", self.resume_trigger.to_json()),
            ("suspendedAt", Value::from(self.suspended_at.clone())),
            ("waitToken", Value::from(self.wait_token.clone())),
        ]);
        object(fields)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum ResumeInput {
    Timer { fired_at: Option<String> },
    Deadline { fired_at: Option<String> },
    Cancel { reason: Option<String> },
    Event { name: String, payload: Value, event_id: Option<String> },
}

impl ResumeInput {
    pub fn from_json(value: &Value) -> Result<Self, Vec<Issue>> {
        let text = |key: &str| get(value, key).and_then(Value::as_str).map(str::to_owned);
        match get(value, "kind").and_then(Value::as_str) {
            Some("timer") => Ok(ResumeInput::Timer { fired_at: text("firedAt") }),
            Some("deadline") => Ok(ResumeInput::Deadline { fired_at: text("firedAt") }),
            Some("cancel") => Ok(ResumeInput::Cancel { reason: text("reason") }),
            Some("event") => {
                let Some(name) = text("name") else {
                    return Err(vec![Issue { path: "$.resume.name".into(), message: "Expected an event name".into() }]);
                };
                Ok(ResumeInput::Event {
                    name,
                    payload: get(value, "payload").cloned().unwrap_or(Value::Null),
                    event_id: text("eventId"),
                })
            }
            _ => Err(vec![Issue { path: "$.resume.kind".into(), message: "Unknown resume kind".into() }]),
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
                let direct = matches!(
                    code.as_str(),
                    "aborted" | "model_mismatch" | "suspended" | "invalid_wait"
                        | "checkpoint_too_large" | "resume_limit" | "arithmetic_overflow"
                );
                let suffix = if direct { "" } else { " with no failure branch" };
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
    pub probe_calls: Option<u32>,
    /// `None` when any attempted call had unknown cost.
    pub total_cost_usd: Option<f64>,
    /// Steps in the reference `TraceStep` shape (without wall-clock latency or memo hashes).
    pub steps: Vec<Value>,
}

impl Trace {
    pub fn to_json(&self) -> Value {
        let mut fields = vec![
            ("steps", Value::Array(self.steps.clone())),
            ("totalCostUsd", self.total_cost_usd.map_or(Value::Null, num)),
            ("judgeCalls", Value::from(self.judge_calls)),
            ("escalateCalls", Value::from(self.escalate_calls)),
            ("flowName", Value::from(self.flow_name.clone())),
            ("flowVersion", Value::from(self.flow_version.clone())),
        ];
        if let Some(probes) = self.probe_calls {
            fields.push(("probeCalls", Value::from(probes)));
        }
        object(fields)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    NeedJudgment(JudgmentRequest),
    NeedEscalation(EscalateRequest),
    NeedProbe(ProbeRequest),
    Suspended { checkpoint: Checkpoint, trace: Trace },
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
            Step::NeedProbe(request) => {
                object([("status", Value::from("need_probe")), ("request", request.to_json())])
            }
            Step::Suspended { checkpoint, trace } => object([
                ("status", Value::from("suspended")),
                ("checkpoint", checkpoint.to_json()),
                ("trace", trace.to_json()),
            ]),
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
    Probe {
        metrics: Metrics,
        idempotency_key: String,
        receipt_id: Option<String>,
        result: Result<Value, (String, bool)>,
    },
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
    store: Value,
    bindings: Map<String, Value>,
    locals: Map<String, Value>,
    resumes: u64,
    run_id: Option<String>,
    prior_usage: CheckpointUsage,
    pending_resume: Option<ResumeInput>,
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
        TargetKind::Goto { name, .. } => name.clone(),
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

fn validate_checkpoint(flow: &CompiledFlow, raw: &Value) -> Result<(String, Value, Value, u64, Option<String>, CheckpointUsage), Vec<Issue>> {
    let fail = |path: &str, message: &str| Err(vec![Issue { path: path.into(), message: message.into() }]);
    let Some(map) = raw.as_object() else {
        return fail("$.checkpoint", "Expected a checkpoint object");
    };
    if map.get("checkpointVersion").and_then(Value::as_u64) != Some(1) {
        return fail("$.checkpoint.checkpointVersion", "Expected checkpointVersion 1");
    }
    if map.get("flowName").and_then(Value::as_str) != Some(flow.name.as_str()) {
        return fail("$.checkpoint.flowName", &format!("Expected flow \"{}\"", flow.name));
    }
    let Some(current_node) = map.get("currentNode").and_then(Value::as_str) else {
        return fail("$.checkpoint.currentNode", "Expected a node name");
    };
    if !matches!(flow.nodes.get(current_node), Some(CompiledNode::Wait { .. })) {
        return fail("$.checkpoint.currentNode", &format!("Unknown wait node \"{current_node}\""));
    }
    let Some(resumes) = map.get("resumes").and_then(Value::as_u64) else {
        return fail("$.checkpoint.resumes", "Expected a non-negative integer");
    };
    let Some(input) = map.get("input").filter(|v| v.is_object()) else {
        return fail("$.checkpoint.input", "Expected an input record");
    };
    let store = match map.get("store") {
        None => Value::Object(Map::new()),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return fail("$.checkpoint.store", "Expected a store record"),
    };
    let Some(u) = map.get("usage").and_then(Value::as_object) else {
        return fail("$.checkpoint.usage", "Expected usage metadata");
    };
    let u32_field = |key: &str| {
        u.get(key)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| vec![Issue { path: format!("$.checkpoint.usage.{key}"), message: "Expected a non-negative integer".into() }])
    };
    let judge_calls = u32_field("judgeCalls")?;
    let escalate_calls = u32_field("escalateCalls")?;
    let probe_calls = u32_field("probeCalls")?;
    let total_cost_usd = match u.get("totalCostUsd") {
        Some(Value::Null) => None,
        Some(v) => match v.as_f64().filter(|n| n.is_finite()) {
            Some(n) => Some(n),
            None => return fail("$.checkpoint.usage.totalCostUsd", "Expected a finite number or null"),
        },
        None => return fail("$.checkpoint.usage.totalCostUsd", "Expected a finite number or null"),
    };
    let run_id = match map.get("runId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return fail("$.checkpoint.runId", "Expected a string"),
    };
    Ok((
        current_node.to_owned(),
        input.clone(),
        store,
        resumes,
        run_id,
        CheckpointUsage { judge_calls, escalate_calls, probe_calls, total_cost_usd },
    ))
}

fn flow_semantic_hash(flow: &CompiledFlow) -> String {
    let nodes: Vec<Value> = flow.nodes.iter().map(|(name, node)| object([("name", Value::from(name.clone())), ("kind", Value::from(node.kind()))])).collect();
    sha256_canonical(&object([
        ("name", Value::from(flow.name.clone())),
        ("version", Value::from(flow.version.clone())),
        ("start", Value::from(flow.start.clone())),
        ("dataCollection", Value::from(flow.data_collection.clone())),
        ("nodes", Value::Array(nodes)),
    ]))
}

impl Session {
    /// Starts a run. Input validation happens on the first [`Session::step`].
    pub fn new(flow: impl Into<Arc<CompiledFlow>>, input: &Value, options: SessionOptions) -> Self {
        Self::init(flow.into(), input, None, None, options)
    }

    /// Resumes a suspended flow from a serialized checkpoint and wakeup input.
    pub fn resume(
        flow: impl Into<Arc<CompiledFlow>>,
        checkpoint: &Value,
        resume: &Value,
        options: SessionOptions,
    ) -> Self {
        Self::init(flow.into(), &Value::Null, Some(checkpoint), Some(resume), options)
    }

    fn init(
        flow: Arc<CompiledFlow>,
        raw_input: &Value,
        checkpoint_json: Option<&Value>,
        resume_json: Option<&Value>,
        mut options: SessionOptions,
    ) -> Self {
        let has_probes = flow.nodes.values().any(|n| matches!(n, CompiledNode::Probe { .. }));
        let trace = Trace {
            flow_name: flow.name.clone(),
            flow_version: flow.version.clone(),
            judge_calls: 0,
            escalate_calls: 0,
            probe_calls: has_probes.then_some(0),
            total_cost_usd: Some(0.0),
            steps: Vec::new(),
        };
        let mut node_id = flow.start.clone();
        let mut resumes = 0u64;
        let mut run_id = options.run_id.clone();
        let mut prior_usage = CheckpointUsage { judge_calls: 0, escalate_calls: 0, probe_calls: 0, total_cost_usd: Some(0.0) };
        let mut pending_resume = None;
        let mut bindings = Map::new();

        let checked = (|| -> Result<(Value, Value), Vec<Issue>> {
            let (input_val, raw_store) = if let Some(cp) = checkpoint_json {
                let (cnode, cinput, cstore, cresumes, crun_id, cusage) = validate_checkpoint(&flow, cp)?;
                let rinput = ResumeInput::from_json(resume_json.unwrap_or(&Value::Null))?;
                node_id = cnode;
                resumes = cresumes;
                if crun_id.is_some() {
                    run_id = crun_id;
                }
                prior_usage = cusage;
                pending_resume = Some(rinput);
                (cinput, Some(cstore))
            } else {
                (raw_input.clone(), None)
            };
            let input = validate(&flow.input, &input_val, Mode::Input, "$")?;
            for path in &flow.scan_paths {
                let list = path.split('.').try_fold(&input, get).and_then(Value::as_array);
                if list.is_some_and(|rows| rows.len() as f64 > flow.max_scan_items) {
                    return Err(vec![Issue { path: format!("$.{path}"), message: "Array exceeds max_scan_items".into() }]);
                }
            }
            let store = match &flow.store {
                Some(store_ty) => {
                    let empty = Value::Object(Map::new());
                    validate(store_ty, raw_store.as_ref().unwrap_or(&empty), Mode::Input, "$.store")?
                }
                None => Value::Object(Map::new()),
            };
            let scope = EvalScope { input: &input, store: None, answer: None, questions: None, bindings: None, locals: None, row: None };
            for b in &flow.bindings {
                let val = evaluate_checked(&b.value, &scope, false).unwrap_or(Value::Null);
                bindings.insert(b.name.clone(), val);
            }
            Ok((input, store))
        })();
        let (input, store, mut phase) = match checked {
            Ok((input, store)) => (input, store, Phase::Ready),
            Err(issues) => (Value::Null, Value::Object(Map::new()), Phase::Finished(Step::Failed(EvalError::Input { issues }))),
        };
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
        Session {
            node_id, flow, options, input, store, bindings, locals: Map::new(),
            resumes, run_id, prior_usage, pending_resume, trace, phase,
        }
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

    /// Supplies the answer to a pending [`Step::NeedProbe`].
    pub fn supply_probe(&mut self, response: ProbeResponse) -> Step {
        let idempotency_key = match &self.phase {
            Phase::Waiting(Step::NeedProbe(req), _) => req.idempotency_key.clone(),
            _ => return self.protocol_error("No probe is pending"),
        };
        let CompiledNode::Probe { returns, .. } = self.flow.nodes.get(&self.node_id).expect("pending node") else {
            unreachable!()
        };
        let returns = returns.clone();
        let provider = self.options.probe_provider.clone();
        let result = match response {
            ProbeResponse::Ok { value, receipt_id, meta } => {
                let metrics = Metrics::from_meta(meta, provider);
                let checked = validate(&returns, &value, Mode::Strict, "$")
                    .map_err(|_| ("schema_violation".to_owned(), false));
                CallResult::Probe { metrics, idempotency_key, receipt_id, result: checked }
            }
            ProbeResponse::Error { code, retryable, receipt_id, attempted, meta } => {
                let code = to_probe_error_code(&code);
                let att = attempted.unwrap_or(code != "unsupported");
                let mut metrics = if att {
                    Metrics::from_meta(meta, provider)
                } else {
                    Metrics::failed(provider, false)
                };
                metrics.attempted = att;
                if !att {
                    metrics.cost_usd = Some(0.0);
                }
                let retry = retryable.unwrap_or_else(|| default_retryable(&code));
                CallResult::Probe { metrics, idempotency_key, receipt_id, result: Err((code, retry)) }
            }
        };
        self.run(Some(result))
    }

    /// Supplies a JSON response to whichever request is pending.
    pub fn supply_json(&mut self, response: &Value) -> Step {
        match &self.phase {
            Phase::Waiting(Step::NeedJudgment(_), _) => self.supply_judgment(JudgmentResponse::from_json(response)),
            Phase::Waiting(Step::NeedEscalation(_), _) => self.supply_escalation(EscalationResponse::from_json(response)),
            Phase::Waiting(Step::NeedProbe(_), _) => self.supply_probe(ProbeResponse::from_json(response)),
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
                Step::NeedProbe(_request) => self.supply_probe(ProbeResponse::Error {
                    code: "unsupported".into(),
                    retryable: Some(false),
                    receipt_id: None,
                    attempted: Some(false),
                    meta: ResponseMeta::default(),
                }),
                Step::Suspended { checkpoint, .. } => {
                    return Err(EvalError::Execution { code: "suspended".into(), node_id: checkpoint.current_node });
                }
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

    fn base_scope(&self) -> EvalScope<'_> {
        EvalScope {
            input: &self.input,
            store: self.flow.store.as_ref().map(|_| &self.store),
            bindings: Some(&self.bindings),
            locals: (!self.locals.is_empty()).then_some(&self.locals),
            row: None,
            answer: None,
            questions: None,
        }
    }

    fn scope<'a>(&'a self, selection: &'a Selection) -> EvalScope<'a> {
        EvalScope {
            answer: selection.answer.as_ref(),
            questions: selection.answers.as_ref(),
            ..self.base_scope()
        }
    }

    fn arm_selection(&self, arms: &[Arm], answers: Option<Map<String, Value>>) -> Result<(Selection, Value), EvalError> {
        let mut rules = Vec::new();
        let scope = EvalScope { questions: answers.as_ref(), ..self.base_scope() };
        for (index, arm) in arms.iter().enumerate() {
            let taken = match arm.test.as_ref() {
                None => true,
                Some(test) => match evaluate_checked(test, &scope, false) {
                    Ok(v) => v == Value::Bool(true),
                    Err(ExprError::ArithmeticOverflow) => {
                        return Err(EvalError::Execution { code: "arithmetic_overflow".into(), node_id: self.node_id.clone() });
                    }
                    Err(ExprError::Uncertain(_)) => unreachable!(),
                },
            };
            let text = arm.test.as_ref().map_or_else(|| "else".to_owned(), |t| format!("when {}", describe_expr(t)));
            rules.push(rule(text, taken));
            if taken {
                let (matched, branch) = match arm.test {
                    Some(_) => (Value::from(index), format!("when {}", index + 1)),
                    None => (Value::from("else"), "else".to_owned()),
                };
                let selection = Selection { output: None, branch, target: arm.target.clone(), rules: Some(rules), answers, answer: None };
                return Ok((selection, matched));
            }
        }
        unreachable!("every arm list ends in else")
    }

    fn ordered_selection(
        &self,
        arms: &[Arm],
        after: usize,
        handler: &Target,
        answers: &Map<String, Value>,
        unresolved: &str,
    ) -> Result<Selection, EvalError> {
        let scope = EvalScope { questions: Some(answers), ..self.base_scope() };
        let mut rules = Vec::new();
        let mut blocked = unresolved.to_owned();
        for (index, arm) in arms.iter().take(after).enumerate() {
            let test = arm.test.as_ref().expect("handler precedes else");
            let text = format!("when {}", describe_expr(test));
            match evaluate_checked(test, &scope, true) {
                Err(ExprError::Uncertain(q)) => {
                    blocked = q;
                    break;
                }
                Err(ExprError::ArithmeticOverflow) => {
                    return Err(EvalError::Execution { code: "arithmetic_overflow".into(), node_id: self.node_id.clone() });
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
                    Err(ExprError::Uncertain(q)) => {
                        blocked = q;
                        break;
                    }
                    Err(ExprError::ArithmeticOverflow) => {
                        return Err(EvalError::Execution { code: "arithmetic_overflow".into(), node_id: self.node_id.clone() });
                    }
                },
                _ => None,
            };
            rules.push(rule(text, true));
            return Ok(Selection {
                branch: format!("when {}", index + 1),
                target: arm.target.clone(),
                output,
                rules: Some(rules),
                answers: Some(answers.clone()),
                answer: None,
            });
        }
        rules.push(rule(format!("on uncertain ({blocked})"), true));
        Ok(Selection { branch: "on uncertain".into(), target: handler.clone(), output: None, rules: Some(rules), answers: None, answer: None })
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
                    let (selection, matched) = match self.arm_selection(arms, None) {
                        Ok(res) => res,
                        Err(err) => return self.finish(Step::Failed(err)),
                    };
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
                CompiledNode::Wait { after_seconds, deadline, timer, events, on_deadline, limit, cancel, .. } => {
                    if let Some(resume) = self.pending_resume.take() {
                        let over_limit = flow.max_resumes.is_some_and(|cap| self.resumes >= cap);
                        self.locals.clear();
                        let selection = match resume {
                            ResumeInput::Cancel { .. } => Selection {
                                output: None, branch: "on cancel".into(), target: cancel.clone(),
                                rules: Some(vec![rule("on cancel", true)]), answers: None, answer: None,
                            },
                            ResumeInput::Deadline { .. } => {
                                let Some(target) = on_deadline else {
                                    return self.finish(Step::Failed(EvalError::Input {
                                        issues: vec![Issue { path: "$.resume".into(), message: format!("wait \"{node_id}\" does not handle deadline") }],
                                    }));
                                };
                                Selection {
                                    output: None, branch: "on deadline".into(), target: target.clone(),
                                    rules: Some(vec![rule("on deadline", true)]), answers: None, answer: None,
                                }
                            }
                            ResumeInput::Timer { .. } => {
                                let Some(target) = timer else {
                                    return self.finish(Step::Failed(EvalError::Input {
                                        issues: vec![Issue { path: "$.resume".into(), message: format!("wait \"{node_id}\" does not handle timer") }],
                                    }));
                                };
                                if over_limit {
                                    let Some(lt) = limit else {
                                        return self.finish(Step::Failed(EvalError::Execution { code: "resume_limit".into(), node_id }));
                                    };
                                    Selection {
                                        output: None, branch: "on limit".into(), target: lt.clone(),
                                        rules: Some(vec![rule("on limit", true)]), answers: None, answer: None,
                                    }
                                } else {
                                    self.resumes += 1;
                                    Selection {
                                        output: None, branch: "on timer".into(), target: target.clone(),
                                        rules: Some(vec![rule("on timer", true)]), answers: None, answer: None,
                                    }
                                }
                            }
                            ResumeInput::Event { name, payload, .. } => {
                                let Some(ev) = events.iter().find(|e| e.name == name) else {
                                    return self.finish(Step::Failed(EvalError::Input {
                                        issues: vec![Issue { path: "$.resume.name".into(), message: format!("wait \"{node_id}\" does not handle event \"{name}\"") }],
                                    }));
                                };
                                let checked_payload = if let Some(ty) = &ev.payload_type {
                                    match validate(ty, &payload, Mode::Strict, "$.resume.payload") {
                                        Ok(v) => v,
                                        Err(issues) => return self.finish(Step::Failed(EvalError::Input { issues })),
                                    }
                                } else {
                                    Value::Null
                                };
                                if over_limit {
                                    let Some(lt) = limit else {
                                        return self.finish(Step::Failed(EvalError::Execution { code: "resume_limit".into(), node_id }));
                                    };
                                    Selection {
                                        output: None, branch: "on limit".into(), target: lt.clone(),
                                        rules: Some(vec![rule("on limit", true)]), answers: None, answer: None,
                                    }
                                } else {
                                    self.resumes += 1;
                                    if let Some(bind) = &ev.bind {
                                        self.locals.insert(bind.clone(), checked_payload);
                                    }
                                    let branch = format!("on event {}", crate::json::quote(&ev.name));
                                    Selection {
                                        output: None, branch: branch.clone(), target: ev.target.clone(),
                                        rules: Some(vec![rule(branch, true)]), answers: None, answer: None,
                                    }
                                }
                            }
                        };
                        self.trace.steps.push(object([
                            ("kind", Value::from("wait")),
                            ("nodeId", Value::from(node_id.clone())),
                            ("suspended", Value::from(false)),
                            ("matchedBranch", Value::from(selection.branch.clone())),
                            ("rules", Value::Array(selection.rules.clone().unwrap_or_default())),
                            ("next", Value::from(next_id(&node_id, &selection))),
                        ]));
                        selection
                    } else if flow.max_resumes.is_some_and(|cap| self.resumes >= cap) {
                        let Some(lt) = limit else {
                            return self.finish(Step::Failed(EvalError::Execution { code: "resume_limit".into(), node_id }));
                        };
                        self.locals.clear();
                        let selection = Selection {
                            output: None, branch: "on limit".into(), target: lt.clone(),
                            rules: Some(vec![rule("on limit", true)]), answers: None, answer: None,
                        };
                        self.trace.steps.push(object([
                            ("kind", Value::from("wait")),
                            ("nodeId", Value::from(node_id.clone())),
                            ("suspended", Value::from(false)),
                            ("matchedBranch", Value::from("on limit")),
                            ("rules", Value::Array(selection.rules.clone().unwrap_or_default())),
                            ("next", Value::from(next_id(&node_id, &selection))),
                        ]));
                        selection
                    } else {
                        let scope = self.base_scope();
                        let after_ms = match after_seconds {
                            None => None,
                            Some(expr) => match evaluate_checked(expr, &scope, false) {
                                Err(ExprError::ArithmeticOverflow) => {
                                    return self.finish(Step::Failed(EvalError::Execution { code: "arithmetic_overflow".into(), node_id }));
                                }
                                Err(ExprError::Uncertain(_)) => unreachable!(),
                                Ok(v) => {
                                    let Some(secs) = v.as_f64().filter(|n| n.is_finite() && *n > 0.0) else {
                                        return self.finish(Step::Failed(EvalError::Execution { code: "invalid_wait".into(), node_id }));
                                    };
                                    let ms = (secs * 1000.0).round();
                                    if !ms.is_finite() || ms <= 0.0 || ms > 9_007_199_254_740_991.0 {
                                        return self.finish(Step::Failed(EvalError::Execution { code: "invalid_wait".into(), node_id }));
                                    }
                                    Some(ms as u64)
                                }
                            },
                        };
                        let deadline_at = match deadline {
                            None => None,
                            Some(expr) => match evaluate_checked(expr, &scope, false) {
                                Err(ExprError::ArithmeticOverflow) => {
                                    return self.finish(Step::Failed(EvalError::Execution { code: "arithmetic_overflow".into(), node_id }));
                                }
                                Err(ExprError::Uncertain(_)) => unreachable!(),
                                Ok(v) => {
                                    let Some(text) = v.as_str().filter(|s| is_valid_iso_timestamp(s)) else {
                                        return self.finish(Step::Failed(EvalError::Execution { code: "invalid_wait".into(), node_id }));
                                    };
                                    Some(text.to_owned())
                                }
                            },
                        };
                        let resume_trigger = ResumeTrigger {
                            after_ms,
                            deadline_at,
                            events: events
                                .iter()
                                .map(|e| ResumeTriggerEvent { name: e.name.clone(), schema: e.schema.clone() })
                                .collect(),
                            cancellable: true,
                        };
                        let wait_token = compute_wait_token(self.run_id.as_deref(), &flow.name, &node_id, self.resumes);
                        let usage = CheckpointUsage {
                            judge_calls: self.prior_usage.judge_calls + self.trace.judge_calls,
                            escalate_calls: self.prior_usage.escalate_calls + self.trace.escalate_calls,
                            probe_calls: self.prior_usage.probe_calls + self.trace.probe_calls.unwrap_or(0),
                            total_cost_usd: add_cost(self.prior_usage.total_cost_usd, self.trace.total_cost_usd),
                        };
                        let checkpoint = Checkpoint {
                            checkpoint_version: 1,
                            flow_name: flow.name.clone(),
                            flow_version: flow.version.clone(),
                            flow_hash: flow_semantic_hash(&flow),
                            run_id: self.run_id.clone(),
                            current_node: node_id.clone(),
                            input: self.input.clone(),
                            store: self.store.clone(),
                            resumes: self.resumes,
                            usage,
                            resume_trigger: resume_trigger.clone(),
                            suspended_at: self.options.now.clone().unwrap_or_else(|| "1970-01-01T00:00:00Z".into()),
                            wait_token: wait_token.clone(),
                        };
                        let max_bytes = self.options.max_checkpoint_bytes.unwrap_or(DEFAULT_MAX_CHECKPOINT_BYTES);
                        if stringify(&checkpoint.to_json()).len() > max_bytes {
                            return self.finish(Step::Failed(EvalError::Execution { code: "checkpoint_too_large".into(), node_id }));
                        }
                        self.trace.steps.push(object([
                            ("kind", Value::from("wait")),
                            ("nodeId", Value::from(node_id.clone())),
                            ("suspended", Value::from(true)),
                            ("trigger", resume_trigger.to_json()),
                            ("waitToken", Value::from(wait_token)),
                            ("rules", Value::Array(vec![rule("suspend", true)])),
                            ("next", Value::from(node_id.clone())),
                        ]));
                        return self.finish(Step::Suspended { checkpoint, trace: self.trace.clone() });
                    }
                }
                CompiledNode::Probe { source, params, schema, .. } => {
                    let (projection, result) = if let Some(result) = incoming.take() {
                        let Phase::Waiting(_, projection) = &mut self.phase else { unreachable!() };
                        (projection.take(), result)
                    } else {
                        let scope = self.base_scope();
                        let mut values = Map::new();
                        for item in params {
                            let val = match evaluate_checked(&item.value, &scope, false) {
                                Ok(v) => v,
                                Err(ExprError::ArithmeticOverflow) => {
                                    return self.finish(Step::Failed(EvalError::Execution { code: "arithmetic_overflow".into(), node_id }));
                                }
                                Err(ExprError::Uncertain(_)) => unreachable!(),
                            };
                            values.insert(item.name.clone(), val);
                        }
                        let params_json = Value::Object(values.clone());
                        let idempotency_key = compute_probe_idempotency_key(
                            self.run_id.as_deref(), &flow.name, &node_id, self.resumes, &params_json,
                        );
                        let projection = self.projection(params, &values, false);
                        let step = Step::NeedProbe(ProbeRequest {
                            node_id: node_id.clone(),
                            source: source.clone(),
                            params: params_json,
                            schema: schema.clone(),
                            data_collection: flow.data_collection.clone(),
                            idempotency_key,
                        });
                        self.phase = Phase::Waiting(step.clone(), projection);
                        return step;
                    };
                    self.phase = Phase::Ready;
                    match self.observe(node, &node_id, None, projection, result) {
                        Ok(selection) => selection,
                        Err(error) => return self.finish(Step::Failed(error)),
                    }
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
                        let scope = self.base_scope();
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
                let updates = selection.target.goto_updates();
                if !updates.is_empty() {
                    let scope = self.scope(&selection);
                    let mut next_store = self.store.as_object().cloned().unwrap_or_default();
                    for entry in updates {
                        let val = match evaluate_checked(&entry.value, &scope, false) {
                            Ok(v) => v,
                            Err(ExprError::ArithmeticOverflow) => {
                                return self.finish(Step::Failed(EvalError::Execution { code: "arithmetic_overflow".into(), node_id }));
                            }
                            Err(ExprError::Uncertain(_)) => unreachable!(),
                        };
                        next_store.insert(entry.name.clone(), val);
                    }
                    self.store = Value::Object(next_store);
                }
                self.node_id = selection.target.goto_name().expect("goto").to_owned();
                continue;
            };
            let value = match selection.output.as_ref().cloned() {
                Some(v) => v,
                None => match evaluate_checked(expr, &self.scope(&selection), false) {
                    Ok(v) => v,
                    Err(ExprError::ArithmeticOverflow) => {
                        return self.finish(Step::Failed(EvalError::Execution { code: "arithmetic_overflow".into(), node_id }));
                    }
                    Err(ExprError::Uncertain(_)) => unreachable!(),
                },
            };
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
        let (metrics, cancelled, check_model) = match &result {
            CallResult::Judge { metrics, error_code, .. } => (metrics, aborted(error_code), true),
            CallResult::Escalate { metrics, result } => (metrics, matches!(result, Err(e) if e == "aborted"), true),
            CallResult::Probe { metrics, result, .. } => (metrics, matches!(result, Err((e, _)) if e == "aborted"), false),
        };
        if check_model && self.flow.priced_models.is_some() && !cancelled && metrics.response_model.is_some() && metrics.response_model != model {
            return Err(EvalError::Execution { code: "model_mismatch".into(), node_id: node_id.into() });
        }
        match (node, result) {
            (
                CompiledNode::Probe { source, bind, error_bind, error, then, .. },
                CallResult::Probe { metrics, idempotency_key, receipt_id, result },
            ) => {
                if let Err((code, _)) = &result {
                    if code == "aborted" {
                        return Err(EvalError::Execution { code: "aborted".into(), node_id: node_id.into() });
                    }
                }
                let (branch, target, succeeded, err_info) = match result {
                    Ok(value) => {
                        self.locals.insert(bind.clone(), value);
                        ("then", then.clone(), true, None)
                    }
                    Err((code, retryable)) => {
                        if let Some(eb) = error_bind {
                            self.locals.insert(eb.clone(), object([("code", Value::from(code.clone())), ("retryable", Value::from(retryable))]));
                        }
                        ("on error", error.clone(), false, Some((code, retryable)))
                    }
                };
                let selection = Selection {
                    output: None,
                    branch: branch.into(),
                    target,
                    rules: Some(vec![rule(branch, true)]),
                    answers: None,
                    answer: None,
                };
                let mut fields = vec![
                    ("kind", Value::from("probe")),
                    ("nodeId", Value::from(node_id)),
                    ("source", Value::from(source.clone())),
                    ("provider", opt_string(metrics.provider.as_deref())),
                    ("receiptId", opt_string(receipt_id.as_deref())),
                    ("idempotencyKey", Value::from(idempotency_key)),
                    ("projection", projection),
                    ("rules", Value::Array(selection.rules.clone().unwrap_or_default())),
                    ("succeeded", Value::from(succeeded)),
                    ("matchedBranch", Value::from(branch)),
                    ("next", Value::from(next_id(node_id, &selection))),
                    ("costUsd", metrics.cost_usd.map_or(Value::Null, num)),
                    ("replayed", Value::from(false)),
                    ("attempted", Value::from(metrics.attempted)),
                ];
                if let Some(usage) = &metrics.usage {
                    fields.push(("usage", usage.clone()));
                }
                if let Some((code, retryable)) = err_info {
                    fields.push(("errorCode", Value::from(code)));
                    fields.push(("retryable", Value::from(retryable)));
                }
                self.trace.steps.push(object(fields));
                self.trace.probe_calls = Some(self.trace.probe_calls.unwrap_or(0) + u32::from(metrics.attempted));
                self.trace.total_cost_usd = add_cost(self.trace.total_cost_usd, metrics.cost_usd);
                Ok(selection)
            }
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
                            self.ordered_selection(arms, *after, handler, &answers, &q.name)?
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
                        crate::ast::Routing::Route { arms, .. } => self.arm_selection(arms, Some(answers.clone()))?.0,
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

    #[test]
    fn durable_watch_suspends_resumes_and_hashes_deterministically() {
        let source = r#"flow Watch 1.0.0 {
  max_calls: 5
  max_probes: 5
  max_resumes: 4
}
type Batch = { items: string[], next_cursor: string? }
input { query: string, cadence: number = 60, deadline: string }
store { checks: number = 0, errors: number = 0, cursor: string? = null }
output { status: "matched" | "no_match" | "source_error" | "cancelled", checks: number, errors: number }
start -> fetch
probe fetch {
  source: "web_search"
  params: { query: input.query, cursor: store.cursor }
  returns: Batch as batch
  on error as err -> handle_err
  then -> check_empty
}
guard handle_err {
  when not err.retryable -> return { status: "source_error", checks: store.checks, errors: store.errors + 1 }
  else -> rest with { errors: store.errors + 1 }
}
guard check_empty {
  when len(batch.items) == 0 -> rest with { checks: store.checks + 1, cursor: batch.next_cursor ?? store.cursor }
  else -> assess
}
judge assess {
  state: { items: batch.items }
  hit: bool { ask: "Matched?" }
  on error -> rest with { errors: store.errors + 1 }
  route {
    when hit -> return { status: "matched", checks: store.checks + 1, errors: store.errors }
    else -> rest with { checks: store.checks + 1, cursor: batch.next_cursor ?? store.cursor }
  }
}
wait rest {
  after_seconds: input.cadence
  deadline: input.deadline
  on timer -> fetch
  on event "push" as batch: Batch -> check_empty
  on deadline -> done_expired
  on limit -> done_expired
  on cancel -> return { status: "cancelled", checks: store.checks, errors: store.errors }
}
guard done_expired {
  when store.checks == 0 and store.errors > 0 -> return { status: "source_error", checks: store.checks, errors: store.errors }
  else -> return { status: "no_match", checks: store.checks, errors: store.errors }
}"#;
        let flow = Arc::new(compile(source, &CompilePolicy::default()).expect("compiles"));
        let opts = SessionOptions {
            run_id: Some("run-42".into()),
            now: Some("2027-01-01T00:00:00Z".into()),
            ..Default::default()
        };
        let mut s = Session::new(
            flow.clone(),
            &json!({ "query": "hello", "cadence": 60, "deadline": "2027-01-10T00:00:00Z" }),
            opts.clone(),
        );
        let Step::NeedProbe(req) = s.step() else { panic!("expected probe") };
        assert_eq!(req.idempotency_key.len(), 64);
        assert_eq!(
            req.idempotency_key,
            compute_probe_idempotency_key(Some("run-42"), "Watch", "fetch", 0, &json!({ "cursor": null, "query": "hello" }))
        );
        let Step::Suspended { checkpoint, .. } = s.supply_probe(ProbeResponse::from_json(&json!({
            "outcome": { "status": "ok", "value": { "items": [], "next_cursor": "c1" } },
            "usage": { "cost": 0.002 }
        }))) else {
            panic!("expected suspended")
        };
        assert_eq!(checkpoint.store, json!({ "checks": 1, "errors": 0, "cursor": "c1" }));
        assert_eq!(checkpoint.resumes, 0);
        assert_eq!(checkpoint.usage.probe_calls, 1);
        assert_eq!(checkpoint.usage.total_cost_usd, Some(0.002));
        assert_eq!(checkpoint.wait_token, compute_wait_token(Some("run-42"), "Watch", "rest", 0));

        // Resume via push event -> converges on check_empty -> assess -> matched
        let mut s2 = Session::resume(
            flow,
            &checkpoint.to_json(),
            &json!({ "kind": "event", "name": "push", "payload": { "items": ["found"], "next_cursor": "c2" } }),
            opts,
        );
        let Step::NeedJudgment(_) = s2.step() else { panic!("expected judge") };
        let Step::Done { output, .. } = s2.supply_judgment(JudgmentResponse::from_json(&json!({
            "answers": { "hit": { "type": "bool", "p": 0.95 } }
        }))) else {
            panic!("expected done")
        };
        assert_eq!(output, json!({ "status": "matched", "checks": 2, "errors": 0 }));
    }
}
