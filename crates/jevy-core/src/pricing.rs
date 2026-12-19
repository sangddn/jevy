//! Reference pricing for static cost and latency estimates. Not a billing cap.

use crate::json::{get, num, object};
use serde_json::Value;

pub const DEFAULT_OPENROUTER_MODEL: &str = "typesafe/jev-1.14";
pub const DEFAULT_OPENAI_MODEL: &str = "gpt-6-luna";
pub const DEFAULT_GEMINI_MODEL: &str = "gemini-decision-1";
pub const DEFAULT_CHAT_MODEL: &str = "openai/gpt-6-luna";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RateKind {
    Decisions,
    Chat,
    Probe,
}

impl RateKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RateKind::Decisions => "decisions",
            RateKind::Chat => "chat",
            RateKind::Probe => "probe",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PricingRate {
    /// `None` when a host-supplied rate names an unknown kind; such a rate never matches.
    pub kind: Option<RateKind>,
    pub input_per_m: f64,
    pub cached_input_per_m: Option<f64>,
    pub output_per_m: f64,
    pub per_call_usd: f64,
    /// Reference latency for static estimates, not a runtime bound.
    pub p95_ms: f64,
}

impl PricingRate {
    const fn new(kind: RateKind, input_per_m: f64, cached: Option<f64>, output_per_m: f64, p95_ms: f64) -> Self {
        PricingRate { kind: Some(kind), input_per_m, cached_input_per_m: cached, output_per_m, per_call_usd: 0.0, p95_ms }
    }

    pub const fn probe(per_call_usd: f64, p95_ms: f64) -> Self {
        PricingRate { kind: Some(RateKind::Probe), input_per_m: 0.0, cached_input_per_m: None, output_per_m: 0.0, per_call_usd, p95_ms }
    }

    /// Reads `{ kind, inputPerM, cachedInputPerM?, outputPerM, p95Ms }` or `{ kind: "probe", perCallUsd, p95Ms? }`.
    pub fn from_json(value: &Value) -> Self {
        let n = |key: &str| get(value, key).and_then(Value::as_f64).unwrap_or(f64::NAN);
        let kind = match get(value, "kind").and_then(Value::as_str) {
            Some("decisions") => Some(RateKind::Decisions),
            Some("chat") => Some(RateKind::Chat),
            Some("probe") => Some(RateKind::Probe),
            _ => None,
        };
        if kind == Some(RateKind::Probe) {
            let p95 = match get(value, "p95Ms") {
                None => 100.0,
                Some(v) => v.as_f64().unwrap_or(f64::NAN),
            };
            return PricingRate {
                kind,
                input_per_m: 0.0,
                cached_input_per_m: None,
                output_per_m: 0.0,
                per_call_usd: n("perCallUsd"),
                p95_ms: p95,
            };
        }
        let cached = get(value, "cachedInputPerM").map(|v| v.as_f64().unwrap_or(f64::NAN));
        PricingRate {
            kind,
            input_per_m: n("inputPerM"),
            cached_input_per_m: cached,
            output_per_m: n("outputPerM"),
            per_call_usd: 0.0,
            p95_ms: n("p95Ms"),
        }
    }

    pub fn to_json(&self) -> Value {
        if self.kind == Some(RateKind::Probe) {
            return object([
                ("kind", Value::from("probe")),
                ("perCallUsd", num(self.per_call_usd)),
                ("p95Ms", num(self.p95_ms)),
            ]);
        }
        let mut fields = vec![
            ("kind", Value::from(self.kind.map_or("unknown", RateKind::as_str))),
            ("inputPerM", num(self.input_per_m)),
        ];
        if let Some(cached) = self.cached_input_per_m {
            fields.push(("cachedInputPerM", num(cached)));
        }
        fields.push(("outputPerM", num(self.output_per_m)));
        fields.push(("p95Ms", num(self.p95_ms)));
        object(fields)
    }
}

/// Model ID → rate, in insertion order; later entries replace earlier ones in place.
pub type PricingTable = Vec<(String, PricingRate)>;

pub fn default_pricing() -> PricingTable {
    let luna = PricingRate::new(RateKind::Decisions, 0.10, Some(0.01), 0.0, 300.0);
    let gemini = PricingRate::new(RateKind::Decisions, 0.10, None, 0.0, 250.0);
    vec![
        (DEFAULT_OPENROUTER_MODEL.into(), PricingRate::new(RateKind::Decisions, 0.042, None, 0.0, 272.0)),
        ("openai/gpt-6-luna-decisions".into(), PricingRate { cached_input_per_m: None, ..luna.clone() }),
        ("google/gemini-decision-1".into(), gemini.clone()),
        (DEFAULT_OPENAI_MODEL.into(), luna),
        (DEFAULT_GEMINI_MODEL.into(), gemini),
        (DEFAULT_CHAT_MODEL.into(), PricingRate::new(RateKind::Chat, 0.10, None, 0.50, 3000.0)),
    ]
}

/// `{ ...base, ...overrides }`.
pub fn merge(base: &mut PricingTable, overrides: impl IntoIterator<Item = (String, PricingRate)>) {
    for (model, rate) in overrides {
        match base.iter_mut().find(|(m, _)| *m == model) {
            Some(entry) => entry.1 = rate,
            None => base.push((model, rate)),
        }
    }
}

pub fn lookup<'a>(table: &'a PricingTable, model: &str) -> Option<&'a PricingRate> {
    table.iter().find(|(m, _)| m == model).map(|(_, r)| r)
}

/// Strips a trailing `-YYYY-MM-DD`, `-YYYYMMDD`, or mixed date suffix (`/-\d{4}-?\d{2}-?\d{2}$/`).
fn undated(model: &str) -> String {
    let chars: Vec<char> = model.chars().collect();
    let digits = |s: &[char]| s.iter().all(|c| c.is_ascii_digit());
    for len in [11usize, 10, 9] {
        if chars.len() < len {
            continue;
        }
        let tail = &chars[chars.len() - len..];
        if tail[0] != '-' || !digits(&tail[1..5]) {
            continue;
        }
        let rest = &tail[5..];
        let matched = match rest.len() {
            6 => rest[0] == '-' && digits(&rest[1..3]) && rest[3] == '-' && digits(&rest[4..6]),
            5 => (rest[0] == '-' && digits(&rest[1..5])) || (digits(&rest[0..2]) && rest[2] == '-' && digits(&rest[3..5])),
            4 => digits(rest),
            _ => false,
        };
        if matched {
            return chars[..chars.len() - len].iter().collect();
        }
    }
    model.to_owned()
}

pub fn find_rate(pricing: &PricingTable, model: &str, kind: RateKind) -> Option<PricingRate> {
    if kind == RateKind::Probe {
        let rate = lookup(pricing, model)?;
        let valid = rate.per_call_usd.is_finite() && rate.per_call_usd >= 0.0 && rate.p95_ms.is_finite() && rate.p95_ms >= 0.0;
        return (rate.kind == Some(RateKind::Probe) && valid).then(|| rate.clone());
    }
    let key = undated(model);
    let rate = lookup(pricing, model).or_else(|| lookup(pricing, &key))?;
    let valid = [rate.input_per_m, rate.output_per_m, rate.p95_ms, rate.cached_input_per_m.unwrap_or(0.0)]
        .iter()
        .all(|n| n.is_finite() && *n >= 0.0);
    (rate.kind == Some(kind) && valid).then(|| rate.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dated_models_fall_back_to_undated_prices() {
        let table = default_pricing();
        for model in ["gpt-6-luna-2026-05-01", "gpt-6-luna-20260501", "gpt-6-luna-2026-0501", "gpt-6-luna-202605-01"] {
            assert_eq!(find_rate(&table, model, RateKind::Decisions).unwrap().p95_ms, 300.0, "{model}");
        }
        assert!(find_rate(&table, "gpt-6-luna-2026-5-01", RateKind::Decisions).is_none());
        assert!(find_rate(&table, "gpt-6-luna", RateKind::Chat).is_none());
    }
}
