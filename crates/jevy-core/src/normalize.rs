//! Provider-agnostic normalization. Every routing metric is derived from probabilities alone;
//! provider `confidence`, `score`, and winner fields are ignored, so a threshold means the same
//! thing on every model.

use crate::json::{get, num, object};
use serde_json::{Map, Value};

/// The wire form of a question, as sent to a judgment provider.
#[derive(Clone, Debug, PartialEq)]
pub enum QuestionSpec {
    Bool { instructions: String, criteria: Option<(String, String)> },
    /// Options in declaration order (which also breaks ties).
    Choice { instructions: String, criteria: Vec<(String, String)> },
    Score { instructions: String, criteria: Vec<String> },
}

impl QuestionSpec {
    pub fn type_name(&self) -> &'static str {
        match self {
            QuestionSpec::Bool { .. } => "bool",
            QuestionSpec::Choice { .. } => "choice",
            QuestionSpec::Score { .. } => "score",
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            QuestionSpec::Bool { instructions, criteria } => {
                let mut fields = vec![("type", Value::from("bool")), ("instructions", Value::from(instructions.clone()))];
                if let Some((yes, no)) = criteria {
                    fields.push(("criteria", object([("true", Value::from(yes.clone())), ("false", Value::from(no.clone()))])));
                }
                object(fields)
            }
            QuestionSpec::Choice { instructions, criteria } => {
                let mut map = Map::new();
                for (key, text) in criteria {
                    map.insert(key.clone(), Value::from(text.clone()));
                }
                object([
                    ("type", Value::from("choice")),
                    ("instructions", Value::from(instructions.clone())),
                    ("criteria", Value::Object(map)),
                ])
            }
            QuestionSpec::Score { instructions, criteria } => object([
                ("type", Value::from("score")),
                ("instructions", Value::from(instructions.clone())),
                ("criteria", criteria.iter().map(|c| Value::from(c.clone())).collect()),
            ]),
        }
    }

    /// Reads `{ type, instructions, criteria }` as hosts and fixtures write it.
    pub fn from_json(value: &Value) -> Result<Self, String> {
        let instructions = get(value, "instructions").and_then(Value::as_str).unwrap_or_default().to_owned();
        let criteria = get(value, "criteria");
        match get(value, "type").and_then(Value::as_str) {
            Some("bool") => {
                let text = |key| criteria.and_then(|c| get(c, key)).and_then(Value::as_str).map(str::to_owned);
                Ok(QuestionSpec::Bool { instructions, criteria: text("true").zip(text("false")) })
            }
            Some("choice") => {
                let map = criteria.and_then(Value::as_object).ok_or("choice criteria must be an object")?;
                let criteria = map.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned())).collect();
                Ok(QuestionSpec::Choice { instructions, criteria })
            }
            Some("score") => {
                let levels = criteria.and_then(Value::as_array).ok_or("score criteria must be an array")?;
                let criteria = levels.iter().map(|v| v.as_str().unwrap_or_default().to_owned()).collect();
                Ok(QuestionSpec::Score { instructions, criteria })
            }
            _ => Err("question type must be bool, choice, or score".into()),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Label {
    Bool(bool),
    Str(String),
    Num(f64),
}

impl Label {
    pub fn to_json(&self) -> Value {
        match self {
            Label::Bool(b) => Value::from(*b),
            Label::Str(s) => Value::from(s.clone()),
            Label::Num(n) => num(*n),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Observation {
    pub label: Label,
    /// Score questions only: the modal level.
    pub level: Option<f64>,
    /// Score questions only: the probability-weighted mean level.
    pub expected: Option<f64>,
    /// Probability of the label.
    pub p: f64,
    pub confidence: f64,
    pub margin: f64,
    /// Shannon entropy in bits.
    pub entropy: f64,
    /// Choice and score questions: the distribution as sent, in declaration order.
    pub probabilities: Option<Vec<(String, f64)>>,
}

impl Observation {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        if let Some(probabilities) = &self.probabilities {
            map.insert("p".into(), num(self.p));
            map.insert("margin".into(), num(self.margin));
            map.insert("entropy".into(), num(self.entropy));
            map.insert("probabilities".into(), object(probabilities.iter().map(|(k, p)| (k.clone(), num(*p)))));
            map.insert("label".into(), self.label.to_json());
            if let Some(level) = self.level {
                map.insert("level".into(), num(level));
            }
            if let Some(expected) = self.expected {
                map.insert("expected".into(), num(expected));
            }
            map.insert("confidence".into(), num(self.confidence));
        } else {
            map.insert("label".into(), self.label.to_json());
            map.insert("p".into(), num(self.p));
            map.insert("confidence".into(), num(self.confidence));
            map.insert("margin".into(), num(self.margin));
            map.insert("entropy".into(), num(self.entropy));
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum QuestionObservation {
    Answer(Observation),
    /// `missing_answer`, `refusal`, `wrong_type`, `invalid_answer`, `invalid_probabilities`, or `invalid_label`.
    Failure(String),
}

impl QuestionObservation {
    pub fn to_json(&self) -> Value {
        match self {
            QuestionObservation::Answer(answer) => object([("answer", answer.to_json())]),
            QuestionObservation::Failure(code) => object([("failure", Value::from(code.clone()))]),
        }
    }
}

fn failure(code: &str) -> QuestionObservation {
    QuestionObservation::Failure(code.into())
}

fn probability(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|p| p.is_finite() && (0.0..=1.0).contains(p))
}

fn entropy(probabilities: impl Iterator<Item = f64>) -> f64 {
    probabilities.fold(0.0, |sum, p| if p > 0.0 { sum - p * p.log2() } else { sum })
}

/// Normalizes one raw provider answer (`None` when the provider omitted it).
pub fn normalize(raw: Option<&Value>, question: &QuestionSpec) -> QuestionObservation {
    let Some(raw) = raw else { return failure("missing_answer") };
    let kind = get(raw, "type");
    if kind.and_then(Value::as_str) == Some("refusal") {
        return failure("refusal");
    }
    if kind.and_then(Value::as_str) != Some(question.type_name()) {
        return failure("wrong_type");
    }

    if let QuestionSpec::Bool { .. } = question {
        let Some(p) = probability(get(raw, "p")) else { return failure("invalid_answer") };
        let margin = (2.0 * p - 1.0).abs();
        return QuestionObservation::Answer(Observation {
            label: Label::Bool(p >= 0.5),
            level: None,
            expected: None,
            p,
            confidence: margin,
            margin,
            entropy: entropy([p, 1.0 - p].into_iter()),
            probabilities: None,
        });
    }

    let keys: Vec<String> = match question {
        QuestionSpec::Choice { criteria, .. } => criteria.iter().map(|(k, _)| k.clone()).collect(),
        QuestionSpec::Score { criteria, .. } => (0..criteria.len()).map(|i| i.to_string()).collect(),
        QuestionSpec::Bool { .. } => unreachable!(),
    };
    let Some(raw_probabilities) = get(raw, "probabilities").and_then(Value::as_object) else {
        return failure("invalid_probabilities");
    };
    if keys.len() < 2 || raw_probabilities.len() != keys.len() {
        return failure("invalid_probabilities");
    }
    let mut entries: Vec<(String, f64)> = Vec::with_capacity(keys.len());
    for key in &keys {
        let Some(p) = probability(raw_probabilities.get(key)) else { return failure("invalid_probabilities") };
        entries.push((key.clone(), p));
    }
    // Hosted APIs may round the individual probabilities (e.g. 0.999 summed).
    let sum = entries.iter().fold(0.0, |total, (_, p)| total + p);
    if (sum - 1.0).abs() > 0.005 {
        return failure("invalid_probabilities");
    }
    // Keep provider probabilities as sent. Resolve ties in DSL order, not response order.
    let mut ranked = entries.clone();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let (winner, p) = ranked[0].clone();
    let margin = p - ranked[1].1;
    let h = entropy(entries.iter().map(|(_, p)| *p));

    if let QuestionSpec::Choice { .. } = question {
        if let Some(label) = raw.as_object().and_then(|o| o.get("label")) {
            let agrees = label.as_str().is_some_and(|l| entries.iter().any(|(k, q)| k == l && *q == p));
            if !agrees {
                return failure("invalid_label");
            }
        }
        let uniform = 1.0 / keys.len() as f64;
        return QuestionObservation::Answer(Observation {
            label: Label::Str(winner),
            level: None,
            expected: None,
            p,
            confidence: ((p - uniform) / (1.0 - uniform)).max(0.0),
            margin,
            entropy: h,
            probabilities: Some(entries),
        });
    }

    let level: f64 = winner.parse().expect("score keys are indices");
    let expected = entries.iter().fold(0.0, |total, (k, v)| total + k.parse::<f64>().unwrap() * v);
    let mad = entries.iter().fold(0.0, |total, (k, v)| total + (k.parse::<f64>().unwrap() - level).abs() * v);
    let n = keys.len() as f64;
    let uniform_mad = (n * n / 4.0).floor() / n;
    QuestionObservation::Answer(Observation {
        label: Label::Num(level),
        level: Some(level),
        expected: Some(expected),
        p,
        confidence: (1.0 - mad / uniform_mad).max(0.0),
        margin,
        entropy: h,
        probabilities: Some(entries),
    })
}

pub fn passes_thresholds(answer: &Observation, confidence: Option<f64>, margin: Option<f64>) -> bool {
    confidence.map_or(true, |min| answer.confidence >= min) && margin.map_or(true, |min| answer.margin >= min)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn choice() -> QuestionSpec {
        QuestionSpec::from_json(&json!({ "type": "choice", "instructions": "Route",
            "criteria": { "payments": "Payments", "misc": "Other", "support": "Tech support" } }))
        .unwrap()
    }

    #[test]
    fn bool_confidence_is_distance_from_a_tie() {
        let q = QuestionSpec::Bool { instructions: "?".into(), criteria: None };
        for (p, label, confidence) in [(0.0, false, 1.0), (0.25, false, 0.5), (0.5, true, 0.0), (0.875, true, 0.75)] {
            let QuestionObservation::Answer(a) = normalize(Some(&json!({ "type": "bool", "p": p, "confidence": 0.99 })), &q) else {
                panic!("answer")
            };
            assert_eq!((a.label, a.confidence, a.margin), (Label::Bool(label), confidence, confidence));
        }
    }

    #[test]
    fn choice_ties_resolve_in_declaration_order() {
        let raw = json!({ "type": "choice", "probabilities": { "misc": 0.45, "support": 0.10, "payments": 0.45 } });
        let QuestionObservation::Answer(a) = normalize(Some(&raw), &choice()) else { panic!("answer") };
        assert_eq!((a.label, a.margin), (Label::Str("payments".into()), 0.0));
    }

    #[test]
    fn fails_closed() {
        assert_eq!(normalize(None, &choice()), failure("missing_answer"));
        assert_eq!(normalize(Some(&json!({ "type": "refusal" })), &choice()), failure("refusal"));
        let label = json!({ "type": "choice", "label": "misc", "probabilities": { "payments": 0.8, "misc": 0.2, "support": 0 } });
        assert_eq!(normalize(Some(&label), &choice()), failure("invalid_label"));
    }
}
