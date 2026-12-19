//! Expression typing (`infer`), null narrowing, evaluation, and trace rendering.

use crate::ast::{Expr, ExprKind, Scalar};
use crate::diagnostics::Reporter;
use crate::json::{compare_strings, get, num, number_to_string, quote, same, utf16_len};
use crate::types::*;
use indexmap_lite::IndexMap;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::sync::Arc;

pub(crate) mod indexmap_lite {
    //! A small insertion-ordered map with JavaScript `Map` semantics: re-inserting a key keeps
    //! its original position and replaces the value.
    #[derive(Clone, Debug, PartialEq)]
    pub struct IndexMap<V> {
        entries: Vec<(String, V)>,
    }

    impl<V> Default for IndexMap<V> {
        fn default() -> Self {
            IndexMap { entries: Vec::new() }
        }
    }

    impl<V> IndexMap<V> {
        pub fn new() -> Self {
            Self::default()
        }
        pub fn insert(&mut self, key: impl Into<String>, value: V) {
            let key = key.into();
            match self.entries.iter_mut().find(|(k, _)| *k == key) {
                Some(entry) => entry.1 = value,
                None => self.entries.push((key, value)),
            }
        }
        pub fn get(&self, key: &str) -> Option<&V> {
            self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
        }
        pub fn contains_key(&self, key: &str) -> bool {
            self.get(key).is_some()
        }
        pub fn remove(&mut self, key: &str) -> Option<V> {
            let index = self.entries.iter().position(|(k, _)| k == key)?;
            Some(self.entries.remove(index).1)
        }
        pub fn len(&self) -> usize {
            self.entries.len()
        }
        pub fn is_empty(&self) -> bool {
            self.entries.is_empty()
        }
        pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
            self.entries.iter().map(|(k, v)| (k, v))
        }
        pub fn keys(&self) -> impl Iterator<Item = &String> {
            self.entries.iter().map(|(k, _)| k)
        }
        pub fn values(&self) -> impl Iterator<Item = &V> {
            self.entries.iter().map(|(_, v)| v)
        }
    }
}

pub fn visit_expr(expr: &Expr, visit: &mut dyn FnMut(&Expr) -> bool) {
    if !visit(expr) {
        return;
    }
    match &expr.kind {
        ExprKind::Field { base, .. } => visit_expr(base, visit),
        ExprKind::Array(items) => items.iter().for_each(|item| visit_expr(item, visit)),
        ExprKind::Record(fields) => fields.iter().for_each(|f| visit_expr(&f.value, visit)),
        ExprKind::Scan { source, predicate, .. } => {
            visit_expr(source, visit);
            visit_expr(predicate, visit);
        }
        ExprKind::Call { args, .. } => args.iter().for_each(|arg| visit_expr(arg, visit)),
        ExprKind::Not(operand) => visit_expr(operand, visit),
        ExprKind::Binary { left, right, .. } => {
            visit_expr(left, visit);
            visit_expr(right, visit);
        }
        ExprKind::Literal(_) | ExprKind::Name(_) => {}
    }
}

fn is_null(e: &Expr) -> bool {
    matches!(e.kind, ExprKind::Literal(Scalar::Null))
}

pub fn path_of(expr: &Expr) -> Option<String> {
    match &expr.kind {
        ExprKind::Name(name) => Some(name.clone()),
        ExprKind::Field { base, name } => path_of(base).map(|b| format!("{b}.{name}")),
        _ => None,
    }
}

pub type Known = HashSet<String>;

/// Facts on the true and false exits. Compute both together so short-circuit
/// alternatives are joined locally instead of enumerating every path.
pub fn outcomes(test: &Expr, known: &Known) -> (Known, Known) {
    if let ExprKind::Not(inner) = &test.kind {
        let (yes, no) = outcomes(inner, known);
        return (no, yes);
    }
    if let ExprKind::Binary { op, left, right } = &test.kind {
        if op == "and" || op == "or" {
            let (yes, no) = outcomes(left, known);
            if op == "and" {
                let (ry, rn) = outcomes(right, &yes);
                return (ry, &no & &rn);
            }
            let (ry, rn) = outcomes(right, &no);
            return (&yes & &ry, rn);
        }
        let path = if is_null(left) {
            path_of(right)
        } else if is_null(right) {
            path_of(left)
        } else {
            None
        };
        if let Some(path) = path {
            let mut present = known.clone();
            present.insert(path);
            if op == "!=" {
                return (present, known.clone());
            }
            if op == "==" {
                return (known.clone(), present);
            }
        }
    }
    (known.clone(), known.clone())
}

#[derive(Clone, Debug)]
pub struct QuestionType {
    pub label: Ty,
    pub fields: Ty,
    pub levels: Option<usize>,
}

#[derive(Clone)]
pub struct Scope<'a> {
    pub bindings: Option<&'a IndexMap<Ty>>,
    pub locals: Option<&'a IndexMap<Ty>>,
    pub row: Option<(&'a str, Ty)>,
    pub input: Ty,
    pub store: Option<Ty>,
    pub answer: Option<Ty>,
    pub questions: Option<&'a IndexMap<QuestionType>>,
}

fn scalar_invalid(ty: &Ty) -> bool {
    members(ty).iter().any(|m| matches!(**m, Type::Invalid))
}

fn overlaps(a: &Ty, b: &Ty) -> bool {
    matches!(**a, Type::Never)
        || matches!(**b, Type::Never)
        || members(a).iter().any(|x| members(b).iter().any(|y| is_subtype(x, y, false) || is_subtype(y, x, false)))
}

fn widen_scalar(ty: &Ty) -> Ty {
    union(
        members(ty)
            .into_iter()
            .map(|m| match &*m {
                Type::Literal(Lit::Str(_)) => string(),
                Type::Literal(Lit::Num(_)) => number(),
                Type::Literal(Lit::Bool(_)) => boolean(),
                _ => m,
            })
            .collect(),
    )
}

fn comparable(a: &Ty, b: &Ty) -> bool {
    overlaps(&widen_scalar(a), &widen_scalar(b))
}

fn array_item(ty: &Ty) -> Ty {
    union(
        members(ty)
            .into_iter()
            .map(|m| match &*m {
                Type::Array(item) => item.clone(),
                _ => invalid(),
            })
            .collect(),
    )
}

fn valid_domain_literal(path: &Expr, literal: &Expr, scope: &Scope) -> bool {
    let ExprKind::Literal(value) = &literal.kind else { return true };
    let Some(key) = path_of(path) else { return true };
    let question = scope.questions.and_then(|q| q.get(&key));
    if let Some(levels) = question.and_then(|q| q.levels) {
        return matches!(value, Scalar::Num(n) if *n >= 0.0 && *n <= levels as f64 - 1.0);
    }
    if let ExprKind::Field { base, name } = &path.kind {
        if name == "p" && *value != Scalar::Null {
            if let ExprKind::Name(base) = &base.kind {
                if scope.questions.is_some_and(|q| q.contains_key(base)) {
                    return matches!(value, Scalar::Num(n) if *n >= 0.0 && *n <= 1.0);
                }
            }
        }
    }
    match question {
        Some(q) if is_subtype(&q.label, &string(), false) => is_subtype(&literal_type(value), &q.label, false),
        _ => true,
    }
}

fn valid_domain_list(expr: &Expr, item: &Ty, scope: &Scope) -> bool {
    members(item).iter().all(|ty| match &**ty {
        Type::Literal(lit) => {
            let value = match lit {
                Lit::Str(s) => Scalar::Str(s.clone()),
                Lit::Num(n) => Scalar::Num(*n),
                Lit::Bool(b) => Scalar::Bool(*b),
            };
            valid_domain_literal(expr, &Expr { kind: ExprKind::Literal(value), span: expr.span }, scope)
        }
        _ => true,
    })
}

/// The media shape of a state expression whose static type is `ty`. Array/record literals and `??`
/// keep each branch's own shape instead of the joined union, so `[input.voice, input.scan]` and
/// `input.photo ?? input.invoice` preserve their selected media kind.
pub fn state_shape(expr: &Expr, ty: Ty, scope: &Scope, known: &Known) -> StateShape {
    if !contains_media(&ty) {
        return StateShape::Type(ty);
    }
    let shape = |item: &Expr| {
        let mut quiet = Reporter { diagnostics: Vec::new() };
        state_shape(item, infer(item, scope, &mut quiet, known), scope, known)
    };
    match &expr.kind {
        ExprKind::Array(items) => StateShape::Tuple(items.iter().map(shape).collect()),
        ExprKind::Record(fields) => StateShape::Fields(fields.iter().map(|f| (f.name.clone(), shape(&f.value))).collect()),
        ExprKind::Binary { op, left, right } if op == "??" => {
            StateShape::Coalesce(Box::new(shape(left)), Box::new(shape(right)))
        }
        ExprKind::Field { base, name } if !matches!(&base.kind, ExprKind::Name(_)) => {
            let base_shape = shape(base);
            if matches!(&base_shape, StateShape::Type(t) if !matches!(&**t, Type::Union(_))) {
                StateShape::Type(ty)
            } else {
                StateShape::Field(Box::new(base_shape), name.clone())
            }
        }
        _ => StateShape::Type(ty),
    }
}

pub fn infer(expr: &Expr, scope: &Scope, reporter: &mut Reporter, known: &Known) -> Ty {
    let here = |reporter: &mut Reporter, code: &str, message: &str| {
        reporter.report(code, message, expr.span);
        invalid()
    };
    let refined = |ty: Ty| {
        if known.contains(&path_of(expr).unwrap_or_default()) {
            without_null(&ty)
        } else {
            ty
        }
    };
    let need = |reporter: &mut Reporter, actual: &Ty, wanted: &Ty, at: &Expr| -> bool {
        if is_subtype(actual, wanted, false) {
            return true;
        }
        let optional = has_null(actual) && is_subtype(&without_null(actual), wanted, false);
        if optional {
            reporter.report("JY203", "Narrow the optional value or use ??", at.span);
        } else {
            reporter.report("JY202", format!("Expected {}", wanted.kind()), at.span);
        }
        false
    };

    match &expr.kind {
        ExprKind::Literal(value) => match value {
            Scalar::Num(n) if !n.is_finite() => here(reporter, "JY202", "Number is not finite"),
            _ => literal_type(value),
        },
        ExprKind::Name(name) => {
            let ty = if name == "answer" {
                scope.answer.clone()
            } else if let Some((_, ty)) = scope.row.as_ref().filter(|(n, _)| *n == name) {
                Some(ty.clone())
            } else if let Some(ty) = scope.locals.and_then(|l| l.get(name)) {
                Some(ty.clone())
            } else if let Some(ty) = scope.bindings.and_then(|b| b.get(name)) {
                Some(ty.clone())
            } else {
                scope.questions.and_then(|q| q.get(name)).map(|q| q.label.clone())
            };
            match ty {
                Some(ty) => refined(ty),
                None => here(reporter, "JY201", &format!("\"{name}\" is out of scope")),
            }
        }
        ExprKind::Field { base, name } => {
            let question = match &base.kind {
                ExprKind::Name(b) => scope.questions.and_then(|q| q.get(b)),
                _ => None,
            };
            let base_ty = match question {
                Some(q) => q.fields.clone(),
                None if matches!(&base.kind, ExprKind::Name(b) if b == "input") => scope.input.clone(),
                None if matches!(&base.kind, ExprKind::Name(b) if b == "store") && scope.store.is_some() => {
                    scope.store.clone().unwrap()
                }
                None => infer(base, scope, reporter, known),
            };
            if question.is_some_and(|q| name == "expected" && q.levels.is_none()) {
                return here(reporter, "JY202", ".expected is only available on a score question");
            }
            if members(&base_ty).iter().any(|m| matches!(**m, Type::Media(_))) {
                return here(reporter, "JY202", "Media values have no fields");
            }
            if has_null(&base_ty) {
                return here(reporter, "JY203", "Narrow the optional record before accessing its fields");
            }
            match field_type(&base_ty, name) {
                Some(ty) => refined(ty),
                None => {
                    let shown = path_of(expr).unwrap_or_else(|| name.clone());
                    here(reporter, "JY201", &format!("Unknown field \"{shown}\""))
                }
            }
        }
        ExprKind::Array(items) => {
            let types = items.iter().map(|item| infer(item, scope, reporter, known)).collect();
            Arc::new(Type::Array(union(types)))
        }
        ExprKind::Record(fields) => {
            unique_names(fields.iter().map(|f| (f.name.as_str(), f.span)), reporter, "JY004");
            let resolved = fields
                .iter()
                .map(|f| ResolvedField { name: f.name.clone(), ty: infer(&f.value, scope, reporter, known), default: None })
                .collect();
            Arc::new(Type::Record(resolved))
        }
        ExprKind::Not(operand) => {
            let ty = infer(operand, scope, reporter, known);
            need(reporter, &ty, &boolean(), operand);
            boolean()
        }
        ExprKind::Scan { first, source, variable, predicate } => {
            if scope.row.is_some() {
                return here(reporter, "JY202", "Collection predicates cannot nest");
            }
            let list = infer(source, scope, reporter, known);
            if has_null(&list) {
                return here(reporter, "JY203", "Narrow the optional array before scanning it");
            }
            if !members(&list).iter().all(|m| matches!(**m, Type::Array(_))) {
                return here(reporter, "JY202", "Collection predicates require an array");
            }
            let name = &variable.name;
            if scope.questions.is_some_and(|q| q.contains_key(name))
                || scope.bindings.is_some_and(|b| b.contains_key(name))
                || scope.locals.is_some_and(|l| l.contains_key(name))
                || (scope.store.is_some() && name == "store")
            {
                return here(reporter, "JY201", "Row variable shadows an existing name");
            }
            let item = array_item(&list);
            let local = Scope { row: Some((name, item.clone())), ..scope.clone() };
            let ty = infer(predicate, &local, reporter, known);
            need(reporter, &ty, &boolean(), predicate);
            if *first {
                nullable(item)
            } else {
                boolean()
            }
        }
        ExprKind::Call { name, args } => {
            if scope.row.is_some() && name == "any_in" {
                return here(reporter, "JY202", "Collection predicates cannot scan other arrays");
            }
            let types: Vec<Ty> = args.iter().map(|arg| infer(arg, scope, reporter, known)).collect();
            let arity = if name == "lower" || name == "len" { 1 } else { 2 };
            if types.len() != arity {
                return here(reporter, "JY202", &format!("{name} expects {arity} arguments"));
            }
            if name == "len" {
                let ty = &types[0];
                let valid = |t: &Ty| members(t).iter().all(|m| matches!(**m, Type::Array(_)) || is_subtype(m, &string(), false));
                if !valid(ty) {
                    let code = if has_null(ty) && valid(&without_null(ty)) { "JY203" } else { "JY202" };
                    return here(reporter, code, "len expects a non-null string or list");
                }
                return number();
            }
            if name == "any_in" {
                let valid = |t: &Ty| members(t).iter().all(|m| matches!(**m, Type::Array(_) | Type::Invalid));
                let checks: Vec<bool> = types
                    .iter()
                    .enumerate()
                    .map(|(i, ty)| {
                        if valid(ty) {
                            return true;
                        }
                        let code = if has_null(ty) && valid(&without_null(ty)) { "JY203" } else { "JY202" };
                        reporter.report(code, "any_in expects a non-null list", args[i].span);
                        false
                    })
                    .collect();
                if checks[0] && checks[1] && !types.iter().any(scalar_invalid) && types.iter().any(contains_media) {
                    return here(reporter, "JY202", "any_in cannot compare media values");
                }
                if checks[0]
                    && checks[1]
                    && !types.iter().any(scalar_invalid)
                    && !comparable(&array_item(&types[0]), &array_item(&types[1]))
                {
                    return here(reporter, "JY202", "any_in expects compatible lists");
                }
                return boolean();
            }
            for (i, ty) in types.iter().enumerate() {
                if contains_media(ty) {
                    reporter.report("JY202", format!("{name} does not accept media values"), args[i].span);
                } else {
                    need(reporter, ty, &string(), &args[i]);
                }
            }
            if name == "lower" {
                string()
            } else {
                boolean()
            }
        }
        ExprKind::Binary { op, left, right } => {
            let a = infer(left, scope, reporter, known);
            let facts = match op.as_str() {
                "and" => outcomes(left, known).0,
                "or" => outcomes(left, known).1,
                _ => known.clone(),
            };
            let b = infer(right, scope, reporter, &facts);
            if op == "??" {
                let mut parts = vec![without_null(&a)];
                if has_null(&a) {
                    parts.push(b);
                }
                return union(parts);
            }
            if op == "+" || op == "-" {
                need(reporter, &a, &number(), left);
                need(reporter, &b, &number(), right);
                return number();
            }
            if op == "and" || op == "or" {
                need(reporter, &a, &boolean(), left);
                need(reporter, &b, &boolean(), right);
                return boolean();
            }
            if scalar_invalid(&a) || scalar_invalid(&b) {
                return invalid();
            }
            if contains_media(&a) || contains_media(&b) {
                let eq = op == "==" || op == "!=";
                if !eq || !(is_null(left) || is_null(right)) {
                    let message = if eq {
                        "Media values can only be compared with null"
                    } else if op == "in" || op == "not in" {
                        "Media values cannot be tested for membership"
                    } else {
                        "Media values cannot be ordered"
                    };
                    return here(reporter, "JY202", message);
                }
            }
            if scope.row.is_some() {
                let deep = |ty: &Ty| members(ty).iter().any(|m| matches!(**m, Type::Array(_) | Type::Record(_)));
                if op == "in" || op == "not in" {
                    if !matches!(right.kind, ExprKind::Array(_)) || deep(&a) {
                        return here(reporter, "JY202", "Row membership requires a scalar and a literal list");
                    }
                } else if (deep(&a) || deep(&b)) && !matches!(*a, Type::Null) && !matches!(*b, Type::Null) {
                    return here(reporter, "JY202", "Row comparisons require scalar values");
                }
            }
            if op == "in" || op == "not in" {
                let null_safe = without_null(&b);
                if !members(&null_safe).iter().all(|t| matches!(**t, Type::Array(_))) || matches!(*null_safe, Type::Never) {
                    return here(reporter, "JY202", "Membership requires a compatible list");
                }
                if has_null(&b) {
                    return here(reporter, "JY203", "Narrow the optional list before testing membership");
                }
                if has_null(&a) && !has_null(&array_item(&b)) {
                    return here(reporter, "JY203", "Narrow the optional value before testing membership");
                }
                let item = array_item(&b);
                if !members(&item).iter().all(|m| comparable(&a, m)) || !valid_domain_list(left, &item, scope) {
                    return here(reporter, "JY202", "Membership requires a compatible list");
                }
                return boolean();
            }
            let eq = op == "==" || op == "!=";
            let literal = |e: &Expr| matches!(e.kind, ExprKind::Literal(_));
            if !eq && (has_null(&a) || has_null(&b)) {
                return here(reporter, "JY203", "Narrow optional values before ordering them");
            }
            if eq && (has_null(&a) || has_null(&b)) && !literal(left) && !literal(right) {
                return here(reporter, "JY203", "Narrow optional values before comparing them to another path");
            }
            if !valid_domain_literal(left, right, scope) || !valid_domain_literal(right, left, scope) {
                return here(reporter, "JY202", "Compared value is outside the question's domain");
            }
            if eq {
                // Comparisons to null are total, including for paths already narrowed.
                if !matches!(*a, Type::Null)
                    && !matches!(*b, Type::Null)
                    && !comparable(&without_null(&a), &without_null(&b))
                {
                    return here(reporter, "JY202", "Cannot compare values of incompatible types");
                }
            } else {
                let both = |ty: &Ty| is_subtype(&a, ty, false) && is_subtype(&b, ty, false);
                if !both(&number()) && !both(&string()) {
                    return here(reporter, "JY202", "Ordering requires two numbers or two strings");
                }
            }
            boolean()
        }
    }
}


// ---------------------------------------------------------------------------------------------
// Evaluation

#[derive(Clone, Debug, PartialEq)]
pub enum ExprError {
    Uncertain(String),
    ArithmeticOverflow,
}

#[derive(Clone, Copy)]
pub struct EvalScope<'a> {
    pub bindings: Option<&'a Map<String, Value>>,
    pub locals: Option<&'a Map<String, Value>>,
    pub row: Option<(&'a str, &'a Value)>,
    pub input: &'a Value,
    pub store: Option<&'a Value>,
    pub answer: Option<&'a Value>,
    /// Traced answers by question name, as JSON records (`label`, `p`, `confident`, ...).
    pub questions: Option<&'a Map<String, Value>>,
}

// Borrow the path up to the requested field. In a scan, copying the input or
// the entire current record for each scalar comparison would be quadratic.
fn path_value<'a>(expr: &Expr, scope: &EvalScope<'a>) -> Option<&'a Value> {
    match &expr.kind {
        ExprKind::Name(n) if n == "input" => Some(scope.input),
        ExprKind::Name(n) if n == "store" => scope.store,
        ExprKind::Name(n) if n == "answer" => scope.answer,
        ExprKind::Name(n) => scope
            .row
            .filter(|(name, _)| *name == n)
            .map(|(_, v)| v)
            .or_else(|| scope.locals.and_then(|l| l.get(n)))
            .or_else(|| scope.bindings.and_then(|b| b.get(n))),
        ExprKind::Field { base, name } => get(path_value(base, scope)?, name),
        _ => None,
    }
}

/// Evaluates a checked expression. `undefined` and `null` both evaluate to JSON `null`.
pub fn evaluate(expr: &Expr, scope: &EvalScope) -> Value {
    evaluate_checked(expr, scope, false).expect("ordinary evaluation has no unresolved reads")
}

/// Evaluates an expression, propagating arithmetic overflow (and unresolved reads in ordered routes).
pub fn evaluate_checked(expr: &Expr, scope: &EvalScope, ordered: bool) -> Result<Value, ExprError> {
    if let Some(v) = path_value(expr, scope) {
        return Ok(v.clone());
    }
    let value = |e: &Expr| evaluate_checked(e, scope, ordered);
    let question = |name: &str, field: &str| {
        let answer = scope.questions.and_then(|q| q.get(name));
        if ordered
            && !matches!(field, "confident" | "defaulted")
            && answer.is_some_and(|a| a["confident"] == false && a["defaulted"] == false)
        {
            return Err(ExprError::Uncertain(name.to_owned()));
        }
        Ok(answer.and_then(|a| get(a, field)).cloned().unwrap_or(Value::Null))
    };
    Ok(match &expr.kind {
        ExprKind::Literal(v) => v.to_json(),
        ExprKind::Name(name) => match name.as_str() {
            "input" => scope.input.clone(),
            "store" => scope.store.cloned().unwrap_or(Value::Null),
            "answer" => scope.answer.cloned().unwrap_or(Value::Null),
            _ => question(name, "label")?,
        },
        ExprKind::Field { base, name } => {
            if let ExprKind::Name(b) = &base.kind {
                if scope.questions.is_some_and(|q| q.contains_key(b)) {
                    return question(b, name);
                }
            }
            get(&value(base)?, name).cloned().unwrap_or(Value::Null)
        }
        ExprKind::Record(fields) => {
            let mut map = Map::new();
            for field in fields {
                map.insert(field.name.clone(), value(&field.value)?);
            }
            Value::Object(map)
        }
        ExprKind::Array(items) => Value::Array(items.iter().map(value).collect::<Result<_, _>>()?),
        ExprKind::Not(operand) => Value::Bool(value(operand)? == Value::Bool(false)),
        ExprKind::Scan { first, source, variable, predicate } => {
            let items = path_value(source, scope).and_then(Value::as_array).expect("checked array path");
            for item in items {
                let local = EvalScope { row: Some((&variable.name, item)), ..*scope };
                if evaluate_checked(predicate, &local, ordered)? == true {
                    return Ok(if *first { item.clone() } else { Value::Bool(true) });
                }
            }
            if *first {
                Value::Null
            } else {
                Value::Bool(false)
            }
        }
        ExprKind::Call { name, args } => {
            if name == "len" {
                if let Some(Value::Array(items)) = path_value(&args[0], scope) {
                    return Ok(Value::from(items.len()));
                }
            }
            let values: Vec<Value> = args.iter().map(value).collect::<Result<_, _>>()?;
            let text = |i: usize| values.get(i).and_then(Value::as_str).unwrap_or("");
            match name.as_str() {
                "lower" => Value::from(text(0).to_lowercase()),
                "len" => match &values[0] {
                    Value::Array(items) => Value::from(items.len()),
                    Value::String(s) => Value::from(utf16_len(s)),
                    _ => Value::Null,
                },
                "starts_with" => Value::Bool(text(0).starts_with(text(1))),
                "ends_with" => Value::Bool(text(0).ends_with(text(1))),
                "contains" => Value::Bool(text(0).contains(text(1))),
                "any_in" => {
                    let (Some(Value::Array(a)), Some(Value::Array(b))) = (values.first(), values.get(1)) else {
                        return Ok(Value::Bool(false));
                    };
                    Value::Bool(a.iter().any(|x| b.iter().any(|y| same(x, y))))
                }
                _ => Value::Null,
            }
        }
        ExprKind::Binary { op, left, right } => {
            if op == "==" || op == "!=" {
                let path = if is_null(left) {
                    Some(right)
                } else if is_null(right) {
                    Some(left)
                } else {
                    None
                };
                if let Some(v) = path.and_then(|e| path_value(e, scope)) {
                    return Ok(Value::Bool(v.is_null() == (op == "==")));
                }
            }
            let a = value(left)?;
            match op.as_str() {
                "??" => return if a.is_null() { value(right) } else { Ok(a) },
                "and" => return Ok(Value::Bool(a == Value::Bool(true) && value(right)? == Value::Bool(true))),
                "or" => return Ok(Value::Bool(a == Value::Bool(true) || value(right)? == Value::Bool(true))),
                _ => {}
            }
            let b = value(right)?;
            if op == "+" || op == "-" {
                let x = a.as_f64().unwrap_or(f64::NAN);
                let y = b.as_f64().unwrap_or(f64::NAN);
                let out = if op == "+" { x + y } else { x - y };
                if !out.is_finite() {
                    return Err(ExprError::ArithmeticOverflow);
                }
                return Ok(num(out));
            }
            let contains = || b.as_array().is_some_and(|items| items.iter().any(|item| same(&a, item)));
            let order = || match (&a, &b) {
                (Value::Number(x), Value::Number(y)) => {
                    x.as_f64().unwrap_or(f64::NAN).partial_cmp(&y.as_f64().unwrap_or(f64::NAN))
                }
                (Value::String(x), Value::String(y)) => Some(compare_strings(x, y)),
                _ => None,
            };
            Value::Bool(match op.as_str() {
                "==" => same(&a, &b),
                "!=" => !same(&a, &b),
                "in" => contains(),
                "not in" => !contains(),
                "<" => order() == Some(Ordering::Less),
                "<=" => matches!(order(), Some(Ordering::Less | Ordering::Equal)),
                ">" => order() == Some(Ordering::Greater),
                ">=" => matches!(order(), Some(Ordering::Greater | Ordering::Equal)),
                _ => false,
            })
        }
    })
}

// ---------------------------------------------------------------------------------------------
// Rendering

fn precedence(op: &str) -> u8 {
    match op {
        "or" => 1,
        "and" => 2,
        "+" | "-" => 5,
        "??" => 6,
        _ => 4,
    }
}

/// Source-like text for an expression, parenthesized only where precedence requires.
pub fn describe_expr(expr: &Expr) -> String {
    describe(expr, 0)
}

fn describe(expr: &Expr, parent: u8) -> String {
    match &expr.kind {
        ExprKind::Literal(value) => match value {
            Scalar::Str(s) => quote(s),
            Scalar::Num(n) => {
                if n.is_finite() {
                    number_to_string(*n)
                } else {
                    "null".into()
                }
            }
            Scalar::Bool(b) => b.to_string(),
            Scalar::Null => "null".into(),
        },
        ExprKind::Name(name) => name.clone(),
        ExprKind::Field { base, name } => format!("{}.{name}", describe(base, 7)),
        ExprKind::Array(items) => format!("[{}]", items.iter().map(|i| describe(i, 0)).collect::<Vec<_>>().join(", ")),
        ExprKind::Record(fields) => {
            format!("{{ {} }}", fields.iter().map(|f| format!("{}: {}", f.name, describe(&f.value, 0))).collect::<Vec<_>>().join(", "))
        }
        ExprKind::Scan { first, source, variable, predicate } => {
            format!("{}({}, {} => {})", if *first { "first" } else { "any" }, describe(source, 0), variable.name, describe(predicate, 0))
        }
        ExprKind::Call { name, args } => {
            format!("{name}({})", args.iter().map(|a| describe(a, 0)).collect::<Vec<_>>().join(", "))
        }
        ExprKind::Not(operand) => format!("not {}", describe(operand, 3)),
        ExprKind::Binary { op, left, right } => {
            let level = precedence(op);
            let text = format!("{} {op} {}", describe(left, level), describe(right, level + 1));
            if level < parent {
                format!("({text})")
            } else {
                text
            }
        }
    }
}
