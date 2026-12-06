//! # jevy-core
//!
//! A language-agnostic, sans-IO implementation of jevy, a small language for
//! decision flows where a model answers narrow questions with probabilities and ordered,
//! statically checked rules make the call.
//!
//! The crate never performs I/O and has no async runtime. Hosts in any language drive a
//! [`Session`] with their own HTTP client, or use the JSON boundary in [`api`] across an FFI.
//!
//! | Stage | Rust | JSON boundary |
//! | --- | --- | --- |
//! | Parse | [`parse_flow`] | [`api::parse_flow_json`] |
//! | Check | [`check_flow`] | [`api::check_flow_json`] |
//! | Normalize | [`normalize()`] | [`api::normalize_json`] |
//! | Run | [`Session`] | [`api::start_session_json`], [`api::step_session_json`] |

pub mod api;
pub mod ast;
pub mod check;
pub mod diagnostics;
pub mod eval;
pub mod expr;
pub mod json;
pub mod lexer;
pub mod media;
pub mod normalize;
pub mod parser;
pub mod pricing;
pub mod types;

pub use check::{check_flow, compile_flow, CheckResult, CompilePolicy, CompiledFlow, StaticAnalysis};
pub use diagnostics::{Diagnostic, Severity, Span};
pub use eval::{
    EscalateRequest, EscalationResponse, EvalError, JudgmentRequest, JudgmentResponse, ResponseMeta, Session,
    SessionOptions, Step, Trace,
};
pub use normalize::{normalize, Observation, QuestionObservation, QuestionSpec};
pub use parser::parse_flow;

/// The crate version, for hosts that report it.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Compiles `source`, returning the flow or every diagnostic when it has errors.
pub fn compile(source: &str, policy: &CompilePolicy) -> Result<CompiledFlow, Vec<Diagnostic>> {
    match compile_flow(source, policy) {
        (_, Some(flow)) => Ok(flow),
        (diagnostics, None) => Err(diagnostics),
    }
}
