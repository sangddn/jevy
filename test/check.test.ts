import { expect, test } from "vitest";
import { checkFlow, isCompatibleOverride, isSubtype, type Type } from "../src/index.js";
import { checked, examples, header, simple } from "./support.js";

const tiny = `${header}
input { x: string }
output { value: string }
start -> a
leaf a { return { value: "ok" } }
`;
const numbered = (source: string, marker: string) => source.split("\n").findIndex(line => line.includes(marker)) + 1;

test.each([
  ["JY003", tiny.replace("0.1.0", "0.1"), "flow"],
  ["JY004", tiny.replace("x: string", "x: string x: number"), "input"],
  ["JY005", tiny.replace("x: string", "x: Undefined"), "input"],
  ["JY005", tiny.replace("input", "type A = B\ntype B = A\ninput"), "type B"],
  ["JY006", tiny.replace("leaf a", "leaf answer"), "leaf answer"],
  ["JY006", simple.replace("result: choice", "input: choice"), "input: choice"],
  ["JY008", simple.replace(' right: "Right"', ""), "result: choice"],
  ["JY008", simple.replace('ask: "Pick a lane." options { left: "Left" right: "Right" }', 'ask: "Pick a lane." options { left: "Left" right: "Right" } min_confidence: 2'), "result: choice"],
  ["JY008", tiny.replace("1.14\" }", '1.14" max_state_tokens: 0 }'), "flow"],
  ["JY009", simple.replace("state: [input.x]", "state: [input.x input.x]"), "state:"],
  ["JY101", tiny.replace(/leaf a .*/, "guard a { else -> b }\nguard b { else -> a }"), "guard b"],
  ["JY102", tiny + 'leaf unused { return { value: "dead" } }', "leaf unused"],
  ["JY103", simple.replace('    right -> return { value: "right" }\n', ""), "match result"],
  ["JY103", simple.replace("right ->", "outside ->"), "outside ->"],
  ["JY103", simple.replace("right ->", "left ->"), 'left -> return { value: "right" }'],
  ["JY103", simple.replace("match result", "match choose"), "match choose"],
  ["JY104", tiny.replace("start -> a", "start -> missing"), "start ->"],
  ["JY105", simple.replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.7 }'), "result: choice"],
  ["JY106", simple.replace('  on error -> return { value: "error" }\n', ""), "result: choice"],
  ["JY201", tiny.replace('"ok"', "input.missing"), "leaf a"],
  ["JY202", tiny.replace(/leaf a .*/, 'guard a { when input.x -> return { value: "x" } else -> return { value: "y" } }'), "guard a"],
  ["JY202", tiny.replace(/leaf a .*/, 'guard a { when input.x in ["x", 1] -> return { value: "x" } else -> return { value: "y" } }'), "guard a"],
  ["JY202", simple.replace(/match result \{[\s\S]*?\n  \}/, 'route { when result == "typo" -> return { value: "yes" } else -> return { value: "no" } }'), 'route {'],
  ["JY202", simple.replace(/match result \{[\s\S]*?\n  \}/, 'route { when result.expected >= 1 -> return { value: "yes" } else -> return { value: "no" } }'), 'route {'],
  ["JY203", tiny.replace("x: string", "x: string?").replace('"ok"', "lower(input.x)"), "leaf a"],
  ["JY204", tiny.replace('value: "ok"', 'value: 1'), "leaf a"],
  ["JY204", tiny.replace('value: "ok"', 'other: "ok"'), "leaf a"],
  ["JY205", simple.replace('right: "Right" } }', 'right: "Right" } default: miss }'), "result: choice"],
] as const)("%s points to the offending line (%#)", (code, source, marker) => {
  const { ok, diagnostics, analysis } = checkFlow(source);
  expect(ok).toBe(false);
  expect(analysis).toBeNull();
  expect(diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({
    code, severity: "error", span: expect.objectContaining({ line: numbered(source, marker) }),
  })]));
});

test("retention policy cannot be overridden by the flow", () => {
  const source = tiny.replace("1.14\" }", '1.14"\n  data_collection: allow\n}');
  expect(checkFlow(source, { requireZeroRetention: true }).diagnostics).toMatchObject([
    { code: "JY302", span: { line: 2 } },
  ]);
});

test.each([
  ["JY107", tiny.replace(/leaf a .*/, 'guard a { when true -> return { value: "first" } else -> return { value: "dead" } }')],
  ["JY501", simple.replace("Pick a lane.", "Pick ${input.x}.")],
])("%s is non-blocking", (code, source) => {
  const result = checkFlow(source);
  expect(result.ok).toBe(true);
  expect(result.diagnostics).toMatchObject([{ code, severity: "warning" }]);
});

test.each(examples)("$name has no diagnostics and uses at most one judgment", ({ source }) => {
  expect(checkFlow(source)).toMatchObject({ ok: true, diagnostics: [],
    analysis: { maxJudgeCalls: 1, maxEscalateCalls: 0, maxTotalCalls: 1, estimateModels: ["typesafe/jev-1.14"] } });
});

test("estimates unbound model costs without binding them", () => {
  const source = simple.replace(header, "flow Test 0.1.0 {}");
  const baseline = checkFlow(source).analysis!;
  const alternate = checkFlow(source, { model: "gpt-6-luna" }).analysis!;
  expect(alternate.estimateModels).toEqual(["gpt-6-luna"]);
  expect(alternate.worstCaseCostUsd).toBeCloseTo(baseline.worstCaseCostUsd * 0.1 / 0.042, 12);
  expect(alternate.worstCaseLatencyMs).toBe(300);
});

test("a custom explicit model doesn't require a price unless there is a cost cap", () => {
  const source = simple.replace("typesafe/jev-1.14", "local/custom");
  expect(checkFlow(source)).toMatchObject({ ok: true, diagnostics: [{ code: "JY404", severity: "warning" }] });
  expect(checkFlow(source, { maxCostUsd: 1 })).toMatchObject({ ok: false, diagnostics: [{ code: "JY403" }] });
  expect(checkFlow(source, { maxCostUsd: 1, pricing: {
    "local/custom": { kind: "decisions", inputPerM: 0, outputPerM: 0, p95Ms: 25 },
  } }).analysis).toMatchObject({ worstCaseCostUsd: 0, worstCaseLatencyMs: 25 });
});

test("warns on non-portable score rubrics and rejects 65-character question keys", () => {
  const levels = Array.from({ length: 11 }, (_, i) => `"Level ${i}"`).join(", ");
  const source = simple.replace(/result: choice \{.*\}/, `score-key: score { ask: "How much?" levels [${levels}] }`)
    .replace(/match result \{[\s\S]*?\n  \}/, 'route { else -> return { value: "ok" } }');
  expect(checkFlow(source)).toMatchObject({ ok: true, diagnostics: [{ code: "JY502", severity: "warning",
    message: "OpenAI Luna rejects more than 10 score levels at runtime" }] });
  expect(checkFlow(source.replace("score-key", "x".repeat(64))).ok).toBe(true);
  expect(checkFlow(source.replace("score-key", "x".repeat(65)))).toMatchObject({
    ok: false, diagnostics: [{ code: "JY010", severity: "error" }, { code: "JY502", severity: "warning" }],
  });
});

test("choice metrics are non-null outside default paths and score comparisons stay inside its level range", () => {
  const source = simple.replace(/match result \{[\s\S]*?\n  \}/,
    'route { when result.p > 0.8 and result.margin > 0.5 and result.confidence > 0.6 -> return { value: "yes" } else -> return { value: "no" } }');
  expect(checkFlow(source)).toMatchObject({ ok: true, diagnostics: [] });
  expect(checkFlow(source.replace('right: "Right" } }', 'right: "Right" } default: left }')).ok).toBe(false);
  const inbox = examples[1].source.replace("urgency >= 1", "urgency >= 2.1");
  expect(checkFlow(inbox).diagnostics).toMatchObject([{ code: "JY202" }]);
});

test("narrows in and's RHS, in the target, and in the RHS of a null-checking or only", () => {
  const source = `${header}
input { x: string? }
output { value: string }
start -> a
guard a {
  when input.x != null and starts_with(input.x, "A") -> return { value: input.x }
  when input.x == null or starts_with(input.x, "B") -> return { value: input.x ?? "" }
  else -> return { value: "ok" }
}`;
  expect(checkFlow(source).diagnostics).toEqual([]);
  const or = source.replace('!= null and', '!= null or');
  expect(checkFlow(or).diagnostics).toMatchObject([{ code: "JY203", span: { line: 6 } }, { code: "JY203", span: { line: 6 } }]);
});

test("output defaults cover omitted fields but not a malformed explicit return", () => {
  const source = tiny.replace("value: string", 'value: string note: string = "host"');
  expect(checkFlow(source).diagnostics).toEqual([]);
  expect(checkFlow(source.replace('value: "ok"', 'value: "ok" note: false')).diagnostics).toMatchObject([{ code: "JY204" }]);
});

test("record-union fields must exist in every member and preserve their literal types", () => {
  const source = `${header}
type Pick = { value: "card" } | { value: "cash" }
input { x: string }
output { value: "card" | "cash" }
start -> decide_payment
escalate decide_payment {
  state: [input.x]
  ask: "Which payment method?"
  returns: Pick
  then -> return { value: answer.value }
  on error -> return { value: "cash" }
}`;
  expect(checkFlow(source).ok).toBe(true);
  expect(checkFlow(source.replace("answer.value", "answer.missing")).diagnostics).toMatchObject([{ code: "JY201" }]);
  expect(checkFlow(source.replace('value: "cash" }\ninput', 'value: "wire" }\ninput')).diagnostics).toMatchObject([{ code: "JY204" }]);
});

test("bounds are longest paths, not the sum of independent maxima", () => {
  const source = `flow Branches 1.0.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" max_state_tokens: 3 max_calls: 1 }
input { flag: boolean }
output { value: string }
start -> fork
guard fork { when input.flag -> d else -> e }
judge d { state: [input.flag]
  q: bool { ask: "x" true: "y" false: "z" default: false }
  route { else -> return { value: "judge" } }
}
escalate e { state: [input.flag] ask: "abc" returns: output max_output_tokens: 2
  on error -> return { value: "escalate failed" }
}`;
  const explicitSchema = '{"type":"object","properties":{"value":{"type":"string"}},"required":["value"],"additionalProperties":false}';
  const chatBound = ((3 + Math.ceil(("abc" + explicitSchema).length / 3)) * 0.1 + 2 * 0.5) / 1_000_000;
  const bound = checkFlow(source);
  expect(bound.analysis).toMatchObject({ maxJudgeCalls: 1, maxEscalateCalls: 1, maxTotalCalls: 1, worstCaseLatencyMs: 3001 });
  expect(bound.analysis?.worstCaseCostUsd).toBeCloseTo(chatBound, 14);
  expect(checkFlow(source, { maxCalls: 0, maxCostUsd: chatBound / 2 }).diagnostics).toMatchObject([
    { code: "JY401" }, { code: "JY402" },
  ]);
});

const scalar = `${header}
type Action = "approve" | "deny"
input { amount: number }
output: Action
start -> rules
guard rules {
  when input.amount > 100 -> return "deny"
  else -> approve
}
leaf approve { return "approve" }
`;

test("scalar outputs accept direct returns from guards, leaves, and judgments", () => {
  expect(checkFlow(scalar)).toMatchObject({ ok: true, diagnostics: [] });
  expect(checkFlow(scalar.replace("output: Action", 'output: "approve" | "deny"'))).toMatchObject({ ok: true });
  expect(checkFlow(scalar.replace('return "deny"', 'return "wire"')).diagnostics)
    .toMatchObject([{ code: "JY204", message: "Return does not conform to output", span: { line: 7 } }]);
  expect(checkFlow(scalar.replace('return "deny"', 'return { action: "deny" }')).diagnostics).toMatchObject([{ code: "JY204" }]);
  const judged = simple.replace("output { value: string }", 'output: "left" | "right" | "error"')
    .replace(/return \{ value: ("\w+") \}/g, "return $1");
  expect(checkFlow(judged)).toMatchObject({ ok: true, diagnostics: [] });
});

test.each([
  ["string", 'return "ok"', true],
  ["number", "return input.n", true],
  ["boolean", "return input.n > 1", true],
  ["string", "return input.n", false],
  ["number?", "return null", true],
  ["string[]", 'return ["a", "b"]', true],
])("output: %s accepts %s: %s", (type, ret, ok) => {
  const source = `${header}\ninput { n: number }\noutput: ${type}\nstart -> a\nleaf a { ${ret} }`;
  expect(checkFlow(source).ok).toBe(ok);
});

test("record outputs and leaf nodes keep working alongside scalar outputs", () => {
  const record = `${header}
input { amount: number }
output { lane: "a" | "b" priority: number = 0 }
start -> rules
guard rules { when input.amount > 3 -> high else -> return { lane: "b" } }
leaf high { return { lane: "a" priority: 2 } }`;
  expect(checkFlow(record)).toMatchObject({ ok: true, diagnostics: [] });
  expect(checkFlow(record.replace('{ lane: "b" }', '"b"')).diagnostics).toMatchObject([{ code: "JY204" }]);
});

test("escalation answers outside a record travel in a { value } envelope", () => {
  const source = `flow Esc 0.2.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" max_state_tokens: 3 }
input { x: string }
output: "red" | "blue"
start -> pick
escalate pick { state: [input.x] ask: "abc" returns: output max_output_tokens: 2 on error -> return "blue" }`;
  const wire = '{"type":"object","properties":{"value":{"type":"string","enum":["red","blue"]}},"required":["value"],"additionalProperties":false}';
  const bound = ((3 + Math.ceil(("abc" + wire).length / 3)) * 0.1 + 2 * 0.5) / 1_000_000;
  const result = checkFlow(source);
  expect(result).toMatchObject({ ok: true, diagnostics: [] });
  expect(result.analysis?.worstCaseCostUsd).toBeCloseTo(bound, 14);
  expect(checkFlow(source.replace('return "blue"', 'return { value: "blue" }')).diagnostics).toMatchObject([{ code: "JY204" }]);
});

test("diamond DAG and on error / on uncertain branches do not double-count or under-count bounds", () => {
  const source = `flow Diamond 1.0.0 {
  model: "typesafe/jev-1.14"
  escalate_model: "openai/gpt-6-luna"
  max_state_tokens: 100
  max_calls: 2
}
input { flag: boolean }
output { value: string }
start -> fork
guard fork { when input.flag -> left else -> right }
judge left {
  state: [input.flag]
  q: bool { ask: "a" true: "y" false: "n" min_confidence: 0.8 }
  on uncertain -> shared
  on error -> expensive
  route { else -> shared }
}
judge right {
  state: [input.flag]
  q: bool { ask: "b" true: "y" false: "n" default: false }
  route { else -> shared }
}
judge shared {
  state: [input.flag]
  q: bool { ask: "c" true: "y" false: "n" default: false }
  route { else -> return { value: "shared" } }
}
escalate expensive {
  model: "example/chat"
  state: [input.flag]
  ask: "fallback"
  returns: output
  max_output_tokens: 100
  on error -> return { value: "err" }
}`;
  const res = checkFlow(source, { pricing: {
    "example/chat": { kind: "chat", inputPerM: 4, outputPerM: 20, p95Ms: 10000 },
  } });
  expect(res.ok).toBe(true);
  expect(res.analysis).toMatchObject({
    maxJudgeCalls: 2,
    maxEscalateCalls: 1,
    maxTotalCalls: 2,
    worstCaseLatencyMs: 10273, // 1 (fork) + 272 (left) + 10000 (expensive via on error)
  });
  expect(res.analysis!.worstCaseCostUsd).toBeGreaterThan(0.002);
});

test("judgment labels stay in the route and cannot escape into failure or downstream scopes", () => {
  const invalidError = simple.replace('value: "error"', "value: result");
  const invalidDownstream = simple.replace('left -> return { value: "left" }', 'left -> downstream')
    + 'leaf downstream { return { value: result } }';
  expect(checkFlow(invalidError).diagnostics).toMatchObject([{ code: "JY201" }]);
  expect(checkFlow(invalidDownstream).diagnostics).toMatchObject([{ code: "JY201" }]);
});

test("isSubtype and Type are exported from the public entrypoint", () => {
  const passLit: Type = { kind: "literal", value: "pass" };
  const holdLit: Type = { kind: "literal", value: "hold" };
  const gateUnion: Type = { kind: "union", members: [passLit, holdLit] };
  const str: Type = { kind: "string" };
  expect(isSubtype(passLit, gateUnion)).toBe(true);
  expect(isSubtype(gateUnion, str)).toBe(true);
  expect(isSubtype(str, gateUnion)).toBe(false);
});

test("isCompatibleOverride enforces top-level input contravariance and strict output covariance", () => {
  const flow = (inputBody: string, outputDecl: string, returnExpr: string) => checked(`${header}
input { ${inputBody} }
output: ${outputDecl}
start -> done
leaf done { return ${returnExpr} }
`);
  const base = flow(
    'title: string  mode: "fast" | "full"  note: string?  limit: number = 10  meta: { a: string, b: number }',
    '{ decision: "pass" | "hold", reason: string }',
    '{ decision: "pass", reason: "ok" }',
  );

  // Exact match
  expect(isCompatibleOverride(base, base)).toBe(true);
  // Drops unused top-level fields (width-contravariance)
  expect(isCompatibleOverride(
    base,
    flow('title: string', '{ decision: "pass" | "hold", reason: string }', '{ decision: "hold", reason: "no" }'),
  )).toBe(true);
  // Adds optional or defaulted top-level fields
  expect(isCompatibleOverride(
    base,
    flow('title: string  extraOpt: string?  extraDef: number = 3', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(true);
  // Widens an existing input field type
  expect(isCompatibleOverride(
    base,
    flow('title: string?  mode: string', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(true);
  // Changes a default or makes a defaulted field nullable
  expect(isCompatibleOverride(
    base,
    flow('limit: number = 25', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(true);
  expect(isCompatibleOverride(
    base,
    flow('limit: number?', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(true);
  // Narrows output covariantly
  expect(isCompatibleOverride(
    base,
    flow('title: string', '{ decision: "hold", reason: "fixed" }', '{ decision: "hold", reason: "fixed" }'),
  )).toBe(true);

  // Rejects new required top-level input field
  expect(isCompatibleOverride(
    base,
    flow('title: string  extraReq: string', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(false);
  // Rejects narrowed input field type (non-nullable replacing nullable, or literal replacing string)
  expect(isCompatibleOverride(
    base,
    flow('note: string', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(false);
  expect(isCompatibleOverride(
    base,
    flow('title: "only"', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(false);
  // Rejects dropping default on a defaulted top-level input field
  expect(isCompatibleOverride(
    base,
    flow('limit: number', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(false);
  // Rejects mismatched nested input record (exact matching for nested records)
  expect(isCompatibleOverride(
    base,
    flow('meta: { a: string }', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(false);
  expect(isCompatibleOverride(
    base,
    flow('meta: { a: string, b: number }', '{ decision: "pass" | "hold", reason: string }', '{ decision: "pass", reason: "ok" }'),
  )).toBe(true);
  // Rejects widened output union or extra output record field
  expect(isCompatibleOverride(
    base,
    flow('title: string', '{ decision: "pass" | "hold" | "skip", reason: string }', '{ decision: "skip", reason: "x" }'),
  )).toBe(false);
  expect(isCompatibleOverride(
    base,
    flow('title: string', '{ decision: "pass" | "hold", reason: string, extra: boolean }', '{ decision: "pass", reason: "ok", extra: true }'),
  )).toBe(false);
});
