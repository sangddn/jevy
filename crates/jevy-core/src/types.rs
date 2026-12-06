//! Structural types, alias resolution, subtyping, JSON Schema emission, and value validation.
//!
//! Types are shared through `Arc` so union de-duplication can use pointer identity exactly
//! where the reference relies on object identity.

use crate::ast::{Entry, Field, MediaKind, Scalar, TypeExpr, TypeExprKind};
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
    Media(MediaKind),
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
            Type::Media(kind) => kind.as_str(),
            Type::Literal(_) => "literal",
            Type::Array(_) => "array",
            Type::Union(_) => "union",
            Type::Record(_) => "record",
        }
    }
}

/// Where media sits in a projected state entry. Usually the entry's static type; array, record,
/// null-coalescing (`??`), and field expressions over them keep each branch's own shape, so
/// `[input.voice, input.scan]` and `input.photo ?? input.invoice` preserve their selected media kind.
#[derive(Clone, Debug, PartialEq)]
pub enum StateShape {
    Type(Ty),
    Tuple(Vec<StateShape>),
    Fields(Vec<(String, StateShape)>),
    Coalesce(Box<StateShape>, Box<StateShape>),
    Field(Box<StateShape>, String),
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

/// Whether a media type appears anywhere inside `ty` (arrays, records, unions).
pub fn contains_media(ty: &Ty) -> bool {
    match &**ty {
        Type::Media(_) => true,
        Type::Array(item) => contains_media(item),
        Type::Union(members) => members.iter().any(contains_media),
        Type::Record(fields) => fields.iter().any(|f| contains_media(&f.ty)),
        _ => false,
    }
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
            TypeExprKind::Media(kind) => Arc::new(Type::Media(*kind)),
        }
    }

    pub fn record(&mut self, fields: &[Field], reporter: &mut Reporter) -> Ty {
        unique_names(fields.iter().map(|f| (f.name.as_str(), f.span)), reporter, "JY004");
        let resolved = fields
            .iter()
            .map(|field| {
                let ty = self.resolve(&field.ty, reporter);
                if field.default.is_some() && contains_media(&ty) {
                    reporter.report("JY204", format!("Media field \"{}\" cannot have a default", field.name), field.span);
                } else if let Some(value) = &field.default {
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
            let kinds: Vec<&str> =
                members.iter().filter(|m| matches!(***m, Type::Media(_))).map(|m| m.kind()).collect();
            if kinds.len() > 1 && ambiguous_media(value) {
                return fail(
                    path,
                    format!(
                        "A MIME-less media url is ambiguous in {}: add a mimeType or use a data: URL",
                        kinds.join(" | ")
                    ),
                );
            }
            for member in members {
                if let Ok(v) = validate(member, value, mode, path) {
                    return Ok(v);
                }
            }
            // An optional media value (`image?`) explains why its descriptor was rejected.
            let present: Vec<&Ty> = members.iter().filter(|m| !matches!(***m, Type::Null)).collect();
            if !value.is_null() && present.len() == 1 && matches!(**present[0], Type::Media(_)) {
                return validate(present[0], value, mode, path);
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
        Type::Media(kind) => validate_media(*kind, value).or_else(|message| fail(path, message)),
        _ => fail(path, "Invalid type"),
    }
}

// ---------------------------------------------------------------------------------------------
// Media descriptors

/// An RFC 6838 restricted name: alphanumeric first, then alphanumerics or `!#$&^_.+-`.
fn restricted_name(text: &str) -> bool {
    let bytes = text.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..].iter().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(b))
}

/// An RFC 9110 `tchar`.
fn tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}

/// Length of the token at the start of `bytes`.
fn token_len(bytes: &[u8]) -> usize {
    bytes.iter().take_while(|b| tchar(**b)).count()
}

/// Length of the RFC 9110 quoted string at the start of `bytes`, if it is well formed.
fn quoted_len(bytes: &[u8]) -> Option<usize> {
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some(i + 1),
            b'\\' => match bytes.get(i + 1) {
                Some(b'\t' | 0x20..=0x7e) => i += 2,
                _ => return None,
            },
            b'\t' | b' ' | 0x21 | 0x23..=0x5b | 0x5d..=0x7e => i += 1,
            _ => return None,
        }
    }
    None
}

/// The lowercased `type/subtype` of a well-formed MIME type, or `None` when any part is malformed:
/// RFC 6838 restricted names, then `; name=value` parameters whose values are RFC 9110 tokens or
/// quoted strings, with optional spaces or tabs around each `;`.
pub fn mime_essence(mime: &str) -> Option<String> {
    let bytes = mime.as_bytes();
    let end = bytes.iter().position(|b| matches!(b, b';' | b' ' | b'\t')).unwrap_or(bytes.len());
    let essence = &mime[..end];
    let (ty, subtype) = essence.split_once('/')?;
    if !restricted_name(ty) || !restricted_name(subtype) {
        return None;
    }
    let ows = |i: &mut usize| {
        while matches!(bytes.get(*i), Some(b' ' | b'\t')) {
            *i += 1;
        }
    };
    let mut i = end;
    while i < bytes.len() {
        ows(&mut i);
        if bytes.get(i) != Some(&b';') {
            return None;
        }
        i += 1;
        ows(&mut i);
        let name = token_len(&bytes[i..]);
        if name == 0 || bytes.get(i + name) != Some(&b'=') {
            return None;
        }
        i += name + 1;
        let value = match token_len(&bytes[i..]) {
            0 => quoted_len(&bytes[i..])?,
            n => n,
        };
        i += value;
    }
    Some(essence.to_ascii_lowercase())
}

fn strip_prefix_ignore_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &text[prefix.len()..])
}

/// A parsed `data:<mime>;base64,<payload>` URL.
pub struct DataUrl<'a> {
    pub mime_type: &'a str,
    pub data: &'a str,
}

/// `None` when `url` is not a data URL, `Some(None)` when it is malformed.
pub fn parse_data_url(url: &str) -> Option<Option<DataUrl<'_>>> {
    let rest = strip_prefix_ignore_case(url, "data:")?;
    let Some((header, data)) = rest.split_once(',') else { return Some(None) };
    let cut = header.len().checked_sub(7);
    let mime = cut.filter(|&cut| header.is_char_boundary(cut) && header[cut..].eq_ignore_ascii_case(";base64"));
    Some(mime.map(|cut| DataUrl { mime_type: &header[..cut], data }))
}

fn base64_value(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Canonical, padded base64 of at least one byte: a length divisible by four, only the base64
/// alphabet, at most two trailing `=`, and zero bits in any unused tail of the last character.
pub fn is_base64(text: &str) -> bool {
    if text.is_empty() || text.len() % 4 != 0 {
        return false;
    }
    let pad = if text.ends_with("==") {
        2
    } else if text.ends_with('=') {
        1
    } else {
        0
    };
    let body = &text.as_bytes()[..text.len() - pad];
    let Some(values) = body.iter().map(|b| base64_value(*b)).collect::<Option<Vec<u8>>>() else { return false };
    let unused = match pad {
        2 => 0x0f,
        1 => 0x03,
        _ => 0,
    };
    values.last().is_some_and(|last| last & unused == 0)
}

/// Controls, spaces, and Unicode whitespace never appear in a fetchable URL.
fn url_forbidden(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{20}' | '\u{7f}'..='\u{9f}' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn valid_host_escapes(host: &str) -> bool {
    let bytes = host.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            i += 1;
            continue;
        }
        let mut run = Vec::new();
        while i < bytes.len() && bytes[i] == b'%' {
            if i + 2 >= bytes.len() || !bytes[i + 1].is_ascii_hexdigit() || !bytes[i + 2].is_ascii_hexdigit() {
                return false;
            }
            let Ok(byte) = u8::from_str_radix(&host[i + 1..i + 3], 16) else { return false };
            if byte <= 0x20 || byte == 0x7f || b"#%/:<>?@[\\]^|".contains(&byte) {
                return false;
            }
            run.push(byte);
            i += 3;
        }
        if std::str::from_utf8(&run).is_err() {
            return false;
        }
    }
    true
}

/// The scheme and host of a strict `http(s)://` URL, or `None` when the URL is malformed:
/// forbidden characters anywhere, an empty or invalid host, or a non-numeric/out-of-range port.
pub fn http_url(url: &str) -> Option<(&'static str, String)> {
    let (scheme, rest) = match strip_prefix_ignore_case(url, "https://") {
        Some(rest) => ("https", rest),
        None => ("http", strip_prefix_ignore_case(url, "http://")?),
    };
    if url.chars().any(url_forbidden) {
        return None;
    }
    let authority = &rest[..rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len())];
    let host_port = authority.rfind('@').map_or(authority, |at| &authority[at + 1..]);
    let (host, port) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let host = &host_port[..=close];
        let inner = &host[1..close];
        if inner.parse::<std::net::Ipv6Addr>().is_err() {
            return None;
        }
        (host, &host_port[close + 1..])
    } else {
        let (host, port) = host_port.find(':').map_or((host_port, ""), |c| host_port.split_at(c));
        let reg_name = |c: char| c.is_ascii_alphanumeric() || "-._~%".contains(c) || !c.is_ascii();
        if host.is_empty()
            || !host.chars().all(reg_name)
            || host.starts_with('.')
            || host.contains("..")
            || !host.chars().any(|c| c.is_ascii_alphanumeric() || !c.is_ascii())
            || !valid_host_escapes(host)
        {
            return None;
        }
        (host, port)
    };
    if !port.is_empty() {
        let digits = port.strip_prefix(':')?;
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) || digits.parse::<u16>().is_err() {
            return None;
        }
    }
    Some((scheme, host.to_ascii_lowercase()))
}

/// A `{ url }` descriptor whose kind only the union's member order could decide.
fn ambiguous_media(value: &Value) -> bool {
    let Value::Object(map) = value else { return false };
    !map.contains_key("mimeType")
        && !map.contains_key("data")
        && map.get("url").and_then(Value::as_str).is_some_and(|url| parse_data_url(url).is_none())
}

pub fn media_accepts(kind: MediaKind, essence: &str) -> bool {
    match kind {
        MediaKind::Pdf => essence == "application/pdf",
        _ => essence.starts_with(&format!("{}/", kind.as_str())),
    }
}

fn media_mime(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Image => "image/*",
        MediaKind::Audio => "audio/*",
        MediaKind::Video => "video/*",
        MediaKind::Pdf => "application/pdf",
    }
}

/// Validates one media descriptor (`{ url, mimeType? }` or `{ data, mimeType, filename? }`),
/// returning a copy without unknown fields.
pub fn validate_media(kind: MediaKind, value: &Value) -> Result<Value, String> {
    let shape = || format!("Expected {} media: {{ url }} or {{ data, mimeType }}", kind.as_str());
    let Value::Object(map) = value else { return Err(shape()) };
    let (url, data) = (map.get("url"), map.get("data"));
    let inferred = match (url, data) {
        (Some(_), Some(_)) => return Err("Media takes url or data, not both".into()),
        (None, None) => return Err(shape()),
        (Some(url), None) => {
            let bad = || "Media url must be http(s) or a base64 data URL".to_owned();
            let Value::String(url) = url else { return Err(bad()) };
            match parse_data_url(url) {
                None if http_url(url).is_some() => None,
                Some(Some(parsed)) if is_base64(parsed.data) => {
                    Some(mime_essence(parsed.mime_type).ok_or_else(|| "Invalid mimeType".to_owned())?)
                }
                _ => return Err(bad()),
            }
        }
        (None, Some(data)) => {
            if !data.as_str().is_some_and(is_base64) {
                return Err("Media data must be non-empty base64".into());
            }
            None
        }
    };
    let mime_type = match map.get("mimeType") {
        Some(Value::String(mime)) if mime_essence(mime).is_some() => Some(mime.clone()),
        Some(_) => return Err("Invalid mimeType".into()),
        None if data.is_some() => return Err("Media data needs a mimeType".into()),
        None => None,
    };
    let filename = map.get("filename").filter(|_| data.is_some());
    if filename.is_some_and(|f| !f.is_string()) {
        return Err("Media filename must be a string".into());
    }
    let essence = mime_type.as_deref().and_then(mime_essence).or_else(|| inferred.clone());
    if inferred.is_some() && essence != inferred {
        return Err("mimeType does not match the data URL".into());
    }
    if let Some(essence) = essence.filter(|e| !media_accepts(kind, e)) {
        return Err(format!("Expected {} media, got {essence}", media_mime(kind)));
    }
    let mut out = Map::new();
    match (url, data) {
        (Some(url), _) => {
            out.insert("url".into(), url.clone());
            if let Some(mime) = mime_type {
                out.insert("mimeType".into(), Value::from(mime));
            }
        }
        (_, Some(data)) => {
            out.insert("data".into(), data.clone());
            out.insert("mimeType".into(), Value::from(mime_type.unwrap_or_default()));
            if let Some(filename) = filename {
                out.insert("filename".into(), filename.clone());
            }
        }
        _ => unreachable!(),
    }
    Ok(Value::Object(out))
}
