//! Python extension module `jevy._jevy`: string-in, string-out wrappers over
//! `jevy_core::api`. The idiomatic API lives in `python/jevy/__init__.py`.

use jevy_core::api;
use pyo3::prelude::*;

/// `check_json(source, policy_json=None) -> str`
#[pyfunction]
#[pyo3(signature = (source, policy_json=None))]
fn check_json(source: &str, policy_json: Option<&str>) -> String {
    api::check_flow_json(source, policy_json)
}

/// `parse_json(source) -> str`
#[pyfunction]
fn parse_json(source: &str) -> String {
    api::parse_flow_json(source)
}

/// `normalize_json(raw_json, question_json) -> str`; `raw_json=None` means the answer was omitted.
#[pyfunction]
#[pyo3(signature = (raw_json, question_json))]
fn normalize_json(raw_json: Option<&str>, question_json: &str) -> String {
    api::normalize_json(raw_json, question_json)
}

/// `start_session_json(source, input_json, options_json=None) -> str`
#[pyfunction]
#[pyo3(signature = (source, input_json, options_json=None))]
fn start_session_json(source: &str, input_json: &str, options_json: Option<&str>) -> String {
    api::start_session_json(source, input_json, options_json)
}

/// `step_session_json(session_json, response_json) -> str`
#[pyfunction]
fn step_session_json(session_json: &str, response_json: &str) -> String {
    api::step_session_json(session_json, response_json)
}

/// `resume_session_json(source, checkpoint_json, resume_json, options_json=None) -> str`
#[pyfunction]
#[pyo3(signature = (source, checkpoint_json, resume_json, options_json=None))]
fn resume_session_json(source: &str, checkpoint_json: &str, resume_json: &str, options_json: Option<&str>) -> String {
    api::resume_session_json(source, checkpoint_json, resume_json, options_json)
}

/// `is_resume_compatible_json(old_source, new_source, policy_json=None) -> str`
#[pyfunction]
#[pyo3(signature = (old_source, new_source, policy_json=None))]
fn is_resume_compatible_json(old_source: &str, new_source: &str, policy_json: Option<&str>) -> String {
    api::is_resume_compatible_json(old_source, new_source, policy_json)
}

#[pymodule]
fn _jevy(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add("__version__", jevy_core::VERSION)?;
    m.add_function(wrap_pyfunction!(check_json, m)?)?;
    m.add_function(wrap_pyfunction!(parse_json, m)?)?;
    m.add_function(wrap_pyfunction!(normalize_json, m)?)?;
    m.add_function(wrap_pyfunction!(start_session_json, m)?)?;
    m.add_function(wrap_pyfunction!(step_session_json, m)?)?;
    m.add_function(wrap_pyfunction!(resume_session_json, m)?)?;
    m.add_function(wrap_pyfunction!(is_resume_compatible_json, m)?)?;
    Ok(())
}
