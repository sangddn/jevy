import { expect, test } from "vitest";
import { normalizeAnswer, type JudgmentQuestion } from "../src/index.js";

const choice: JudgmentQuestion = { type: "choice", instructions: "Route",
  criteria: { payments: "Payments", misc: "Other", support: "Tech support" } };
const score: JudgmentQuestion = { type: "score", instructions: "Urgency", criteria: ["Low", "Medium", "High"] };
const bool: JudgmentQuestion = { type: "bool", instructions: "Does the recipient need to reply?" };

test.each([[0, false, 1], [0.25, false, 0.5], [0.5, true, 0], [0.875, true, 0.75], [1, true, 1]] as const)(
  "bool p=%s always measures P(true) and distance from a tie", (p, label, confidence) => {
    expect(normalizeAnswer({ type: "bool", p, confidence: 0.99 }, bool))
      .toMatchObject({ answer: { label, p, confidence, margin: confidence } });
  },
);

test("choice confidence subtracts the uniform baseline while margin compares the top two", () => {
  const response = normalizeAnswer({ type: "choice", confidence: 0.99,
    probabilities: { misc: 0.15, support: 0.10, payments: 0.75 } }, choice);
  expect(response).toMatchObject({ answer: { label: "payments", p: 0.75, margin: 0.6 } });
  if (!("answer" in response)) throw new Error("Expected valid distribution");
  expect(response.answer.confidence).toBeCloseTo(0.625);
});

test("choice ties resolve in declaration order regardless of provider order or winner field", () => {
  expect(normalizeAnswer({ type: "choice", label: "misc",
    probabilities: { misc: 0.45, support: 0.10, payments: 0.45 } }, choice))
    .toMatchObject({ answer: { label: "payments", margin: 0 } });
});

test("score uses its mode for the label and dispersion, and computes a separate expectation", () => {
  const result = normalizeAnswer({ type: "score", score: 1.99, confidence: 0.9,
    probabilities: { 0: 0.05, 1: 0.25, 2: 0.7 } }, score);
  expect(result).toMatchObject({ answer: { label: 2, level: 2, p: 0.7 } });
  if (!("answer" in result)) throw new Error("Expected valid distribution");
  expect(result.answer.expected).toBeCloseTo(1.65);
  expect(result.answer.confidence).toBeCloseTo(0.475);
  expect(result.answer.margin).toBeCloseTo(0.45);
  const spread = normalizeAnswer({ type: "score", probabilities: { 0: 0.5, 1: 0, 2: 0.5 } }, score);
  expect(spread).toMatchObject({ answer: { level: 0, expected: 1, confidence: 0, margin: 0 } });
});

test.each([
  ["refusal", { type: "refusal" }],
  ["missing_answer", undefined],
  ["wrong_type", { type: "score" }],
  ["invalid_probabilities", { type: "choice", confidence: 0.99, label: "payments" }],
  ["invalid_probabilities", { type: "choice", probabilities: { payments: 1, misc: 0 } }],
  ["invalid_probabilities", { type: "choice", probabilities: { payments: 0.8, misc: 0.8, support: 0.8 } }],
  ["invalid_probabilities", { type: "choice", probabilities: { payments: 1.1, misc: 0, support: 0 } }],
  ["invalid_label", { type: "choice", label: "misc", probabilities: { payments: 0.8, misc: 0.2, support: 0 } }],
])("fails closed as %s (%#)", (failure, raw) => {
  expect(normalizeAnswer(raw, choice)).toEqual({ failure });
});
