//! Media values inside projected state: locating them by static type, summarizing them for
//! traces, and estimating their token cost. Mirrors the reference `src/media.ts`.

use crate::ast::{Expr, ExprKind, MediaKind};
use crate::expr::{evaluate, EvalScope};
use crate::json::{get, object, stringify, token_estimate};
use crate::types::{contains_media, field_type, http_url, mime_essence, parse_data_url, validate, validate_media, without_null, Mode, StateShape, Ty, Type};
use serde_json::{Map, Value};
use std::sync::Arc;

/// One key or index on the way from the state root to a media value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PathKey {
    Key(String),
    Index(usize),
}

impl PathKey {
    fn to_json(&self) -> Value {
        match self {
            PathKey::Key(key) => Value::from(key.clone()),
            PathKey::Index(i) => Value::from(*i),
        }
    }
}

/// Where a media value sits inside projected state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaRef {
    pub kind: MediaKind,
    pub path: Vec<PathKey>,
}

impl MediaRef {
    /// `{ kind, path }`, as the reference request carries it.
    pub fn to_json(&self) -> Value {
        object([
            ("kind", Value::from(self.kind.as_str())),
            ("path", self.path.iter().map(PathKey::to_json).collect()),
        ])
    }
}

/// Deterministic reference token estimate per media kind, used by `max_state_tokens`.
pub fn media_tokens(kind: MediaKind) -> f64 {
    match kind {
        MediaKind::Image => 256.0,
        MediaKind::Audio | MediaKind::Pdf => 512.0,
        MediaKind::Video => 1024.0,
    }
}

fn shape_field(shape: &StateShape, base_value: &Value, name: &str) -> StateShape {
    match shape {
        StateShape::Fields(fields) => {
            fields.iter().find(|(k, _)| k == name).map(|(_, s)| s.clone()).unwrap_or_else(|| StateShape::Type(Arc::new(Type::Never)))
        }
        StateShape::Type(ty) => {
            let narrowed = match &**ty {
                Type::Union(members) => members.iter().find(|m| validate(m, base_value, Mode::Input, "$").is_ok()).cloned(),
                _ => Some(ty.clone()),
            };
            StateShape::Type(
                narrowed.and_then(|t| field_type(&without_null(&t), name)).unwrap_or_else(|| Arc::new(Type::Never)),
            )
        }
        _ => StateShape::Type(Arc::new(Type::Never)),
    }
}

/// Evaluates a state expression while narrowing `??` (and field reads over it or record unions) to
/// the runtime-selected member's shape, so `input.photo ?? input.invoice` and `(input.a ?? input.b).item`
/// keep the selected media kind and record shape.
pub fn resolve_state(expr: &Expr, shape: &StateShape, scope: &EvalScope) -> (Value, StateShape) {
    match (shape, &expr.kind) {
        (StateShape::Tuple(items), ExprKind::Array(exprs)) => {
            let mut values = Vec::with_capacity(items.len());
            let mut shapes = Vec::with_capacity(items.len());
            for (item, s) in exprs.iter().zip(items) {
                let (v, rs) = resolve_state(item, s, scope);
                values.push(v);
                shapes.push(rs);
            }
            (Value::Array(values), StateShape::Tuple(shapes))
        }
        (StateShape::Fields(fields), ExprKind::Record(expr_fields)) => {
            let mut values = Map::new();
            let mut shapes = Vec::with_capacity(fields.len());
            for (ef, (name, s)) in expr_fields.iter().zip(fields) {
                let (v, rs) = resolve_state(&ef.value, s, scope);
                values.insert(name.clone(), v);
                shapes.push((name.clone(), rs));
            }
            (Value::Object(values), StateShape::Fields(shapes))
        }
        (StateShape::Coalesce(left_shape, right_shape), ExprKind::Binary { op, left, right }) if op == "??" => {
            let (lv, ls) = resolve_state(left, left_shape, scope);
            if lv.is_null() { resolve_state(right, right_shape, scope) } else { (lv, ls) }
        }
        (StateShape::Field(base_shape, _), ExprKind::Field { base, name }) => {
            let (bv, bs) = resolve_state(base, base_shape, scope);
            let value = get(&bv, name).cloned().unwrap_or(Value::Null);
            (value, shape_field(&bs, &bv, name))
        }
        _ => (evaluate(expr, scope), shape.clone()),
    }
}

/// Finds media values in `value`, guided by its resolved shape. A union takes the first member the
/// value validates against, as input validation does; a MIME-less `{ url }` never reaches a union of
/// several media kinds, because input validation rejects it as ambiguous.
pub fn find_media(shape: &StateShape, value: &Value, path: Vec<PathKey>, out: &mut Vec<MediaRef>) {
    match shape {
        StateShape::Type(ty) => find_typed_media(ty, value, path, out),
        StateShape::Tuple(items) => {
            if let Value::Array(values) = value {
                for (i, (item, child)) in items.iter().zip(values).enumerate() {
                    let mut next = path.clone();
                    next.push(PathKey::Index(i));
                    find_media(item, child, next, out);
                }
            }
        }
        StateShape::Fields(fields) => {
            if let Value::Object(map) = value {
                for (name, field) in fields {
                    if let Some(child) = map.get(name) {
                        let mut next = path.clone();
                        next.push(PathKey::Key(name.clone()));
                        find_media(field, child, next, out);
                    }
                }
            }
        }
        StateShape::Coalesce(_, _) | StateShape::Field(_, _) => {}
    }
}

fn find_typed_media(ty: &Ty, value: &Value, path: Vec<PathKey>, out: &mut Vec<MediaRef>) {
    if !contains_media(ty) {
        return;
    }
    match &**ty {
        Type::Media(kind) => {
            if validate_media(*kind, value).is_ok() {
                out.push(MediaRef { kind: *kind, path });
            }
        }
        Type::Array(item) => {
            if let Value::Array(items) = value {
                for (i, child) in items.iter().enumerate() {
                    let mut next = path.clone();
                    next.push(PathKey::Index(i));
                    find_typed_media(item, child, next, out);
                }
            }
        }
        Type::Record(fields) => {
            if let Value::Object(map) = value {
                for field in fields {
                    if let Some(child) = map.get(&field.name) {
                        let mut next = path.clone();
                        next.push(PathKey::Key(field.name.clone()));
                        find_typed_media(&field.ty, child, next, out);
                    }
                }
            }
        }
        Type::Union(members) => {
            if let Some(member) = members.iter().find(|m| validate(m, value, Mode::Input, "$").is_ok()) {
                find_typed_media(member, value, path, out);
            }
        }
        _ => {}
    }
}

fn at_mut<'a>(root: &'a mut Value, path: &[PathKey]) -> Option<&'a mut Value> {
    path.iter().try_fold(root, |value, key| match key {
        PathKey::Key(key) => value.as_object_mut()?.get_mut(key),
        PathKey::Index(i) => value.as_array_mut()?.get_mut(*i),
    })
}

/// Copies `root`, replacing each media value with `replace(ref, value, index)`.
pub fn replace_media(root: &Value, refs: &[MediaRef], replace: impl Fn(&MediaRef, &Value, usize) -> Value) -> Value {
    let mut copy = root.clone();
    for (index, media) in refs.iter().enumerate() {
        if let Some(slot) = at_mut(&mut copy, &media.path) {
            *slot = replace(media, slot, index);
        }
    }
    copy
}

fn base64_bytes(data: &str) -> u64 {
    let padding = if data.ends_with("==") {
        2
    } else if data.ends_with('=') {
        1
    } else {
        0
    };
    data.len() as u64 * 3 / 4 - padding
}

fn size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1_048_576 {
        format!("{} KB", (bytes + 512) / 1024)
    } else {
        let tenths = (bytes * 10 + 524_288) / 1_048_576;
        format!("{}.{} MB", tenths / 10, tenths % 10)
    }
}

/// A short, log-safe summary such as `<image image/png 42 KB>` or `<pdf https://example.com>`. A remote
/// URL shows only its scheme and host: paths, queries, fragments, and credentials can carry signed tokens.
pub fn describe_media(kind: MediaKind, value: &Value) -> String {
    let text = |key: &str| value.get(key).and_then(Value::as_str);
    let essence = |mime: &str| mime_essence(mime).unwrap_or_else(|| mime.to_owned());
    let mut parts = vec![kind.as_str().to_owned()];
    let (mime, tail) = match (text("data"), text("url")) {
        (Some(data), _) => (text("mimeType").map(essence), Some(size(base64_bytes(data)))),
        (None, Some(url)) => match parse_data_url(url).flatten() {
            Some(parsed) => {
                (Some(essence(text("mimeType").unwrap_or(parsed.mime_type))), Some(size(base64_bytes(parsed.data))))
            }
            None => (None, http_url(url).map(|(scheme, host)| format!("{scheme}://{host}"))),
        },
        _ => (None, None),
    };
    parts.extend(mime);
    parts.extend(tail);
    format!("<{}>", parts.join(" "))
}

/// State size for `max_state_tokens`: JSON with media nulled out, plus each kind's reference estimate.
pub fn state_tokens(state: &Value, refs: &[MediaRef]) -> f64 {
    let text = stringify(&replace_media(state, refs, |_, _, _| Value::Null));
    token_estimate(&text) + refs.iter().map(|r| media_tokens(r.kind)).sum::<f64>()
}

/// Projected state with every media value replaced by its summary.
pub fn summarize_media(state: &Map<String, Value>, refs: &[MediaRef]) -> Map<String, Value> {
    match replace_media(&Value::Object(state.clone()), refs, |media, value, _| {
        Value::from(describe_media(media.kind, value))
    }) {
        Value::Object(map) => map,
        _ => unreachable!("state is a record"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eval::{Session, SessionOptions, Step};
    use crate::{compile, CompilePolicy};
    use serde_json::json;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[test]
    fn summaries_round_sizes_without_floats() {
        assert_eq!(size(1023), "1023 B");
        assert_eq!(size(1024), "1 KB");
        assert_eq!(size(1_048_575), "1024 KB");
        assert_eq!(size(1_500_000), "1.4 MB");
        let doc = json!({ "url": format!("data:Application/PDF;base64,{PNG}") });
        assert_eq!(describe_media(MediaKind::Pdf, &doc), "<pdf application/pdf 70 B>");
        assert_eq!(describe_media(MediaKind::Image, &json!({ "url": "https://x.test/a" })), "<image https://x.test>");
        let signed = "HTTPS://user:secret@Bucket.S3.Amazonaws.com:443/claims/a.jpg?X-Amz-Signature=deadbeef#frag";
        assert_eq!(
            describe_media(MediaKind::Image, &json!({ "url": signed, "mimeType": "Image/JPEG; q=1" })),
            "<image https://bucket.s3.amazonaws.com>"
        );
        assert_eq!(describe_media(MediaKind::Pdf, &json!({ "url": "http://[::1]:8080/a.pdf?token=t" })), "<pdf http://[::1]>");
    }

    #[test]
    fn requests_carry_media_refs_and_reference_tokens() {
        let source = r#"flow M 0.3.0 { max_state_tokens: 300 }
input { shot: image? note: string }
output { value: string }
start -> look
judge look {
  state: [input.shot, input.note]
  ok: bool { ask: "Ok?" }
  on error -> return { value: "skipped" }
  route { else -> return { value: "seen" } }
}"#;
        let flow = compile(source, &CompilePolicy::default()).expect("compiles");
        let big = "A".repeat(90_000);
        let input = json!({ "shot": { "data": big, "mimeType": "image/png" }, "note": "n" });
        let Step::NeedJudgment(request) = Session::new(flow.clone(), &input, SessionOptions::default()).step() else {
            panic!("expected a judgment")
        };
        assert_eq!(request.to_json()["media"], json!([{ "kind": "image", "path": ["shot"] }]));
        let none = json!({ "shot": null, "note": "n" });
        let Step::NeedJudgment(request) = Session::new(flow, &none, SessionOptions::default()).step() else {
            panic!("expected a judgment")
        };
        assert!(request.to_json().get("media").is_none());
    }

    #[test]
    fn descriptors_validate_strictly() {
        use crate::types::{is_base64, validate_media};
        for good in ["AA==", "AAA=", "AAAA", PNG] {
            assert!(is_base64(good), "{good}");
        }
        for bad in ["", "A", "AAA", "A===", "AB==", "AAB=", "AA=A", "AAAA AAAA", "AAAA\n", "====", "AAÅA"] {
            assert!(!is_base64(bad), "{bad:?}");
        }
        let check = |value: Value| validate_media(MediaKind::Image, &value).map(|_| ());
        let url_error = Err("Media url must be http(s) or a base64 data URL".to_owned());
        for url in ["https:// ", "https://", "https:///a.jpg", "https://exa mple.com/a", "https://example.com/a b.jpg",
            "https://example.com\t/a", "https://user@/a", "https://example.com:http/a", "https://[nothex]/a",
            "https://[:]/a", "https://[1::2::3]/a", "https://example.test:99999/a", "https://a%zz.test/a",
            "https://a%ff.test/a", "https://a%c3.test/a", "https://a%20b.test/a",
            "https://a..b/a", "data:image/png;base64,A"] {
            assert_eq!(check(json!({ "url": url })), url_error, "{url:?}");
        }
        for url in ["https://user:pw@[::1]:8443/a?x=1#y", "https://example.test:065535/a", "https://a%c3%a9.test/a", "HTTP://Example.com", "https://bücher.example/a"] {
            assert_eq!(check(json!({ "url": url })), Ok(()), "{url:?}");
        }
        let mime_error = Err("Invalid mimeType".to_owned());
        for mime in ["image/png; charset", "image/png;=x", "image/png;;", "image/png; a=\"open", "image/png; a=b c",
            "image/png\n", " image/png", "image/png "] {
            assert_eq!(check(json!({ "data": PNG, "mimeType": mime })), mime_error, "{mime:?}");
        }
        assert_eq!(check(json!({ "url": format!("data:image/png;junk;base64,{PNG}") })), mime_error);
        for mime in ["image/png;name=\"a b.png\"", "image/png ; q=1;\tx=\"\\\"\"", "Image/PNG"] {
            assert_eq!(check(json!({ "data": PNG, "mimeType": mime })), Ok(()), "{mime:?}");
        }
    }

    #[test]
    fn mixed_media_unions_reject_mime_less_urls_and_literals_keep_element_kinds() {
        let source = r#"flow M 0.3.0 {}
input { voice: audio scan: pdf either: image | pdf }
output { value: string }
start -> look
judge look {
  state: { extra: [input.voice, input.scan], either: input.either }
  ok: bool { ask: "Ok?" }
  on error -> return { value: "skipped" }
  route { else -> return { value: "seen" } }
}"#;
        let flow = compile(source, &CompilePolicy::default()).expect("compiles");
        let input = json!({ "voice": { "url": "https://x.test/v" }, "scan": { "url": "https://x.test/s" },
            "either": { "url": "https://x.test/e", "mimeType": "application/pdf" } });
        let Step::NeedJudgment(request) = Session::new(flow.clone(), &input, SessionOptions::default()).step() else {
            panic!("expected a judgment")
        };
        assert_eq!(
            request.to_json()["media"],
            json!([
                { "kind": "audio", "path": ["extra", 0] },
                { "kind": "pdf", "path": ["extra", 1] },
                { "kind": "pdf", "path": ["either"] },
            ])
        );
        let ambiguous = json!({ "voice": { "url": "https://x.test/v" }, "scan": { "url": "https://x.test/s" },
            "either": { "url": "https://x.test/e" } });
        let issues = validate(&flow.input, &ambiguous, Mode::Input, "$").expect_err("ambiguous");
        assert_eq!(issues[0].message, "A MIME-less media url is ambiguous in image | pdf: add a mimeType or use a data: URL");
    }

    #[test]
    fn coalesce_preserves_selected_media_kind_and_record_shape() {
        let source = r#"flow M 0.3.0 {}
input {
  photo: image?
  invoice: pdf
  plain: { data: string, mimeType: string }?
  fallback: image
  a: { item: image }?
  b: { item: pdf }
}
output { value: string }
start -> look
judge look {
  state: { doc: input.photo ?? input.invoice, x: input.plain ?? input.fallback, nested: (input.a ?? input.b).item }
  ok: bool { ask: "Ok?" }
  on error -> return { value: "skipped" }
  route { else -> return { value: "seen" } }
}"#;
        let flow = compile(source, &CompilePolicy::default()).expect("compiles");
        let input = json!({
            "photo": null,
            "invoice": { "url": "https://x.test/inv" },
            "plain": null,
            "fallback": { "data": PNG, "mimeType": "image/png" },
            "a": null,
            "b": { "item": { "url": "https://x.test/b" } }
        });
        let mut session = Session::new(flow.clone(), &input, SessionOptions { include_state: true, ..Default::default() });
        let Step::NeedJudgment(request) = session.step() else { panic!("expected a judgment") };
        assert_eq!(
            request.to_json()["media"],
            json!([
                { "kind": "pdf", "path": ["doc"] },
                { "kind": "image", "path": ["x"] },
                { "kind": "pdf", "path": ["nested"] },
            ])
        );
        let Step::Done { trace, .. } = session.supply_json(&json!({ "answers": { "ok": { "type": "bool", "p": 0.9 } } })) else {
            panic!("expected completion")
        };
        let trace_text = serde_json::to_string(&trace.steps).unwrap();
        assert!(!trace_text.contains(PNG), "raw image bytes leaked into trace");
        assert!(trace_text.contains("<image image/png 70 B>"));
        assert!(trace_text.contains("<pdf https://x.test>"));
    }

    #[test]
    fn discriminated_record_unions_keep_selected_member_after_field_and_coalesce() {
        let source = r#"flow M 0.3.0 {}
input {
  u: ({ kind: "plain", item: { data: string, mimeType: string } } | { kind: "photo", item: image } | { kind: "pdf", item: pdf })?
  fallback: { kind: "pdf", item: pdf }
  d: { kind: "plain", item: { data: string, mimeType: string } } | { kind: "photo", item: image }
}
output { value: string }
start -> look
judge look {
  state: { from_coalesce: (input.u ?? input.fallback).item, direct: input.d.item }
  ok: bool { ask: "Ok?" }
  on error -> return { value: "skipped" }
  route { else -> return { value: "seen" } }
}"#;
        let flow = compile(source, &CompilePolicy::default()).expect("compiles");
        let input = json!({
            "u": { "kind": "photo", "item": { "data": PNG, "mimeType": "image/png" } },
            "fallback": { "kind": "pdf", "item": { "url": "https://x.test/f.pdf" } },
            "d": { "kind": "plain", "item": { "data": "hello", "mimeType": "text/plain" } }
        });
        let mut session = Session::new(flow.clone(), &input, SessionOptions { include_state: true, ..Default::default() });
        let Step::NeedJudgment(request) = session.step() else { panic!("expected a judgment") };
        assert_eq!(request.to_json()["media"], json!([{ "kind": "image", "path": ["from_coalesce"] }]));
        let Step::Done { trace, .. } = session.supply_json(&json!({ "answers": { "ok": { "type": "bool", "p": 0.9 } } })) else {
            panic!("expected completion")
        };
        let trace_text = serde_json::to_string(&trace.steps).unwrap();
        assert!(!trace_text.contains(PNG), "raw image bytes leaked into trace");
        assert!(trace_text.contains("<image image/png 70 B>"));

        let pdf_input = json!({
            "u": { "kind": "pdf", "item": { "url": "https://x.test/u.pdf" } },
            "fallback": { "kind": "pdf", "item": { "url": "https://x.test/f.pdf" } },
            "d": { "kind": "photo", "item": { "data": PNG, "mimeType": "image/png" } }
        });
        let Step::NeedJudgment(request) = Session::new(flow, &pdf_input, SessionOptions::default()).step() else {
            panic!("expected a judgment")
        };
        assert_eq!(
            request.to_json()["media"],
            json!([
                { "kind": "pdf", "path": ["from_coalesce"] },
                { "kind": "image", "path": ["direct"] },
            ])
        );
    }
}
