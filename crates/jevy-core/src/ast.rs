//! Syntax tree for `.jevy` flows. `to_json` mirrors the reference `parseFlow` output.

use crate::diagnostics::Span;
use crate::json::{num, object};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub enum Scalar {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
}

impl Scalar {
    pub fn to_json(&self) -> Value {
        match self {
            Scalar::Str(s) => Value::from(s.clone()),
            Scalar::Num(n) => num(*n),
            Scalar::Bool(b) => Value::from(*b),
            Scalar::Null => Value::Null,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Named {
    pub name: String,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry<T> {
    pub name: String,
    pub span: Span,
    pub value: T,
}

/// An opaque media primitive. Media is input/state-only and never appears in outputs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MediaKind {
    Image,
    Audio,
    Video,
    Pdf,
}

impl MediaKind {
    pub const ALL: [MediaKind; 4] = [MediaKind::Image, MediaKind::Audio, MediaKind::Video, MediaKind::Pdf];

    pub fn as_str(self) -> &'static str {
        match self {
            MediaKind::Image => "image",
            MediaKind::Audio => "audio",
            MediaKind::Video => "video",
            MediaKind::Pdf => "pdf",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        MediaKind::ALL.into_iter().find(|kind| kind.as_str() == name)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum TypeExprKind {
    String,
    Number,
    Boolean,
    Media(MediaKind),
    Literal(String),
    Alias(String),
    Array(Box<TypeExpr>),
    Optional(Box<TypeExpr>),
    Union(Vec<TypeExpr>),
    Record(Vec<Field>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct TypeExpr {
    pub kind: TypeExprKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub name: String,
    pub span: Span,
    pub ty: TypeExpr,
    pub default: Option<Scalar>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ExprKind {
    Literal(Scalar),
    Name(String),
    Field { base: Box<Expr>, name: String },
    Array(Vec<Expr>),
    Record(Vec<Entry<Expr>>),
    Scan { first: bool, source: Box<Expr>, variable: Named, predicate: Box<Expr> },
    Call { name: String, args: Vec<Expr> },
    Not(Box<Expr>),
    Binary { op: String, left: Box<Expr>, right: Box<Expr> },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Expr {
    pub kind: ExprKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TargetKind {
    Goto { name: String, updates: Vec<Entry<Expr>> },
    Return(Expr),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub kind: TargetKind,
    pub span: Span,
}

impl Target {
    pub fn goto_name(&self) -> Option<&str> {
        match &self.kind {
            TargetKind::Goto { name, .. } => Some(name),
            TargetKind::Return(_) => None,
        }
    }

    pub fn goto_updates(&self) -> &[Entry<Expr>] {
        match &self.kind {
            TargetKind::Goto { updates, .. } => updates,
            TargetKind::Return(_) => &[],
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Arm {
    pub span: Span,
    pub test: Option<Expr>,
    pub target: Target,
}

#[derive(Clone, Debug, PartialEq)]
pub enum QuestionKind {
    Choice { options: Vec<Entry<String>> },
    Score { levels: Vec<Entry<String>> },
    Bool { yes: Option<Entry<String>>, no: Option<Entry<String>> },
}

impl QuestionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            QuestionKind::Choice { .. } => "choice",
            QuestionKind::Score { .. } => "score",
            QuestionKind::Bool { .. } => "bool",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Question {
    pub name: String,
    pub span: Span,
    pub ask: Entry<String>,
    /// `min_confidence`, `min_margin` (numbers) and `default` (bool, number, or option name).
    pub opts: Vec<Entry<Scalar>>,
    pub kind: QuestionKind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Routing {
    Route { arms: Vec<Arm>, uncertain_after: Option<usize> },
    Match { question: Named, branches: Vec<Entry<Target>> },
}

#[derive(Clone, Debug, PartialEq)]
pub struct WaitEvent {
    pub span: Span,
    pub name: String,
    pub bind: Option<Named>,
    pub ty: Option<TypeExpr>,
    pub target: Target,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WaitArm {
    pub span: Span,
    pub target: Target,
}

#[derive(Clone, Debug, PartialEq)]
pub enum NodeKind {
    Guard {
        arms: Vec<Arm>,
    },
    Leaf {
        target: Target,
    },
    Judge {
        model: Option<Entry<String>>,
        state: Vec<Entry<Expr>>,
        opts: Vec<Entry<f64>>,
        questions: Vec<Question>,
        uncertain: Option<Target>,
        error: Option<Target>,
        routing: Routing,
    },
    Escalate {
        model: Option<Entry<String>>,
        state: Vec<Entry<Expr>>,
        ask: Entry<String>,
        returns: Option<TypeExpr>,
        max_output_tokens: Option<Entry<f64>>,
        then: Option<Target>,
        error: Target,
    },
    Probe {
        source: Entry<String>,
        params: Vec<Entry<Expr>>,
        returns: TypeExpr,
        bind: Option<Named>,
        error_bind: Option<Named>,
        error: Target,
        then: Target,
    },
    Wait {
        after_seconds: Option<Entry<Expr>>,
        deadline: Option<Entry<Expr>>,
        timer: Option<WaitArm>,
        events: Vec<WaitEvent>,
        on_deadline: Option<WaitArm>,
        limit: Option<WaitArm>,
        cancel: WaitArm,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub name: String,
    pub span: Span,
    pub kind: NodeKind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum HeaderValue {
    Str(String),
    Num(f64),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Program {
    pub name: String,
    pub span: Span,
    pub version: String,
    pub header: Vec<Entry<HeaderValue>>,
    pub types: Vec<Entry<TypeExpr>>,
    pub input: Vec<Field>,
    pub store: Option<Vec<Field>>,
    /// A record block (`output { ... }`) parses as a record type expression.
    pub output: TypeExpr,
    pub bindings: Vec<Entry<Expr>>,
    pub start: Named,
    pub nodes: Vec<Node>,
}

pub const RESERVED: [&str; 12] = ["input", "answer", "return", "when", "else", "and", "or", "not", "in", "true", "false", "null"];
pub const BUILTINS: [&str; 6] = ["starts_with", "ends_with", "contains", "lower", "len", "any_in"];

pub fn is_reserved(name: &str) -> bool {
    RESERVED.contains(&name)
}

// ---------------------------------------------------------------------------------------------
// JSON, shaped like the reference AST (absent optional keys are omitted, as JSON.stringify does).

fn named(name: &str, span: Span) -> Vec<(&'static str, Value)> {
    vec![("name", Value::from(name)), ("span", span.to_json())]
}

fn entry<T>(entry: &Entry<T>, value: impl Fn(&T) -> Value) -> Value {
    let mut fields = named(&entry.name, entry.span);
    fields.push(("value", value(&entry.value)));
    object(fields)
}

fn string_entry(e: &Entry<String>) -> Value {
    entry(e, |s| Value::from(s.clone()))
}

impl TypeExpr {
    pub fn to_json(&self) -> Value {
        let mut fields: Vec<(&str, Value)> = Vec::new();
        match &self.kind {
            TypeExprKind::String => fields.push(("kind", "string".into())),
            TypeExprKind::Number => fields.push(("kind", "number".into())),
            TypeExprKind::Boolean => fields.push(("kind", "boolean".into())),
            TypeExprKind::Media(kind) => fields.push(("kind", kind.as_str().into())),
            TypeExprKind::Literal(v) => fields.extend([("kind", "literal".into()), ("value", v.clone().into())]),
            TypeExprKind::Alias(n) => fields.extend([("kind", "alias".into()), ("name", n.clone().into())]),
            TypeExprKind::Array(item) => fields.extend([("kind", "array".into()), ("item", item.to_json())]),
            TypeExprKind::Optional(item) => fields.extend([("kind", "optional".into()), ("item", item.to_json())]),
            TypeExprKind::Union(m) => {
                fields.extend([("kind", "union".into()), ("members", m.iter().map(TypeExpr::to_json).collect())])
            }
            TypeExprKind::Record(f) => {
                fields.extend([("kind", "record".into()), ("fields", f.iter().map(Field::to_json).collect())])
            }
        }
        fields.push(("span", self.span.to_json()));
        object(fields)
    }
}

impl Field {
    pub fn to_json(&self) -> Value {
        let mut fields = named(&self.name, self.span);
        fields.push(("type", self.ty.to_json()));
        if let Some(default) = &self.default {
            fields.push(("default", default.to_json()));
        }
        object(fields)
    }
}

impl Expr {
    pub fn to_json(&self) -> Value {
        let mut fields: Vec<(&str, Value)> = Vec::new();
        match &self.kind {
            ExprKind::Literal(v) => fields.extend([("kind", "literal".into()), ("value", v.to_json())]),
            ExprKind::Name(n) => fields.extend([("kind", "name".into()), ("name", n.clone().into())]),
            ExprKind::Field { base, name } => {
                fields.extend([("kind", "field".into()), ("base", base.to_json()), ("name", name.clone().into())])
            }
            ExprKind::Array(items) => {
                fields.extend([("kind", "array".into()), ("items", items.iter().map(Expr::to_json).collect())])
            }
            ExprKind::Record(entries) => fields.extend([
                ("kind", "record".into()),
                ("fields", entries.iter().map(|e| entry(e, Expr::to_json)).collect()),
            ]),
            ExprKind::Scan { first, source, variable, predicate } => fields.extend([
                ("kind", "scan".into()),
                ("name", if *first { "first" } else { "any" }.into()),
                ("source", source.to_json()),
                ("variable", object(named(&variable.name, variable.span))),
                ("predicate", predicate.to_json()),
            ]),
            ExprKind::Call { name, args } => fields.extend([
                ("kind", "call".into()),
                ("name", name.clone().into()),
                ("args", args.iter().map(Expr::to_json).collect()),
            ]),
            ExprKind::Not(operand) => fields.extend([("kind", "not".into()), ("operand", operand.to_json())]),
            ExprKind::Binary { op, left, right } => fields.extend([
                ("kind", "binary".into()),
                ("op", op.clone().into()),
                ("left", left.to_json()),
                ("right", right.to_json()),
            ]),
        }
        fields.push(("span", self.span.to_json()));
        object(fields)
    }
}

impl Target {
    pub fn to_json(&self) -> Value {
        match &self.kind {
            TargetKind::Goto { name, updates } => {
                let mut fields = vec![("kind", "goto".into()), ("name", name.clone().into())];
                if !updates.is_empty() {
                    fields.push(("updates", state_json(updates)));
                }
                fields.push(("span", self.span.to_json()));
                object(fields)
            }
            TargetKind::Return(expr) => {
                object([("kind", "return".into()), ("expr", expr.to_json()), ("span", self.span.to_json())])
            }
        }
    }
}

impl Arm {
    pub fn to_json(&self) -> Value {
        let mut fields = vec![("span", self.span.to_json())];
        if let Some(test) = &self.test {
            fields.push(("test", test.to_json()));
        }
        fields.push(("target", self.target.to_json()));
        object(fields)
    }
}

impl Question {
    pub fn to_json(&self) -> Value {
        let mut fields = named(&self.name, self.span);
        fields.push(("kind", self.kind.as_str().into()));
        fields.push(("ask", string_entry(&self.ask)));
        fields.push(("opts", self.opts.iter().map(|e| entry(e, Scalar::to_json)).collect()));
        match &self.kind {
            QuestionKind::Choice { options } => fields.push(("options", options.iter().map(string_entry).collect())),
            QuestionKind::Score { levels } => fields.push(("levels", levels.iter().map(string_entry).collect())),
            QuestionKind::Bool { yes, no } => {
                if let Some(yes) = yes {
                    fields.push(("yes", string_entry(yes)));
                }
                if let Some(no) = no {
                    fields.push(("no", string_entry(no)));
                }
            }
        }
        object(fields)
    }
}

impl Routing {
    pub fn to_json(&self) -> Value {
        match self {
            Routing::Route { arms, uncertain_after } => {
                let mut fields = vec![("kind", "route".into()), ("arms", arms.iter().map(Arm::to_json).collect())];
                if let Some(n) = uncertain_after {
                    fields.push(("uncertainAfter", Value::from(*n)));
                }
                object(fields)
            }
            Routing::Match { question, branches } => object([
                ("kind", "match".into()),
                ("question", object(named(&question.name, question.span))),
                ("branches", branches.iter().map(|b| entry(b, Target::to_json)).collect()),
            ]),
        }
    }
}

fn state_json(state: &[Entry<Expr>]) -> Value {
    state.iter().map(|e| entry(e, Expr::to_json)).collect()
}

impl Node {
    pub fn kind_str(&self) -> &'static str {
        match self.kind {
            NodeKind::Guard { .. } => "guard",
            NodeKind::Leaf { .. } => "leaf",
            NodeKind::Judge { .. } => "judge",
            NodeKind::Escalate { .. } => "escalate",
            NodeKind::Probe { .. } => "probe",
            NodeKind::Wait { .. } => "wait",
        }
    }

    pub fn to_json(&self) -> Value {
        let mut fields = named(&self.name, self.span);
        fields.push(("kind", self.kind_str().into()));
        match &self.kind {
            NodeKind::Guard { arms } => fields.push(("arms", arms.iter().map(Arm::to_json).collect())),
            NodeKind::Leaf { target } => fields.push(("target", target.to_json())),
            NodeKind::Judge { model, state, opts, questions, uncertain, error, routing } => {
                if let Some(model) = model {
                    fields.push(("model", string_entry(model)));
                }
                fields.push(("state", state_json(state)));
                fields.push(("questions", questions.iter().map(Question::to_json).collect()));
                fields.push(("opts", opts.iter().map(|e| entry(e, |n| num(*n))).collect()));
                if let Some(t) = uncertain {
                    fields.push(("uncertain", t.to_json()));
                }
                if let Some(t) = error {
                    fields.push(("error", t.to_json()));
                }
                fields.push(("routing", routing.to_json()));
            }
            NodeKind::Escalate { model, state, ask, returns, max_output_tokens, then, error } => {
                if let Some(model) = model {
                    fields.push(("model", string_entry(model)));
                }
                fields.push(("state", state_json(state)));
                fields.push(("ask", string_entry(ask)));
                if let Some(returns) = returns {
                    fields.push(("returns", returns.to_json()));
                }
                if let Some(max) = max_output_tokens {
                    fields.push(("maxOutputTokens", entry(max, |n| num(*n))));
                }
                if let Some(then) = then {
                    fields.push(("then", then.to_json()));
                }
                fields.push(("error", error.to_json()));
            }
            NodeKind::Probe { source, params, returns, bind, error_bind, error, then } => {
                fields.push(("source", string_entry(source)));
                fields.push(("params", state_json(params)));
                fields.push(("returns", returns.to_json()));
                if let Some(b) = bind {
                    fields.push(("bind", object(named(&b.name, b.span))));
                }
                if let Some(eb) = error_bind {
                    fields.push(("errorBind", object(named(&eb.name, eb.span))));
                }
                fields.push(("error", error.to_json()));
                fields.push(("then", then.to_json()));
            }
            NodeKind::Wait { after_seconds, deadline, timer, events, on_deadline, limit, cancel } => {
                if let Some(a) = after_seconds {
                    fields.push(("afterSeconds", entry(a, Expr::to_json)));
                }
                if let Some(d) = deadline {
                    fields.push(("deadline", entry(d, Expr::to_json)));
                }
                let arm_json = |arm: &WaitArm| object([("span", arm.span.to_json()), ("target", arm.target.to_json())]);
                if let Some(t) = timer {
                    fields.push(("timer", arm_json(t)));
                }
                fields.push((
                    "events",
                    events
                        .iter()
                        .map(|ev| {
                            let mut ef = vec![("span", ev.span.to_json()), ("name", ev.name.clone().into())];
                            if let Some(b) = &ev.bind {
                                ef.push(("bind", object(named(&b.name, b.span))));
                            }
                            if let Some(t) = &ev.ty {
                                ef.push(("type", t.to_json()));
                            }
                            ef.push(("target", ev.target.to_json()));
                            object(ef)
                        })
                        .collect(),
                ));
                if let Some(d) = on_deadline {
                    fields.push(("onDeadline", arm_json(d)));
                }
                if let Some(l) = limit {
                    fields.push(("limit", arm_json(l)));
                }
                fields.push(("cancel", arm_json(cancel)));
            }
        }
        object(fields)
    }
}

impl Program {
    pub fn to_json(&self) -> Value {
        let mut fields = named(&self.name, self.span);
        fields.push(("version", self.version.clone().into()));
        fields.push((
            "header",
            self.header
                .iter()
                .map(|e| {
                    entry(e, |v| match v {
                        HeaderValue::Str(s) => Value::from(s.clone()),
                        HeaderValue::Num(n) => num(*n),
                    })
                })
                .collect(),
        ));
        fields.push(("types", self.types.iter().map(|e| entry(e, TypeExpr::to_json)).collect()));
        fields.push(("input", self.input.iter().map(Field::to_json).collect()));
        if let Some(store) = &self.store {
            fields.push(("store", store.iter().map(Field::to_json).collect()));
        }
        fields.push(("output", self.output.to_json()));
        if !self.bindings.is_empty() {
            fields.push(("bindings", state_json(&self.bindings)));
        }
        fields.push(("start", object(named(&self.start.name, self.start.span))));
        fields.push(("nodes", self.nodes.iter().map(Node::to_json).collect()));
        object(fields)
    }
}
