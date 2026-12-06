import type { JudgmentQuestion } from "./adapters/types.js";
import { finite, get, isRecord, own } from "./data.js";

export interface Observation {
  label: string | number | boolean;
  level?: number;
  expected?: number;
  p: number;
  confidence: number;
  margin: number;
  entropy: number;
  probabilities?: Record<string, number>;
}

export type NormalizedAnswer = (Observation | Pick<Observation, "label" | "level">) & {
  confident: boolean;
  defaulted: boolean;
};

export type QuestionObservation = { answer: Observation } | { failure: string };
export const isProbability = (value: unknown): value is number => finite(value) && value >= 0 && value <= 1;

/** Derive all routing metrics from probabilities, not provider scores or confidence fields. */
export function normalize(raw: unknown, question: JudgmentQuestion): QuestionObservation {
  if (raw === undefined) return { failure: "missing_answer" };
  const type = get(raw, "type");
  if (type === "refusal") return { failure: "refusal" };
  if (type !== question.type) return { failure: "wrong_type" };

  if (question.type === "bool") {
    const p = get(raw, "p");
    if (!isProbability(p)) return { failure: "invalid_answer" };
    const margin = Math.abs(2 * p - 1);
    return { answer: { label: p >= 0.5, p, confidence: margin, margin, entropy: entropy([p, 1 - p]) } };
  }

  const rawProbabilities = get(raw, "probabilities");
  const keys = question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, i) => String(i));
  if (!isRecord(rawProbabilities) || keys.length < 2 || Object.keys(rawProbabilities).length !== keys.length)
    return { failure: "invalid_probabilities" };
  const entries: [string, number][] = [];
  for (const key of keys) {
    const p = get(rawProbabilities, key);
    if (!isProbability(p)) return { failure: "invalid_probabilities" };
    entries.push([key, p]);
  }
  // Hosted APIs may round the individual probabilities (e.g. 0.999 summed).
  const sum = entries.reduce((total, [, p]) => total + p, 0);
  if (Math.abs(sum - 1) > 0.005) return { failure: "invalid_probabilities" };
  // Keep provider probabilities as sent. Resolve ties in DSL order, not response order.
  const ranked = [...entries].sort((a, b) => b[1] - a[1]);
  const [winner, p] = ranked[0];
  const shared = { p, margin: p - ranked[1][1], entropy: entropy(entries.map(([, value]) => value)),
    probabilities: Object.fromEntries(entries) };
  if (question.type === "choice") {
    const label = get(raw, "label");
    if (isRecord(raw) && own(raw, "label") && (typeof label !== "string"
      || !own(shared.probabilities, label) || shared.probabilities[label] !== p)) return { failure: "invalid_label" };
    const uniform = 1 / keys.length;
    return { answer: { ...shared, label: winner, confidence: Math.max(0, (p - uniform) / (1 - uniform)) } };
  }
  const level = Number(winner);
  const expected = entries.reduce((total, [key, value]) => total + Number(key) * value, 0);
  const mad = entries.reduce((total, [key, value]) => total + Math.abs(Number(key) - level) * value, 0);
  const uniformMad = Math.floor(keys.length ** 2 / 4) / keys.length;
  return { answer: { ...shared, label: level, level, expected, confidence: Math.max(0, 1 - mad / uniformMad) } };
}

function entropy(probabilities: number[]): number {
  return probabilities.reduce((sum, p) => p > 0 ? sum - p * Math.log2(p) : sum, 0);
}

export function passesThresholds(answer: Observation, confidence?: number, margin?: number): boolean {
  return (confidence === undefined || answer.confidence >= confidence)
    && (margin === undefined || answer.margin >= margin);
}
