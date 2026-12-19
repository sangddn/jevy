//! Runs every fixture under `conformance/` against the Rust core.
//!
//! Fixtures are generated from the TypeScript reference (`conformance/tools/generate.mjs`).
//! Numbers must match exactly, except for a 1e-12 relative tolerance that absorbs ULP-level
//! differences between platform `log2` implementations in entropy.

use jevy_core::api::{resume_session_json, start_session_json, step_session_json};
use jevy_core::{check_flow, compile, normalize, parse_flow, CompilePolicy, QuestionSpec, Session, SessionOptions, Step};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance")
}

fn fixtures(dir: &str) -> Vec<(String, Value)> {
    let mut entries: Vec<_> = fs::read_dir(root().join(dir))
        .unwrap_or_else(|e| panic!("conformance/{dir}: {e}"))
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    entries.sort();
    entries
        .into_iter()
        .map(|path| {
            let text = fs::read_to_string(&path).unwrap();
            (path.file_name().unwrap().to_string_lossy().into_owned(), serde_json::from_str(&text).unwrap())
        })
        .collect()
}

/// Structural JSON equality: same keys (any order), same array order, numbers within 1e-12.
fn diff(actual: &Value, expected: &Value, path: &str) -> Option<String> {
    match (actual, expected) {
        (Value::Number(a), Value::Number(e)) => {
            let (a, e) = (a.as_f64().unwrap(), e.as_f64().unwrap());
            let close = a == e || (a - e).abs() <= 1e-12 * a.abs().max(e.abs());
            (!close).then(|| format!("{path}: {a} != {e}"))
        }
        (Value::Array(a), Value::Array(e)) => {
            if a.len() != e.len() {
                return Some(format!("{path}: length {} != {}\n  actual   {}\n  expected {}", a.len(), e.len(), actual, expected));
            }
            a.iter().zip(e).enumerate().find_map(|(i, (a, e))| diff(a, e, &format!("{path}[{i}]")))
        }
        (Value::Object(a), Value::Object(e)) => {
            let missing: Vec<_> = e.keys().filter(|k| !a.contains_key(*k)).collect();
            let extra: Vec<_> = a.keys().filter(|k| !e.contains_key(*k)).collect();
            if !missing.is_empty() || !extra.is_empty() {
                return Some(format!("{path}: missing {missing:?}, extra {extra:?}\n  actual   {actual}\n  expected {expected}"));
            }
            e.iter().find_map(|(k, e)| diff(&a[k], e, &format!("{path}.{k}")))
        }
        _ => (actual != expected).then(|| format!("{path}: {actual} != {expected}")),
    }
}

fn report(kind: &str, passed: usize, failures: Vec<String>) {
    eprintln!("conformance/{kind}: {passed} passed, {} failed", failures.len());
    assert!(failures.is_empty(), "{} {kind} fixture(s) failed:\n\n{}", failures.len(), failures.join("\n\n"));
}

#[test]
fn check_fixtures() {
    let (mut passed, mut failures) = (0, Vec::new());
    for (name, fixture) in fixtures("check") {
        let source = fixture["source"].as_str().unwrap();
        let policy = fixture.get("policy").map(CompilePolicy::from_json).unwrap_or_default();
        match diff(&check_flow(source, &policy).to_json(), &fixture["expected"], "$") {
            None => passed += 1,
            Some(error) => failures.push(format!("{name}: {error}")),
        }
    }
    assert!(passed >= 4, "expected at least the four examples");
    report("check", passed, failures);
}

#[test]
fn parse_fixtures() {
    let (mut passed, mut failures) = (0, Vec::new());
    for (name, fixture) in fixtures("parse") {
        let program = parse_flow(fixture["source"].as_str().unwrap()).expect("examples parse");
        match diff(&program.to_json(), &fixture["expected"], "$") {
            None => passed += 1,
            Some(error) => failures.push(format!("{name}: {error}")),
        }
    }
    report("parse", passed, failures);
}

#[test]
fn normalize_fixtures() {
    let (mut passed, mut failures) = (0, Vec::new());
    for (name, fixture) in fixtures("normalize") {
        for case in fixture["cases"].as_array().unwrap() {
            let question = QuestionSpec::from_json(&case["question"]).unwrap();
            let actual = normalize(case.get("raw"), &question).to_json();
            match diff(&actual, &case["expected"], "$") {
                None => passed += 1,
                Some(error) => failures.push(format!("{name} / {}: {error}", case["name"])),
            }
        }
    }
    report("normalize", passed, failures);
}

fn merged_options(fixture: &Value, case: &Value) -> Value {
    let mut options: Map<String, Value> = fixture["options"].as_object().cloned().unwrap_or_default();
    if let Some(extra) = case.get("options").and_then(Value::as_object) {
        options.extend(extra.clone());
    }
    Value::Object(options)
}

/// Records a request's `media` refs by node ID, as the fixture's `requestMedia` lists them.
fn note_media(seen: &mut Map<String, Value>, request: &Value) {
    if let Some(media) = request.get("media") {
        seen.insert(request["nodeId"].as_str().unwrap().to_owned(), media.clone());
    }
}

/// `{ output, trace }` or `{ error }`, plus `requestMedia` when any request carried media.
fn outcome(mut result: Value, seen: Map<String, Value>) -> Value {
    if !seen.is_empty() {
        result["requestMedia"] = Value::Object(seen);
    }
    result
}

fn expected_outcome(case: &Value) -> Value {
    let mut expected = case["expected"].clone();
    if let Some(media) = case.get("requestMedia") {
        expected["requestMedia"] = media.clone();
    }
    expected
}

fn next_response<'a>(case: &'a Value, node: &str, counts: &mut Map<String, Value>) -> &'a Value {
    let entry = case["responses"]
        .get(node)
        .unwrap_or_else(|| panic!("{}: no scripted response for {node}", case["name"]));
    if let Some(arr) = entry.as_array() {
        let idx = counts.get(node).and_then(Value::as_u64).unwrap_or(0) as usize;
        counts.insert(node.to_owned(), Value::from((idx + 1) as u64));
        &arr[idx.min(arr.len() - 1)]
    } else {
        entry
    }
}

/// Strips `flowHash` from suspended checkpoints in conformance comparison (TS and Rust hash their own AST representations).
fn strip_flow_hash(mut cp: Value) -> Value {
    if let Some(obj) = cp.as_object_mut() {
        obj.remove("flowHash");
    }
    cp
}

/// Drives a session the way a host would: look up the scripted response for each request, and replay any `resumes`.
fn drive(source: &str, case: &Value, options: &Value) -> Value {
    let policy = options.get("policy").map(CompilePolicy::from_json).unwrap_or_default();
    let flow = std::sync::Arc::new(compile(source, &policy).expect("eval fixtures compile"));
    let opts = SessionOptions::from_json(options);
    let mut session = Session::new(flow.clone(), &case["input"], opts.clone());
    let mut step = session.step();
    let mut seen = Map::new();
    let mut counts = Map::new();
    let mut resumes = case.get("resumes").and_then(Value::as_array).into_iter().flatten().peekable();
    loop {
        let node = match &step {
            Step::NeedJudgment(request) => {
                note_media(&mut seen, &request.to_json());
                request.node_id.clone()
            }
            Step::NeedEscalation(request) => {
                note_media(&mut seen, &request.to_json());
                request.node_id.clone()
            }
            Step::NeedProbe(request) => request.node_id.clone(),
            Step::Suspended { checkpoint, trace } => {
                if let Some(wakeup) = resumes.next() {
                    session = Session::resume(flow.clone(), &checkpoint.to_json(), wakeup, opts.clone());
                    step = session.step();
                    continue;
                }
                return outcome(
                    serde_json::json!({ "status": "suspended", "checkpoint": strip_flow_hash(checkpoint.to_json()), "trace": trace.to_json() }),
                    seen,
                );
            }
            Step::Done { output, trace } => {
                return outcome(serde_json::json!({ "output": output, "trace": trace.to_json() }), seen);
            }
            Step::Failed(error) => return outcome(serde_json::json!({ "error": error.to_json() }), seen),
        };
        let response = next_response(case, &node, &mut counts);
        step = session.supply_json(response);
    }
}

/// The same run through the stateless JSON boundary that every binding uses.
fn drive_json(source: &str, case: &Value, options: &Value) -> Value {
    let mut envelope: Value =
        serde_json::from_str(&start_session_json(source, &case["input"].to_string(), Some(&options.to_string()))).unwrap();
    let mut seen = Map::new();
    let mut counts = Map::new();
    let mut resumes = case.get("resumes").and_then(Value::as_array).into_iter().flatten().peekable();
    loop {
        let step = envelope["step"].clone();
        match step["status"].as_str().unwrap() {
            "done" => return outcome(serde_json::json!({ "output": step["output"], "trace": step["trace"] }), seen),
            "failed" => return outcome(serde_json::json!({ "error": step["error"] }), seen),
            "suspended" => {
                if let Some(wakeup) = resumes.next() {
                    envelope = serde_json::from_str(&resume_session_json(
                        source,
                        &step["checkpoint"].to_string(),
                        &wakeup.to_string(),
                        Some(&options.to_string()),
                    ))
                    .unwrap();
                    continue;
                }
                return outcome(
                    serde_json::json!({ "status": "suspended", "checkpoint": strip_flow_hash(step["checkpoint"].clone()), "trace": step["trace"] }),
                    seen,
                );
            }
            _ => {
                note_media(&mut seen, &step["request"]);
                let node = step["request"]["nodeId"].as_str().unwrap();
                let response = next_response(case, node, &mut counts);
                envelope =
                    serde_json::from_str(&step_session_json(&envelope["session"].to_string(), &response.to_string())).unwrap();
            }
        }
    }
}

#[test]
fn eval_fixtures() {
    let (mut passed, mut failures) = (0, Vec::new());
    for (name, fixture) in fixtures("eval") {
        let source = fixture["source"].as_str().unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let options = merged_options(&fixture, case);
            let label = format!("{name} / {}", case["name"]);
            let expected = expected_outcome(case);
            match diff(&drive(source, case, &options), &expected, "$") {
                None => passed += 1,
                Some(error) => failures.push(format!("{label}: {error}")),
            }
            if let Some(error) = diff(&drive_json(source, case, &options), &expected, "$") {
                failures.push(format!("{label} (JSON boundary): {error}"));
            }
        }
    }
    assert!(passed >= 4, "expected at least one run per example");
    report("eval", passed, failures);
}
