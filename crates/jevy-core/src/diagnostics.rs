//! Diagnostics with 1-based, end-exclusive spans measured in UTF-16 columns.

use crate::json::object;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Span {
    pub line: u32,
    pub col: u32,
    pub end_line: u32,
    pub end_col: u32,
}

impl Span {
    pub const START: Span = Span { line: 1, col: 1, end_line: 1, end_col: 1 };

    pub fn to_json(self) -> Value {
        object([
            ("line", Value::from(self.line)),
            ("col", Value::from(self.col)),
            ("endLine", Value::from(self.end_line)),
            ("endCol", Value::from(self.end_col)),
        ])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Diagnostic {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub hint: Option<String>,
    pub span: Span,
}

impl Diagnostic {
    pub fn error(code: &str, message: impl Into<String>, span: Span) -> Self {
        Diagnostic { code: code.into(), severity: Severity::Error, message: message.into(), hint: None, span }
    }

    pub fn is_error(&self) -> bool {
        self.severity == Severity::Error
    }

    pub fn to_json(&self) -> Value {
        let mut entries = vec![
            ("code", Value::from(self.code.clone())),
            ("severity", Value::from(self.severity.as_str())),
            ("message", Value::from(self.message.clone())),
        ];
        if let Some(hint) = &self.hint {
            entries.push(("hint", Value::from(hint.clone())));
        }
        entries.push(("span", self.span.to_json()));
        object(entries)
    }

    /// `line:col severity CODE: message`, the source line, and a caret underline.
    pub fn format(&self, source: &str) -> String {
        let Span { line, col, end_line, end_col } = self.span;
        let row = source.split("\r\n").flat_map(|l| l.split(['\r', '\n'])).nth(line as usize - 1).unwrap_or("");
        let row_len = crate::json::utf16_len(row) as u32;
        let width = ((if end_line == line { end_col } else { row_len + 1 }) as i64 - col as i64).max(1) as usize;
        // Keep tabs so the caret lines up; every other UTF-16 unit becomes a space.
        let mut indent = String::new();
        let mut seen = 0u32;
        for c in row.chars() {
            let units = c.len_utf16() as u32;
            if seen + units > col.saturating_sub(1) {
                break;
            }
            seen += units;
            if c == '\t' {
                indent.push('\t');
            } else {
                indent.push_str(&" ".repeat(units as usize));
            }
        }
        let mut text = format!(
            "{line}:{col} {} {}: {}\n{row}\n{indent}{}",
            self.severity.as_str(),
            self.code,
            self.message,
            "^".repeat(width)
        );
        if let Some(hint) = &self.hint {
            text.push_str("\nHint: ");
            text.push_str(hint);
        }
        text
    }
}

/// Warning codes never block compilation.
pub fn severity_of(code: &str) -> Severity {
    match code {
        "JY107" | "JY303" | "JY404" | "JY501" | "JY502" => Severity::Warning,
        _ => Severity::Error,
    }
}

/// Collects diagnostics in the order the checker discovers them.
#[derive(Default, Debug)]
pub struct Reporter {
    pub diagnostics: Vec<Diagnostic>,
}

impl Reporter {
    pub fn report(&mut self, code: &str, message: impl Into<String>, span: Span) {
        self.diagnostics.push(Diagnostic {
            code: code.into(),
            severity: severity_of(code),
            message: message.into(),
            hint: None,
            span,
        });
    }

    pub fn has_errors(&self) -> bool {
        self.diagnostics.iter().any(Diagnostic::is_error)
    }
}
