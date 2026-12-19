//! C ABI over the jevy-core JSON boundary.
//!
//! Every function takes NUL-terminated UTF-8 and returns a newly allocated NUL-terminated
//! UTF-8 JSON string that the caller must release with [`jevy_free_string`]. Functions never
//! return NULL and never unwind across the boundary: bad arguments and panics come back as
//! `{"error":{"kind":"argument"|"panic","message":"..."}}`.

use jevy_core::api;
use std::ffi::{c_char, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

fn error_json(kind: &str, message: &str) -> String {
    format!(
        "{{\"error\":{{\"kind\":{},\"message\":{}}}}}",
        jevy_core::json::quote(kind),
        jevy_core::json::quote(message)
    )
}

fn into_c(text: String) -> *mut c_char {
    // JSON escapes control characters, so interior NULs cannot occur; strip defensively anyway.
    CString::new(text.replace('\0', "")).map(CString::into_raw).unwrap_or(ptr::null_mut())
}

/// Reads a required or optional string argument.
unsafe fn arg<'a>(name: &str, value: *const c_char, required: bool) -> Result<Option<&'a str>, String> {
    if value.is_null() {
        return if required { Err(error_json("argument", &format!("{name} must not be NULL"))) } else { Ok(None) };
    }
    CStr::from_ptr(value)
        .to_str()
        .map(Some)
        .map_err(|_| error_json("argument", &format!("{name} is not valid UTF-8")))
}

fn guarded(body: impl FnOnce() -> Result<String, String>) -> *mut c_char {
    let text = match catch_unwind(AssertUnwindSafe(body)) {
        Ok(Ok(text)) | Ok(Err(text)) => text,
        Err(_) => error_json("panic", "jevy-core panicked; please report this flow"),
    };
    into_c(text)
}

/// Checks a flow. `policy_json` may be NULL. Returns `{ ok, diagnostics, analysis }`.
///
/// # Safety
/// `source` must be a valid NUL-terminated string; `policy_json` must be NULL or one.
#[no_mangle]
pub unsafe extern "C" fn jevy_check_json(source: *const c_char, policy_json: *const c_char) -> *mut c_char {
    guarded(|| {
        let source = arg("source", source, true)?.unwrap_or_default();
        Ok(api::check_flow_json(source, arg("policy_json", policy_json, false)?))
    })
}

/// Parses a flow. Returns `{ ok: true, program }` or `{ ok: false, diagnostics }`.
///
/// # Safety
/// `source` must be a valid NUL-terminated string.
#[no_mangle]
pub unsafe extern "C" fn jevy_parse_json(source: *const c_char) -> *mut c_char {
    guarded(|| Ok(api::parse_flow_json(arg("source", source, true)?.unwrap_or_default())))
}

/// Normalizes one raw provider answer. `raw_json` may be NULL for an omitted answer.
/// Returns `{ answer }` or `{ failure }`.
///
/// # Safety
/// `question_json` must be a valid NUL-terminated string; `raw_json` must be NULL or one.
#[no_mangle]
pub unsafe extern "C" fn jevy_normalize_json(raw_json: *const c_char, question_json: *const c_char) -> *mut c_char {
    guarded(|| {
        let question = arg("question_json", question_json, true)?.unwrap_or_default();
        Ok(api::normalize_json(arg("raw_json", raw_json, false)?, question))
    })
}

/// Starts a run. `options_json` may be NULL. Returns `{ session, step }`.
///
/// # Safety
/// `source` and `input_json` must be valid NUL-terminated strings; `options_json` must be NULL or one.
#[no_mangle]
pub unsafe extern "C" fn jevy_eval_start_json(
    source: *const c_char,
    input_json: *const c_char,
    options_json: *const c_char,
) -> *mut c_char {
    guarded(|| {
        let source = arg("source", source, true)?.unwrap_or_default();
        let input = arg("input_json", input_json, true)?.unwrap_or_default();
        Ok(api::start_session_json(source, input, arg("options_json", options_json, false)?))
    })
}

/// Supplies the response to the pending request of `session_json` (the `session` member of
/// the previous result). Returns the next `{ session, step }`.
///
/// # Safety
/// Both arguments must be valid NUL-terminated strings.
#[no_mangle]
pub unsafe extern "C" fn jevy_eval_step_json(session_json: *const c_char, response_json: *const c_char) -> *mut c_char {
    guarded(|| {
        let session = arg("session_json", session_json, true)?.unwrap_or_default();
        let response = arg("response_json", response_json, true)?.unwrap_or_default();
        Ok(api::step_session_json(session, response))
    })
}

/// Resumes a suspended flow from `checkpoint_json` and `resume_json`. `options_json` may be NULL.
/// Returns `{ session, step }`.
///
/// # Safety
/// `source`, `checkpoint_json`, and `resume_json` must be valid NUL-terminated strings; `options_json` must be NULL or one.
#[no_mangle]
pub unsafe extern "C" fn jevy_eval_resume_json(
    source: *const c_char,
    checkpoint_json: *const c_char,
    resume_json: *const c_char,
    options_json: *const c_char,
) -> *mut c_char {
    guarded(|| {
        let source = arg("source", source, true)?.unwrap_or_default();
        let checkpoint = arg("checkpoint_json", checkpoint_json, true)?.unwrap_or_default();
        let resume = arg("resume_json", resume_json, true)?.unwrap_or_default();
        Ok(api::resume_session_json(source, checkpoint, resume, arg("options_json", options_json, false)?))
    })
}

/// Checks whether `new_source` can safely resume checkpoints persisted by `old_source`.
/// `policy_json` may be NULL. Returns `{ ok, reasons }`.
///
/// # Safety
/// `old_source` and `new_source` must be valid NUL-terminated strings; `policy_json` must be NULL or one.
#[no_mangle]
pub unsafe extern "C" fn jevy_is_resume_compatible_json(
    old_source: *const c_char,
    new_source: *const c_char,
    policy_json: *const c_char,
) -> *mut c_char {
    guarded(|| {
        let old_source = arg("old_source", old_source, true)?.unwrap_or_default();
        let new_source = arg("new_source", new_source, true)?.unwrap_or_default();
        Ok(api::is_resume_compatible_json(old_source, new_source, arg("policy_json", policy_json, false)?))
    })
}

/// Releases a string returned by any `jevy_*_json` function. NULL is ignored.
///
/// # Safety
/// `value` must be NULL or a pointer returned by this library that was not already freed.
#[no_mangle]
pub unsafe extern "C" fn jevy_free_string(value: *mut c_char) {
    if !value.is_null() {
        drop(CString::from_raw(value));
    }
}

/// The library version as a static NUL-terminated string. Do not free it.
#[no_mangle]
pub extern "C" fn jevy_version() -> *const c_char {
    concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr().cast()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Copies and frees a returned string.
    fn call(result: *mut c_char) -> String {
        let text = unsafe { CStr::from_ptr(result) }.to_str().unwrap().to_owned();
        unsafe { jevy_free_string(result) };
        text
    }

    fn c(text: &str) -> CString {
        CString::new(text).unwrap()
    }

    const FLOW: &str = r#"flow Demo 1.0.0 {}
input { text: string }
output { urgent: boolean }
start -> read
judge read {
  state: [input.text]
  urgent: bool { ask: "Is this urgent?" }
  on error -> return { urgent: true }
  route { when urgent -> return { urgent: true } else -> return { urgent: false } }
}"#;

    #[test]
    fn checks_and_steps_through_the_c_abi() {
        let source = c(FLOW);
        let checked = call(unsafe { jevy_check_json(source.as_ptr(), ptr::null()) });
        assert!(checked.starts_with(r#"{"ok":true,"diagnostics":[]"#), "{checked}");

        let started = call(unsafe { jevy_eval_start_json(source.as_ptr(), c(r#"{"text":"fire"}"#).as_ptr(), ptr::null()) });
        assert!(started.contains(r#""status":"need_judgment""#), "{started}");
        let session = &started[started.find(r#"{"source""#).unwrap()..started.find(r#","step":"#).unwrap()];
        let response = c(r#"{"answers":{"urgent":{"type":"bool","p":0.2}}}"#);
        let done = call(unsafe { jevy_eval_step_json(c(session).as_ptr(), response.as_ptr()) });
        assert!(done.contains(r#""status":"done","output":{"urgent":false}"#), "{done}");
    }

    #[test]
    fn scalar_outputs_cross_the_c_abi() {
        let source = c(&FLOW
            .replace("output { urgent: boolean }", "output: boolean")
            .replace("return { urgent: true }", "return true")
            .replace("return { urgent: false }", "return false"));
        let checked = call(unsafe { jevy_check_json(source.as_ptr(), ptr::null()) });
        assert!(checked.starts_with(r#"{"ok":true,"diagnostics":[]"#), "{checked}");
        let started = call(unsafe { jevy_eval_start_json(source.as_ptr(), c(r#"{"text":"fire"}"#).as_ptr(), ptr::null()) });
        let session = &started[started.find(r#"{"source""#).unwrap()..started.find(r#","step":"#).unwrap()];
        let response = c(r#"{"answers":{"urgent":{"type":"bool","p":0.9}}}"#);
        let done = call(unsafe { jevy_eval_step_json(c(session).as_ptr(), response.as_ptr()) });
        assert!(done.contains(r#""status":"done","output":true"#), "{done}");
    }

    #[test]
    fn null_and_bad_arguments_are_reported_not_crashed() {
        let result = call(unsafe { jevy_check_json(ptr::null(), ptr::null()) });
        assert_eq!(result, r#"{"error":{"kind":"argument","message":"source must not be NULL"}}"#);
        let result = call(unsafe { jevy_normalize_json(ptr::null(), c("{").as_ptr()) });
        assert!(result.starts_with(r#"{"error":{"kind":"argument""#), "{result}");
        unsafe { jevy_free_string(ptr::null_mut()) };
        let version = unsafe { CStr::from_ptr(jevy_version()) }.to_str().unwrap();
        assert_eq!(version, env!("CARGO_PKG_VERSION"));
    }
}
