//! WebAssembly bindings. Each export is a one-line wrapper over `jevy_core::api`, exchanging
//! plain JavaScript values (converted through `JSON.parse`/`JSON.stringify`).
//!
//! ```js
//! import init, { checkFlow, startSession, stepSession } from "./pkg/jevy_wasm.js";
//! await init();
//! let { session, step } = startSession(source, { alert: "..." }, { provider: "openrouter" });
//! while (step.status === "need_judgment") {
//!   const answers = await callYourProvider(step.request);       // fetch() lives in JS
//!   ({ session, step } = stepSession(session, { answers }));
//! }
//! ```

use jevy_core::api;
use js_sys::JSON;
use wasm_bindgen::prelude::*;

fn to_js(json: String) -> Result<JsValue, JsValue> {
    JSON::parse(&json)
}

fn from_js(value: &JsValue) -> Result<Option<String>, JsValue> {
    if value.is_undefined() {
        return Ok(None);
    }
    Ok(JSON::stringify(value)?.as_string())
}

fn required(name: &str, value: &JsValue) -> Result<String, JsValue> {
    from_js(value)?.ok_or_else(|| JsValue::from_str(&format!("{name} is required")))
}

/// `checkFlow(source, policy?)` → `{ ok, diagnostics, analysis }`.
#[wasm_bindgen(js_name = checkFlow)]
pub fn check_flow(source: &str, policy: JsValue) -> Result<JsValue, JsValue> {
    to_js(api::check_flow_json(source, from_js(&policy)?.as_deref()))
}

/// `parseFlow(source)` → `{ ok: true, program }` or `{ ok: false, diagnostics }`.
#[wasm_bindgen(js_name = parseFlow)]
pub fn parse_flow(source: &str) -> Result<JsValue, JsValue> {
    to_js(api::parse_flow_json(source))
}

/// `normalizeJudgment(raw, question)` → `{ answer }` or `{ failure }`. Pass `undefined` for an omitted answer.
#[wasm_bindgen(js_name = normalizeJudgment)]
pub fn normalize_judgment(raw: JsValue, question: JsValue) -> Result<JsValue, JsValue> {
    let question = required("question", &question)?;
    to_js(api::normalize_json(from_js(&raw)?.as_deref(), &question))
}

/// `startSession(source, input, options?)` → `{ session, step }`.
#[wasm_bindgen(js_name = startSession)]
pub fn start_session(source: &str, input: JsValue, options: JsValue) -> Result<JsValue, JsValue> {
    let input = required("input", &input)?;
    to_js(api::start_session_json(source, &input, from_js(&options)?.as_deref()))
}

/// `stepSession(session, response)` → the next `{ session, step }`.
#[wasm_bindgen(js_name = stepSession)]
pub fn step_session(session: JsValue, response: JsValue) -> Result<JsValue, JsValue> {
    let session = required("session", &session)?;
    let response = required("response", &response)?;
    to_js(api::step_session_json(&session, &response))
}

/// `resumeSession(source, checkpoint, resume, options?)` → `{ session, step }`.
#[wasm_bindgen(js_name = resumeSession)]
pub fn resume_session(source: &str, checkpoint: JsValue, resume: JsValue, options: JsValue) -> Result<JsValue, JsValue> {
    let checkpoint = required("checkpoint", &checkpoint)?;
    let resume = required("resume", &resume)?;
    to_js(api::resume_session_json(source, &checkpoint, &resume, from_js(&options)?.as_deref()))
}

/// `isResumeCompatible(oldSource, newSource, policy?)` → `{ ok, reasons }`.
#[wasm_bindgen(js_name = isResumeCompatible)]
pub fn is_resume_compatible(old_source: &str, new_source: &str, policy: JsValue) -> Result<JsValue, JsValue> {
    to_js(api::is_resume_compatible_json(old_source, new_source, from_js(&policy)?.as_deref()))
}

/// The jevy-core version.
#[wasm_bindgen]
pub fn version() -> String {
    jevy_core::VERSION.to_owned()
}
