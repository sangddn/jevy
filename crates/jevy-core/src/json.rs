//! JavaScript-compatible JSON helpers.
//!
//! The TypeScript reference measures prompts with `JSON.stringify`, prints numbers with
//! `Number.prototype.toString`, and compares values with `===` or canonical JSON. These
//! helpers reproduce those behaviors so token estimates, messages, and outputs match.

use serde_json::{Map, Number, Value};
use std::cmp::Ordering;

/// A JSON number that prints like JavaScript: integral values carry no fraction.
pub fn num(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        Value::from(x as i64)
    } else {
        Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// `Number.prototype.toString()` for any f64.
pub fn number_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if x == 0.0 {
        return "0".into();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    // Rust's LowerExp prints the shortest digits that round-trip, like ECMAScript's algorithm.
    let formatted = format!("{:e}", x.abs());
    let (mantissa, exponent) = formatted.split_once('e').expect("exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().expect("exponent") + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let rest = if k > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{rest}e{}{}", &digits[..1], if e >= 0 { "+" } else { "-" }, e.abs())
    };
    format!("{sign}{body}")
}

/// `Number.prototype.toPrecision(p)` for finite values.
pub fn to_precision(x: f64, p: usize) -> String {
    if !x.is_finite() {
        return number_to_string(x);
    }
    if x == 0.0 {
        return if p > 1 { format!("0.{}", "0".repeat(p - 1)) } else { "0".into() };
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let formatted = format!("{:.*e}", p - 1, x.abs());
    let (mantissa, exponent) = formatted.split_once('e').expect("exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let e = exponent.parse::<i32>().expect("exponent");
    let body = if e < -6 || e >= p as i32 {
        let rest = if p > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{rest}e{}{}", &digits[..1], if e >= 0 { "+" } else { "-" }, e.abs())
    } else if e >= 0 {
        let point = (e + 1) as usize;
        if point >= p {
            digits
        } else {
            format!("{}.{}", &digits[..point], &digits[point..])
        }
    } else {
        format!("0.{}{digits}", "0".repeat((-e - 1) as usize))
    };
    format!("{sign}{body}")
}

/// `JSON.stringify(string)`.
pub fn quote(text: &str) -> String {
    serde_json::to_string(text).expect("strings serialize")
}

/// `JSON.stringify(value)` with insertion-ordered keys and JavaScript number formatting.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

fn write_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            out.push_str(&if x.is_finite() { number_to_string(x) } else { "null".into() });
        }
        Value::String(s) => out.push_str(&quote(s)),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&quote(key));
                out.push(':');
                write_value(item, out);
            }
            out.push('}');
        }
    }
}

/// Rewrites every number the way `JSON.parse(JSON.stringify(x))` would hold it.
pub fn normalize_numbers(value: &Value) -> Value {
    match value {
        Value::Number(n) => num(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(items) => Value::Array(items.iter().map(normalize_numbers).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize_numbers(v))).collect()),
        other => other.clone(),
    }
}

/// Deep equality used by `==`, `in`, and `any_in`: `===` for scalars, canonical JSON for containers.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(a, b)| same(a, b)),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

/// `get(value, key)`: an own property of a plain record, else `undefined` (`None`).
pub fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|map| map.get(key))
}

pub fn is_record(value: &Value) -> bool {
    value.is_object()
}

/// Strings compare by UTF-16 code units in JavaScript.
pub fn compare_strings(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `string.length` in UTF-16 code units.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `Math.ceil(utf8Bytes(text) / 3)`.
pub fn token_estimate(text: &str) -> f64 {
    (text.len() as f64 / 3.0).ceil()
}

/// Builds an insertion-ordered JSON object.
pub fn object<I, K>(entries: I) -> Value
where
    I: IntoIterator<Item = (K, Value)>,
    K: Into<String>,
{
    let mut map = Map::new();
    for (key, value) in entries {
        map.insert(key.into(), value);
    }
    Value::Object(map)
}

pub fn opt_string(value: Option<&str>) -> Value {
    value.map_or(Value::Null, |s| Value::String(s.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_like_javascript() {
        let cases = [
            (0.0, "0"), (1.0, "1"), (-2.5, "-2.5"), (0.1, "0.1"), (1e21, "1e+21"), (1e20, "100000000000000000000"),
            (1e-7, "1e-7"), (1.5e-7, "1.5e-7"), (0.000001, "0.000001"), (0.00009097200000000001, "0.00009097200000000001"),
            (123456.789, "123456.789"), (0.30000000000000004, "0.30000000000000004"), (2.1e-5, "0.000021"),
        ];
        for (x, text) in cases {
            assert_eq!(number_to_string(x), text, "{x}");
        }
    }

    #[test]
    fn precision_matches_javascript() {
        assert_eq!(to_precision(0.00009097200000000001, 8), "0.000090972000");
        assert_eq!(to_precision(1.5, 8), "1.5000000");
        assert_eq!(to_precision(123456789.0, 8), "1.2345679e+8");
        assert_eq!(to_precision(1.234e-9, 8), "1.2340000e-9");
        assert_eq!(to_precision(12345678.0, 8), "12345678");
    }

    #[test]
    fn stringify_keeps_order_and_formats_numbers() {
        let value: Value = serde_json::from_str(r#"{"b":1.0,"a":[0.5,"\u0001é"],"c":null}"#).unwrap();
        assert_eq!(stringify(&value), r#"{"b":1,"a":[0.5,"\u0001é"],"c":null}"#);
    }

    #[test]
    fn utf16_order_differs_from_utf8() {
        assert_eq!(compare_strings("\u{FF61}", "\u{1F680}"), Ordering::Greater);
        assert_eq!(utf16_len("🚀"), 2);
    }
}
