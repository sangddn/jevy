//! A JSON-in, JSON-out boundary that every binding wraps without adding logic.
//!
//! All functions are total: malformed arguments come back as
//! `{ "error": { "kind": "argument", "message": "..." } }` instead of panicking.
//!
//! Sessions are stateless across this boundary. A session token is plain JSON
//! (`{ source, input, options, responses }`); each step recompiles the flow and replays the
//! recorded responses, which is cheap for DAG-shaped flows and leaves no handles to free.

use crate::check::{check_flow, is_resume_compatible, CompilePolicy};
use crate::eval::{EvalError, Session, SessionOptions, Step};
use crate::json::{get, object, stringify};
use crate::normalize::{normalize, QuestionSpec};
use crate::parser::parse_flow;
use serde_json::Value;

fn argument_error(message: impl Into<String>) -> String {
    stringify(&object([(
        "error",
        object([("kind", Value::from("argument")), ("message", Value::from(message.into()))]),
    )]))
}

fn parse_json(name: &str, text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|e| argument_error(format!("{name} is not valid JSON: {e}")))
}

fn optional_json(name: &str, text: Option<&str>) -> Result<Value, String> {
    match text.map(str::trim) {
        None | Some("") | Some("null") => Ok(Value::Null),
        Some(text) => parse_json(name, text),
    }
}

/// `{ ok, diagnostics, analysis }`, as the reference `checkFlow` returns.
pub fn check_flow_json(source: &str, policy_json: Option<&str>) -> String {
    let policy = match optional_json("policy", policy_json) {
        Ok(value) => CompilePolicy::from_json(&value),
        Err(error) => return error,
    };
    stringify(&check_flow(source, &policy).to_json())
}

/// `{ ok: true, program }` or `{ ok: false, diagnostics: [syntax error] }`.
pub fn parse_flow_json(source: &str) -> String {
    stringify(&match parse_flow(source) {
        Ok(program) => object([("ok", Value::from(true)), ("program", program.to_json())]),
        Err(diagnostic) => object([("ok", Value::from(false)), ("diagnostics", Value::Array(vec![diagnostic.to_json()]))]),
    })
}

/// `{ answer: {...} }` or `{ failure: code }`. Pass `None` for an omitted answer.
pub fn normalize_json(raw_json: Option<&str>, question_json: &str) -> String {
    let question = match parse_json("question", question_json).and_then(|q| QuestionSpec::from_json(&q).map_err(argument_error)) {
        Ok(question) => question,
        Err(error) => return error,
    };
    let raw = match raw_json {
        None => None,
        Some(text) => match parse_json("raw", text) {
            Ok(value) => Some(value),
            Err(error) => return error,
        },
    };
    stringify(&normalize(raw.as_ref(), &question).to_json())
}

fn replay(session: &Value) -> Step {
    let source = get(session, "source").and_then(Value::as_str).unwrap_or_default();
    let options = get(session, "options").cloned().unwrap_or(Value::Null);
    let mut policy = get(&options, "policy").map(CompilePolicy::from_json).unwrap_or_default();
    let options = SessionOptions::from_json(&options);
    policy.model = policy.model.or_else(|| options.model.clone());
    policy.escalation_model = policy.escalation_model.or_else(|| options.escalation_model.clone());
    let flow = match crate::compile(source, &policy) {
        Ok(flow) => flow,
        Err(diagnostics) => return Step::Failed(EvalError::Compile { diagnostics }),
    };
    let mut run = if let Some(checkpoint) = get(session, "checkpoint") {
        let resume = get(session, "resume").cloned().unwrap_or(Value::Null);
        Session::resume(flow, checkpoint, &resume, options)
    } else {
        let input = get(session, "input").cloned().unwrap_or(Value::Null);
        Session::new(flow, &input, options)
    };
    let mut step = run.step();
    for response in get(session, "responses").and_then(Value::as_array).into_iter().flatten() {
        step = run.supply_json(response);
    }
    step
}

fn envelope(session: Value) -> String {
    let step = replay(&session);
    stringify(&object([("session", session), ("step", step.to_json())]))
}

/// Starts a run: `{ session, step }`, where `step.status` is `need_judgment`,
/// `need_escalation`, `done`, or `failed`. Options: `{ model?, escalationModel?, provider?,
/// escalationProvider?, sessionId?, includeState?, policy? }`.
pub fn start_session_json(source: &str, input_json: &str, options_json: Option<&str>) -> String {
    let input = match parse_json("input", input_json) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let options = match optional_json("options", options_json) {
        Ok(Value::Null) => object(Vec::<(String, Value)>::new()),
        Ok(value) => value,
        Err(error) => return error,
    };
    envelope(object([
        ("source", Value::from(source)),
        ("input", input),
        ("options", options),
        ("responses", Value::Array(Vec::new())),
    ]))
}

/// Supplies the response to the pending request: `{ answers, provider?, model?, id?, usage? }`
/// for judgments, `{ content | value, ... }` for escalations (matching the request wire schema;
/// non-record answers wrap as `{ "value": { "value": ... } }` when passed decoded), or `{ error, attempted? }`.
pub fn step_session_json(session_json: &str, response_json: &str) -> String {
    let mut session = match parse_json("session", session_json) {
        Ok(Value::Object(map)) => map,
        Ok(_) => return argument_error("session must be an object"),
        Err(error) => return error,
    };
    let response = match parse_json("response", response_json) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let responses = session.entry("responses").or_insert_with(|| Value::Array(Vec::new()));
    match responses {
        Value::Array(items) => items.push(response),
        _ => return argument_error("session.responses must be an array"),
    }
    envelope(Value::Object(session))
}

/// Resumes a suspended flow from a checkpoint and wakeup input: `{ session, step }`.
pub fn resume_session_json(
    source: &str,
    checkpoint_json: &str,
    resume_json: &str,
    options_json: Option<&str>,
) -> String {
    let checkpoint = match parse_json("checkpoint", checkpoint_json) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let resume = match parse_json("resume", resume_json) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let options = match optional_json("options", options_json) {
        Ok(Value::Null) => object(Vec::<(String, Value)>::new()),
        Ok(value) => value,
        Err(error) => return error,
    };
    envelope(object([
        ("source", Value::from(source)),
        ("checkpoint", checkpoint),
        ("resume", resume),
        ("options", options),
        ("responses", Value::Array(Vec::new())),
    ]))
}

/// Checks whether `new_source` can safely resume checkpoints persisted by `old_source`.
/// Returns `{ ok, reasons }` or `{ error: ... }` if either source fails to compile.
pub fn is_resume_compatible_json(old_source: &str, new_source: &str, policy_json: Option<&str>) -> String {
    let policy = match optional_json("policy", policy_json) {
        Ok(value) => CompilePolicy::from_json(&value),
        Err(error) => return error,
    };
    let old_flow = match crate::compile(old_source, &policy) {
        Ok(flow) => flow,
        Err(diagnostics) => return stringify(&Step::Failed(EvalError::Compile { diagnostics }).to_json()),
    };
    let new_flow = match crate::compile(new_source, &policy) {
        Ok(flow) => flow,
        Err(diagnostics) => return stringify(&Step::Failed(EvalError::Compile { diagnostics }).to_json()),
    };
    stringify(&is_resume_compatible(&old_flow, &new_flow).to_json())
}
