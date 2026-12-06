//! Structural types, alias resolution, subtyping, JSON Schema emission, and value validation.
//!
//! Types are shared through `Arc` so union de-duplication can use pointer identity exactly
//! where the reference relies on object identity.

use crate::ast::{Entry, Field, Scalar, TypeExpr, TypeExprKind};
use crate::diagnostics::{Reporter, Span};
use crate::json::{num, object};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub type Ty = Arc<Type>;

#[derive(Clone, Debug, PartialEq)]
pub enum Lit {
    Str(String),
    Num(f64),
    Bool(bool),
}

impl Lit {
    pub fn kind(&self) -> &'static str {
        match self {
            Lit::Str(_) => "string",
            Lit::Num(_) => "number",
            Lit::Bool(_) => "boolean",
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Lit::Str(s) => Value::from(s.clone()),
            Lit::Num(n) => num(*n),
            Lit::Bool(b) => Value::from(*b),
        }
    }

    /// `===` against a JSON value.
    pub fn matches(&self, value: &Value) -> bool {
        match (self, value) {
            (Lit::Str(a), Value::String(b)) => a == b,
            (Lit::Num(a), Value::Number(b)) => Some(*a) == b.as_f64(),
            (Lit::Bool(a), Value::Bool(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedField {
    pub name: String,
    pub ty: Ty,
    pub default: Option<Scalar>,
}

#[derive(Debug, PartialEq)]
pub enum Type {
    String,
    Number,
    Boolean,
    Null,
    Invalid,
    Never,
    Literal(Lit),
    Array(Ty),
    Union(Vec<Ty>),
    Record(Vec<ResolvedField>),
}

impl Type {
    pub fn kind(&self) -> &'static str {
        match self {
            Type::String => "string",
            Type::Number => "number",
            Type::Boolean => "boolean",
            Type::Null => "null",
            Type::Invalid => "invalid",
            Type::Never => "never",
            Type::Literal(_) => "literal",
            Type::Array(_) => "array",
            Type::Union(_) => "union",
            Type::Record(_) => "record",
        }
    }
}

pub fn boolean() -> Ty {
    Arc::new(Type::Boolean)
}
pub fn number() -> Ty {
    Arc::new(Type::Number)
}
pub fn string() -> Ty {
    Arc::new(Type::String)
}
pub fn null() -> Ty {
    Arc::new(Type::Null)
}
pub fn invalid() -> Ty {
    Arc::new(Type::Invalid)
}

pub fn literal_type(value: &Scalar) -> Ty {
    Arc::new(match value {
        Scalar::Null => Type::Null,
        Scalar::Str(s) => Type::Literal(Lit::Str(s.clone())),
        Scalar::Num(n) => Type::Literal(Lit::Num(*n)),
        Scalar::Bool(b) => Type::Literal(Lit::Bool(*b)),
    })
}

pub fn members(ty: &Ty) -> Vec<Ty> {
    match &**ty {
        Type::Union(members) => members.clone(),
        Type::Never => Vec::new(),
        _ => vec![ty.clone()],
    }
}

fn duplicate(a: &Ty, b: &Ty) -> bool {
    if Arc::ptr_eq(a, b) {
        return true;
    }
    match (&**a, &**b) {
        (Type::Literal(x), Type::Literal(y)) => match (x, y) {
            (Lit::Str(x), Lit::Str(y)) => x == y,
            (Lit::Num(x), Lit::Num(y)) => x == y,
            (Lit::Bool(x), Lit::Bool(y)) => x == y,
            _ => false,
        },
        (Type::Record(_), _) | (Type::Array(_), _) | (Type::Literal(_), _) => false,
        (x, y) => x.kind() == y.kind(),
    }
}

pub fn union(types: Vec<Ty>) -> Ty {
    let flat: Vec<Ty> = types.iter().flat_map(members).collect();
    let mut unique: Vec<Ty> = Vec::new();
    for (i, ty) in flat.iter().enumerate() {
        if !flat[..i].iter().any(|other| duplicate(ty, other)) {
            unique.push(ty.clone());
        }
    }
    match unique.len() {
        0 => Arc::new(Type::Never),
        1 => unique.pop().unwrap(),
        _ => Arc::new(Type::Union(unique)),
    }
}

pub fn nullable(ty: Ty) -> Ty {
    union(vec![ty, null()])
}

pub fn without_null(ty: &Ty) -> Ty {
    union(members(ty).into_iter().filter(|m| !matches!(**m, Type::Null)).collect())
}

pub fn has_null(ty: &Ty) -> bool {
    members(ty).iter().any(|m| matches!(**m, Type::Null))
}

pub fn unique_names<'a>(items: impl IntoIterator<Item = (&'a str, Span)>, reporter: &mut Reporter, code: &str) {
    let mut seen = HashSet::new();
    for (name, span) in items {
        if !seen.insert(name) {
            reporter.report(code, format!("Duplicate name \"{name}\""), span);
        }
    }
}

/// Resolves `type` aliases lazily, reporting unknown names and cycles as `JY005`.
pub struct Resolver<'a> {
    definitions: HashMap<&'a str, &'a TypeExpr>,
    resolved: HashMap<String, Ty>,
    visiting: HashSet<String>,
}

impl<'a> Resolver<'a> {
    pub fn new(aliases: &'a [Entry<TypeExpr>], reporter: &mut Reporter) -> Self {
        unique_names(aliases.iter().map(|a| (a.name.as_str(), a.span)), reporter, "JY004");
        let mut resolver = Resolver {
            definitions: aliases.iter().map(|a| (a.name.as_str(), &a.value)).collect(),
            resolved: HashMap::new(),
            visiting: HashSet::new(),
        };
        for alias in aliases {
            resolver.alias(&alias.name, alias.span, reporter);
        }
        resolver
    }

    fn alias(&mut self, name: &str, span: Span, reporter: &mut Reporter) -> Ty {
        if let Some(ty) = self.resolved.get(name) {
            return ty.clone();
        }
        let definition = self.definitions.get(name).copied();
        let Some(definition) = definition.filter(|_| !self.visiting.contains(name)) else {
            let message = if definition.is_some() {
                format!("Type alias cycle through \"{name}\"")
            } else {
                format!("Unknown type \"{name}\"")
            };
            reporter.report("JY005", message, span);
            return invalid();
        };
        self.visiting.insert(name.to_owned());
        let ty = self.resolve(definition, reporter);
        self.visiting.remove(name);
        self.resolved.insert(name.to_owned(), ty.clone());
        ty
    }

    pub fn resolve(&mut self, expr: &TypeExpr, reporter: &mut Reporter) -> Ty {
        match &expr.kind {
            TypeExprKind::Alias(name) => self.alias(name, expr.span, reporter),
            TypeExprKind::Record(fields) => self.record(fields, reporter),
            TypeExprKind::Array(item) => Arc::new(Type::Array(self.resolve(item, reporter))),
            TypeExprKind::Optional(item) => nullable(self.resolve(item, reporter)),
            TypeExprKind::Union(members) => {
                let types = members.iter().map(|m| self.resolve(m, reporter)).collect();
                union(types)
            }
            TypeExprKind::Literal(value) => Arc::new(Type::Literal(Lit::Str(value.clone()))),
            TypeExprKind::String => string(),
            TypeExprKind::Number => number(),
            TypeExprKind::Boolean => boolean(),
        }
    }

    pub fn record(&mut self, fields: &[Field], reporter: &mut Reporter) -> Ty {
        unique_names(fields.iter().map(|f| (f.name.as_str(), f.span)), reporter, "JY004");
        let resolved = fields
            .iter()
            .map(|field| {
                let ty = self.resolve(&field.ty, reporter);
                if let Some(value) = &field.default {
                    let infinite = matches!(value, Scalar::Num(n) if !n.is_finite());
                    if !is_subtype(&literal_type(value), &ty, false) || infinite {
                        reporter.report(
                            "JY204",
                            format!("Default for \"{}\" does not conform to its field type", field.name),
                            field.span,
                        );
                    }
                }
                ResolvedField { name: field.name.clone(), ty, default: field.default.clone() }
            })
            .collect();
        Arc::new(Type::Record(resolved))
    }
}

pub fn field_type(ty: &Ty, name: &str) -> Option<Ty> {
    if matches!(**ty, Type::Invalid) {
        return Some(invalid());
    }
    let fields: Vec<Option<Ty>> = members(ty)
        .iter()
        .map(|m| match &**m {
            Type::Record(fields) => fields.iter().find(|f| f.name == name).map(|f| f.ty.clone()),
            _ => None,
        })
        .collect();
    if !fields.is_empty() && fields.iter().all(Option::is_some) {
        Some(union(fields.into_iter().map(Option::unwrap).collect()))
    } else {
        None
    }
}

/// Exact record subtyping, with optional construction defaults for DSL returns.
pub fn is_subtype(from: &Ty, to: &Ty, defaults: bool) -> bool {
    match (&**from, &**to) {
        (Type::Invalid, _) | (_, Type::Invalid) | (Type::Never, _) => true,
        (Type::Union(members), _) => members.iter().all(|m| is_subtype(m, to, defaults)),
        (_, Type::Union(members)) => members.iter().any(|m| is_subtype(from, m, defaults)),
        (Type::Literal(a), Type::Literal(b)) => duplicate(&Arc::new(Type::Literal(a.clone())), &Arc::new(Type::Literal(b.clone()))),
        (Type::Literal(a), other) => a.kind() == other.kind(),
        (Type::Array(a), Type::Array(b)) => is_subtype(a, b, defaults),
        (Type::Record(from_fields), Type::Record(to_fields)) => {
            from_fields.iter().all(|f| to_fields.iter().any(|e| e.name == f.name))
                && to_fields.iter().all(|field| match from_fields.iter().find(|f| f.name == field.name) {
                    Some(source) => is_subtype(&source.ty, &field.ty, defaults),
                    None => defaults && field.default.is_some(),
                })
        }
        (a, b) => a.kind() == b.kind(),
    }
}

pub fn strip_nulls(ty: &Ty) -> Ty {
    let clean = if has_null(ty) && matches!(**ty, Type::Union(_)) { without_null(ty) } else { ty.clone() };
    match &*clean {
        Type::Array(item) => Arc::new(Type::Array(strip_nulls(item))),
        Type::Record(fields) => Arc::new(Type::Record(
            fields
                .iter()
                .map(|f| ResolvedField { name: f.name.clone(), ty: strip_nulls(&f.ty), default: f.default.clone() })
                .collect(),
        )),
        Type::Union(members) => union(members.iter().map(strip_nulls).collect()),
        _ => clean,
    }
}

/// JSON Schema for an escalation answer. `None` where the reference throws.
pub fn emit_schema(ty: &Ty) -> Option<Value> {
    Some(match &**ty {
        Type::Record(fields) => {
            let mut properties = Map::new();
            for field in fields {
                properties.insert(field.name.clone(), emit_schema(&field.ty)?);
            }
            object([
                ("type", Value::from("object")),
                ("properties", Value::Object(properties)),
                ("required", fields.iter().map(|f| Value::from(f.name.clone())).collect()),
                ("additionalProperties", Value::from(false)),
            ])
        }
        Type::Array(item) => object([("type", Value::from("array")), ("items", emit_schema(item)?)]),
        Type::Literal(lit) => object([("type", Value::from(lit.kind())), ("enum", Value::Array(vec![lit.to_json()]))]),
        Type::Union(members) => {
            if has_null(ty) {
                object([(
                    "anyOf",
                    Value::Array(vec![emit_schema(&without_null(ty))?, object([("type", Value::from("null"))])]),
                )])
            } else if members.iter().all(|m| matches!(&**m, Type::Literal(Lit::Str(_)))) {
                let values = members
                    .iter()
                    .filter_map(|m| match &**m {
                        Type::Literal(lit) => Some(lit.to_json()),
                        _ => None,
                    })
                    .collect();
                object([("type", Value::from("string")), ("enum", Value::Array(values))])
            } else {
                object([("anyOf", members.iter().map(emit_schema).collect::<Option<Vec<_>>>()?.into())])
            }
        }
        Type::Invalid | Type::Never => return None,
        other => object([("type", Value::from(other.kind()))]),
    })
}

/// Strict structured-output APIs require an object at the schema root, so a non-record
/// escalation answer travels inside a one-field `{ value }` envelope. Records travel as-is.
pub fn escalation_wire(answer: &Ty) -> Ty {
    match &**answer {
        Type::Record(_) => answer.clone(),
        _ => Arc::new(Type::Record(vec![ResolvedField { name: "value".into(), ty: answer.clone(), default: None }])),
    }
}

/// Validates decoded escalation JSON against the wire shape and unwraps the envelope.
pub fn decode_escalation(answer: &Ty, decoded: &Value) -> Result<Value, Vec<Issue>> {
    let value = validate(&escalation_wire(answer), decoded, Mode::Strict, "$")?;
    match (&**answer, value) {
        (Type::Record(_), value) => Ok(value),
        (_, Value::Object(mut envelope)) => Ok(envelope.remove("value").unwrap_or(Value::Null)),
        (_, value) => Ok(value),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    pub path: String,
    pub message: String,
}

impl Issue {
    pub fn to_json(&self) -> Value {
        object([("path", Value::from(self.path.clone())), ("message", Value::from(self.message.clone()))])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Extra fields are dropped; missing optional fields become `null`.
    Input,
    /// Extra fields are rejected; declared defaults fill missing fields.
    Output,
    /// Extra and missing fields are both rejected.
    Strict,
}

fn fail(path: &str, message: impl Into<String>) -> Result<Value, Vec<Issue>> {
    Err(vec![Issue { path: path.to_owned(), message: message.into() }])
}

/// Validates and copies `value`, filling defaults according to `mode`.
pub fn validate(ty: &Ty, value: &Value, mode: Mode, path: &str) -> Result<Value, Vec<Issue>> {
    match &**ty {
        Type::Record(fields) => {
            let Value::Object(map) = value else { return fail(path, "Expected a record") };
            let mut issues = Vec::new();
            let mut entries = Map::new();
            if mode != Mode::Input {
                for name in map.keys() {
                    if !fields.iter().any(|f| &f.name == name) {
                        issues.push(Issue { path: format!("{path}.{name}"), message: "Unexpected field".into() });
                    }
                }
            }
            for field in fields {
                let field_path = format!("{path}.{}", field.name);
                let present = map.get(&field.name);
                let missing = match (mode, &field.default) {
                    (Mode::Strict, _) => None,
                    (_, Some(default)) => Some(default.to_json()),
                    (Mode::Input, None) if has_null(&field.ty) => Some(Value::Null),
                    _ => None,
                };
                let Some(candidate) = present.cloned().or(missing) else {
                    issues.push(Issue { path: field_path, message: "Missing required field".into() });
                    continue;
                };
                match validate(&field.ty, &candidate, mode, &field_path) {
                    Ok(v) => {
                        entries.insert(field.name.clone(), v);
                    }
                    Err(more) => issues.extend(more),
                }
            }
            if issues.is_empty() {
                Ok(Value::Object(entries))
            } else {
                Err(issues)
            }
        }
        Type::Array(item) => {
            let Value::Array(values) = value else { return fail(path, "Expected an array") };
            let mut items = Vec::new();
            let mut issues = Vec::new();
            for (i, v) in values.iter().enumerate() {
                match validate(item, v, mode, &format!("{path}[{i}]")) {
                    Ok(v) => items.push(v),
                    Err(more) => issues.extend(more),
                }
            }
            if issues.is_empty() {
                Ok(Value::Array(items))
            } else {
                Err(issues)
            }
        }
        Type::Union(members) => {
            for member in members {
                if let Ok(v) = validate(member, value, mode, path) {
                    return Ok(v);
                }
            }
            fail(path, "Does not match any member of the union")
        }
        Type::Literal(lit) => {
            if lit.matches(value) {
                Ok(crate::json::normalize_numbers(value))
            } else {
                fail(path, format!("Expected {}", crate::json::stringify(&lit.to_json())))
            }
        }
        Type::Number => match value.as_f64() {
            Some(n) if n.is_finite() => Ok(num(n)),
            _ => fail(path, "Expected a finite number"),
        },
        Type::Null => {
            if value.is_null() {
                Ok(Value::Null)
            } else {
                fail(path, "Expected null")
            }
        }
        Type::Boolean => {
            if value.is_boolean() {
                Ok(value.clone())
            } else {
                fail(path, "Expected boolean")
            }
        }
        Type::String => {
            if value.is_string() {
                Ok(value.clone())
            } else {
                fail(path, "Expected string")
            }
        }
        _ => fail(path, "Invalid type"),
    }
}
