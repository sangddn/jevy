#!/usr/bin/env node
// Regenerates every fixture under conformance/ from the TypeScript reference in src/.
//
//   node conformance/tools/generate.mjs
//
// The reference is bundled with the repository's esbuild into a temporary directory, so
// nothing in src/ is touched. Fixtures record what the reference actually returns; a port
// passes when it reproduces them. Volatile trace fields (wall-clock latency, start time,
// and SHA-256 memo hashes) are stripped because a sans-IO core has no clock or memo store.
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = join(root, "conformance");
const require = createRequire(join(root, "package.json"));
const { build } = require("esbuild");

const temp = await mkdtemp(join(tmpdir(), "jevy-reference-"));
const bundle = join(temp, "reference.mjs");
await build({ entryPoints: [join(root, "src", "index.ts")], bundle: true, format: "esm", platform: "node",
  outfile: bundle, logLevel: "silent" });
const jevy = await import(pathToFileURL(bundle).href);
await rm(temp, { recursive: true, force: true });
const { AdapterError, checkFlow, mockAdapter, normalizeAnswer, resumeFlow, runFlow, startFlow, compileFlow,
  FlowExecutionError, FlowInputError } = jevy;

const read = path => readFile(join(root, path), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const written = [];
async function emit(dir, name, value) {
  await mkdir(join(out, dir), { recursive: true });
  await writeFile(join(out, dir, name + ".json"), JSON.stringify(value, null, 2) + "\n");
  written.push(`${dir}/${name}.json`);
}

// ---------------------------------------------------------------------------------------------
// Shared sources, mirroring test/support.ts so fixtures track the reference test suite.
const catalog = [
  ["support-triage", "support"], ["inbox-triage", "inbox"], ["pr-review-gate", "pr"], ["pager-router", "pager"],
  ["claim-review", "claim"], ["completion-gate", "completion"], ["web-watch", "web-watch"],
];
const examples = Object.fromEntries(await Promise.all(catalog.map(async ([file, prefix]) => [file, {
  file, source: await read(`examples/${file}.jevy`),
  input: JSON.parse(await read(`test/fixtures/${prefix}-input.json`)),
  script: JSON.parse(await read(`test/fixtures/${prefix}-mock.json`)),
}])));

const header = 'flow Test 0.1.0 { model: "typesafe/jev-1.14" }';
const simple = `${header}
input { x: string }
output { value: string }
start -> choose
judge choose {
  state: [input.x]
  result: choice { ask: "Pick a lane." options { left: "Left" right: "Right" } }
  on error -> return { value: "error" }
  match result {
    left -> return { value: "left" }
    right -> return { value: "right" }
  }
}
`;
const tiny = `${header}
input { x: string }
output { value: string }
start -> a
leaf a { return { value: "ok" } }
`;
const choiceAnswer = (label, confidence = 0.95) => {
  const p = (1 + confidence) / 2;
  return { type: "choice", probabilities: { left: label === "left" ? p : 1 - p, right: label === "right" ? p : 1 - p } };
};
const bool = p => ({ type: "bool", p });
const refusal = { type: "refusal" };

// ---------------------------------------------------------------------------------------------
// check/: static diagnostics and worst-case budgets.
const checks = [];
const check = (name, description, source, policy) => checks.push({ name, description, source, policy });

for (const { file, source } of Object.values(examples))
  check(`example-${file}`, `examples/${file}.jevy checks clean within one judgment`, source);

check("jy001-bad-character", "Unexpected character is a lexical error", `flow X 1.0.0 {\n    $\n}`);
check("jy001-unclosed-string", "Unterminated string", `flow X 1.0.0 {\n    "what\n}`);
check("jy001-unclosed-block", "Unterminated block string", `flow X 1.0.0 {\n    """what\n}`);
check("jy001-bad-escape", "Unknown string escape", `flow X 1.0.0 {\n    "\\q"\n}`);
check("jy002-unknown-header", "Unknown header property", `flow X 1.0.0 {\n    wat: "a"\n}`);
check("jy002-missing-colon", "Missing colon after a header key", `flow X 1.0.0 {\n    model "a"\n}`);
check("jy002-nonliteral-model", "Header model must be a literal string", `flow X 1.0.0 {\n    model: input.x\n}`);
check("jy002-end-of-input", "Truncated flow reports end of input", `${header}\ninput { x: string }\noutput {`);
check("jy003-short-version", "Versions need MAJOR.MINOR.PATCH", tiny.replace("0.1.0", "0.1"));
check("jy003-leading-zero", "Version components reject leading zeros", tiny.replace("0.1.0", "0.01.0"));
check("jy003-four-part-version", "A fourth version component is rejected", tiny.replace("0.1.0", "0.1.0.4"));
check("jy004-duplicate-input", "Duplicate input field", tiny.replace("x: string", "x: string x: number"));
check("jy005-unknown-type", "Unknown type alias", tiny.replace("x: string", "x: Undefined"));
check("jy005-alias-cycle", "Type alias cycle", tiny.replace("input", "type A = B\ntype B = A\ninput"));
check("jy006-reserved-node", "Reserved node name", tiny.replace("leaf a", "leaf answer"));
check("jy006-reserved-question", "Reserved question name", simple.replace("result: choice", "input: choice"));
check("jy008-one-option", "A choice needs two options", simple.replace(' right: "Right"', ""));
check("jy008-threshold-range", "Thresholds must be within [0, 1]", simple.replace('ask: "Pick a lane." options { left: "Left" right: "Right" }', 'ask: "Pick a lane." options { left: "Left" right: "Right" } min_confidence: 2'));
check("jy008-state-tokens", "max_state_tokens must be positive", tiny.replace("1.14\" }", '1.14" max_state_tokens: 0 }'));
check("jy009-duplicate-state", "Duplicate state key", simple.replace("state: [input.x]", "state: [input.x input.x]"));
check("jy101-cycle", "Cycles are rejected", tiny.replace(/leaf a .*/, "guard a { else -> b }\nguard b { else -> a }"));
check("jy102-unreachable", "Unreachable node", tiny + 'leaf unused { return { value: "dead" } }');
check("jy103-missing-option", "Non-exhaustive match", simple.replace('    right -> return { value: "right" }\n', ""));
check("jy103-unknown-option", "Match names an unknown option", simple.replace("right ->", "outside ->"));
check("jy103-duplicate-branch", "Match repeats a branch", simple.replace("right ->", "left ->"));
check("jy103-not-a-choice", "Match must name a choice question", simple.replace("match result", "match choose"));
check("jy104-unknown-target", "Unknown start target", tiny.replace("start -> a", "start -> missing"));
check("jy105-unused-threshold", "A threshold that cannot change routing", simple.replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.7 }'));
check("jy106-no-failure-path", "A question without default or failure path", simple.replace('  on error -> return { value: "error" }\n', ""));
check("jy107-dead-arm", "Arms after when true are dead (warning)", tiny.replace(/leaf a .*/, 'guard a { when true -> return { value: "first" } else -> return { value: "dead" } }'));
check("jy201-unknown-field", "Unknown input field", tiny.replace('"ok"', "input.missing"));
check("jy201-label-escapes-route", "Question labels are out of scope in on error", simple.replace('value: "error"', "value: result"));
check("jy202-non-boolean-when", "when needs a boolean", tiny.replace(/leaf a .*/, 'guard a { when input.x -> return { value: "x" } else -> return { value: "y" } }'));
check("jy202-mixed-list", "Membership needs a compatible list", tiny.replace(/leaf a .*/, 'guard a { when input.x in ["x", 1] -> return { value: "x" } else -> return { value: "y" } }'));
check("jy202-outside-domain", "Comparison outside a choice domain", simple.replace(/match result \{[\s\S]*?\n  \}/, 'route { when result == "typo" -> return { value: "yes" } else -> return { value: "no" } }'));
check("jy202-expected-on-choice", ".expected only exists on score questions", simple.replace(/match result \{[\s\S]*?\n  \}/, 'route { when result.expected >= 1 -> return { value: "yes" } else -> return { value: "no" } }'));
check("jy202-score-out-of-range", "Score comparison outside its levels", examples["inbox-triage"].source.replace("urgency >= 1", "urgency >= 2.1"));
check("jy203-optional-call", "Optional values must be narrowed", tiny.replace("x: string", "x: string?").replace('"ok"', "lower(input.x)"));
const narrowing = `${header}
input { x: string? }
output { value: string }
start -> a
guard a {
  when input.x != null and starts_with(input.x, "A") -> return { value: input.x }
  when input.x == null or starts_with(input.x, "B") -> return { value: input.x ?? "" }
  else -> return { value: "ok" }
}`;
check("narrowing-and-or", "Null narrowing through and, or, and the target", narrowing);
check("jy203-or-does-not-narrow", "or does not narrow its right side for a != null test", narrowing.replace("!= null and", "!= null or"));
check("jy204-wrong-type", "Return value type mismatch", tiny.replace('value: "ok"', "value: 1"));
check("jy204-wrong-field", "Return record field mismatch", tiny.replace('value: "ok"', 'other: "ok"'));
check("output-default", "Output defaults cover omitted fields", tiny.replace("value: string", 'value: string note: string = "host"'));
check("jy204-explicit-default-mismatch", "Explicit field must still conform", tiny.replace("value: string", 'value: string note: string = "host"').replace('value: "ok"', 'value: "ok" note: false'));
check("jy205-bad-default", "Question default outside its options", simple.replace('right: "Right" } }', 'right: "Right" } default: miss }'));
check("jy302-retention-policy", "Host policy requires data_collection: deny", tiny.replace("1.14\" }", '1.14"\n  data_collection: allow\n}'), { requireZeroRetention: true });
check("jy404-unpriced-model", "Custom model without pricing (warning)", simple.replace("typesafe/jev-1.14", "local/custom"));
check("jy403-unpriced-with-cap", "Cost cap requires pricing", simple.replace("typesafe/jev-1.14", "local/custom"), { maxCostUsd: 1 });
check("custom-pricing", "Policy pricing prices a custom model", simple.replace("typesafe/jev-1.14", "local/custom"), { maxCostUsd: 1, pricing: { "local/custom": { kind: "decisions", inputPerM: 0, outputPerM: 0, p95Ms: 25 } } });
check("policy-estimate-model", "Policy model estimates unbound judgments", simple.replace(header, "flow Test 0.1.0 {}"), { model: "gpt-6-luna" });
check("dated-model-pricing", "Dated model IDs fall back to their undated price", simple.replace("typesafe/jev-1.14", "gpt-6-luna-2026-05-01"));
check("jy501-interpolation", "Prompt strings never interpolate (warning)", simple.replace("Pick a lane.", "Pick ${input.x}."));
const levels = Array.from({ length: 11 }, (_, i) => `"Level ${i}"`).join(", ");
const scoreSource = simple.replace(/result: choice \{.*\}/, `score-key: score { ask: "How much?" levels [${levels}] }`)
  .replace(/match result \{[\s\S]*?\n  \}/, 'route { else -> return { value: "ok" } }');
check("jy502-many-levels", "More than 10 score levels (warning)", scoreSource);
check("jy010-long-question-key", "Question keys are capped at 64 characters", scoreSource.replace("score-key", "x".repeat(65)));
check("question-metrics", "Choice metrics are non-null outside default paths", simple.replace(/match result \{[\s\S]*?\n  \}/,
  'route { when result.p > 0.8 and result.margin > 0.5 and result.confidence > 0.6 -> return { value: "yes" } else -> return { value: "no" } }'));
check("jy203-defaulted-metrics", "Metrics are nullable when a default exists", simple.replace(/match result \{[\s\S]*?\n  \}/,
  'route { when result.p > 0.8 and result.margin > 0.5 and result.confidence > 0.6 -> return { value: "yes" } else -> return { value: "no" } }')
  .replace('right: "Right" } }', 'right: "Right" } default: left }'));
const recordUnion = `${header}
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
check("escalate-record-union", "Escalation with a record-union return type", recordUnion);
check("jy201-record-union-field", "Union fields must exist in every member", recordUnion.replace("answer.value", "answer.missing"));
check("jy204-record-union-literal", "Union literals must conform to output", recordUnion.replace('value: "cash" }\ninput', 'value: "wire" }\ninput'));
const branches = `flow Branches 1.0.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" max_state_tokens: 3 max_calls: 1 }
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
check("budget-longest-path", "Bounds are longest paths, not sums of maxima", branches);
const explicitSchema = '{"type":"object","properties":{"value":{"type":"string"}},"required":["value"],"additionalProperties":false}';
const chatBound = ((3 + Math.ceil(("abc" + explicitSchema).length / 3)) * 0.1 + 2 * 0.5) / 1_000_000;
check("jy401-jy402-policy-budgets", "Host call and cost caps", branches, { maxCalls: 0, maxCostUsd: chatBound / 2 });
const diamond = `flow Diamond 1.0.0 {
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
const chatPricing = { "example/chat": { kind: "chat", inputPerM: 4, outputPerM: 20, p95Ms: 10000 } };
check("budget-diamond", "Diamond DAG with failure branches", diamond, { pricing: chatPricing });
check("jy401-flow-max-calls", "Flow max_calls below the worst path", diamond.replace("max_calls: 2", "max_calls: 1"), { pricing: chatPricing });
check("jy402-flow-max-cost", "Flow max_cost_usd below the worst path", diamond.replace("max_calls: 2", "max_calls: 2\n  max_cost_usd: 0.0001"), { pricing: chatPricing });
check("contextual-names", "Optional/trailing commas and contextual names", `flow Context 1.0.0 { model: "typesafe/jev-1.14", }
input { state: string, type: ("a" | "b")[] kind: string = "ok", }
output { default: string, }
start -> model
judge model {
  state: [input.state input.type, input.kind,]
  model: choice { ask: "Pick." options { state: "One", default: "Two", } default: default, },
  match model {
    state -> return { default: input.state, }
    default -> return { default: input.kind, },
  }
}`);
check("builtins", "Pure built-ins type-check", `${header}
input { title: string words: string[] }
output { value: string }
start -> local
guard local {
  when len(input.words) > 0 and contains(lower(input.title), "today")
    and ends_with(input.title, "!") and any_in(input.words, ["urgent" "task"])
    and any_in([{ k: "x" }], [{ k: "x" }])
      -> return { value: "urgent" }
  else -> return { value: "other" }
}`);
check("jy001-sensitive-annotation", "@sensitive is not syntax; state allowlists decide what a model reads", simple.replace("x: string", "x: string @sensitive"));
check("jy002-output-needs-type", "output takes a colon and a type, or a record block", tiny.replace("output { value: string }", "output string"));
const scalarSource = `${header}
type Lane = "fast" | "slow" | "human"
input { x: string amount: number }
output: Lane
start -> rules
guard rules {
  when input.amount > 100 -> return "human"
  when input.amount < 0 -> refuse
  else -> choose
}
judge choose {
  state: [input.x]
  result: choice { ask: "Pick a lane." options { left: "Left" right: "Right" } }
  on error -> return "human"
  match result {
    left -> return "fast"
    right -> return "slow"
  }
}
leaf refuse { return "human" }
`;
check("scalar-output", "A scalar output accepts direct returns from guards, judgments, and leaves", scalarSource);
check("scalar-output-inline-union", "output takes an inline literal union", scalarSource.replace("output: Lane", 'output: "fast" | "slow" | "human"'));
check("scalar-output-primitive", "output: number returns an expression", tiny.replace("x: string", "x: number").replace("output { value: string }", "output: number").replace('return { value: "ok" }', "return input.x"));
check("scalar-output-optional", "output: string? admits null", tiny.replace("output { value: string }", "output: string?").replace('return { value: "ok" }', "return null"));
check("record-output-colon", "output: { ... } is the same record as output { ... }", tiny.replace("output { value: string }", "output: { value: string }"));
check("jy204-scalar-literal", "A scalar return outside the output union", scalarSource.replace('return "slow"', 'return "wire"'));
check("jy204-record-for-scalar", "A record cannot satisfy a scalar output", scalarSource.replace('return "slow"', 'return { lane: "slow" }'));
check("jy204-scalar-for-record", "A scalar cannot satisfy a record output", tiny.replace('return { value: "ok" }', 'return "ok"'));
const scalarEscalation = `flow Esc 0.2.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" max_state_tokens: 3 }
input { x: string }
output: "red" | "blue"
start -> pick
escalate pick { state: [input.x] ask: "abc" returns: output max_output_tokens: 2 on error -> return "blue" }`;
check("escalate-scalar-output", "Escalating a scalar output prices the { value } envelope schema", scalarEscalation);
check("escalate-scalar-then", "An explicit scalar returns type flows through then", scalarEscalation.replace("returns: output", "returns: string").replace("on error", 'then -> return "red" on error'));
check("block-string-and-escapes", "Block strings dedent and escapes decode", simple.replace('"Pick a lane."', '"""\n    First \\u{1F680}\n      nested\n\n    Last\n  """'));

// Media primitives: input/state-only, opaque, and null-narrowable.
const mediaFlow = (body, input = "photo: image?\n  photos: image[]\n  doc: pdf?\n  clip: video?\n  voice: audio?\n  note: string") => `${header}
type Evidence = { shot: image, clip: video? }
input {
  ${input}
}
output { value: string }
start -> a
${body}`;
const mediaGuard = test => mediaFlow(`guard a { when ${test} -> return { value: "x" } else -> return { value: "y" } }`);
check("media-types", "image, audio, video, and pdf parse in inputs, aliases, arrays, and optionals, and project into state",
  mediaFlow(`guard a {
  when input.photo != null and len(input.photos) > 0 -> look
  when input.doc == null -> return { value: "no document" }
  else -> look
}
judge look {
  state: { photo: input.photo, all: input.photos, doc: input.doc, clip: input.clip, voice: input.voice,
    evidence: input.evidence, note: input.note }
  ok: bool { ask: "Does the evidence agree?" default: false }
  route { when ok -> return { value: "agree" } else -> return { value: "disagree" } }
}`, "photo: image?\n  photos: image[]\n  doc: pdf?\n  clip: video?\n  voice: audio?\n  evidence: Evidence\n  note: string"));
check("jy204-media-output", "Outputs stay pure JSON: no media types", mediaFlow('leaf a { return { value: "x" } }')
  .replace("output { value: string }", "output { value: string shot: image? }"));
check("jy204-media-scalar-output", "A media scalar output is rejected", mediaFlow("leaf a { return input.note }")
  .replace("output { value: string }", "output: pdf"));
check("jy204-media-escalate-returns", "Escalation returns cannot contain media", mediaFlow(
  'escalate a { state: [input.note] ask: "x" returns: Evidence[] then -> return { value: "x" } on error -> return { value: "y" } }'));
check("jy204-media-default", "Media inputs take no default, not even null", mediaFlow('leaf a { return { value: "x" } }', "photo: image? = null\n  doc: pdf = \"x\""));
check("jy204-media-return", "Media cannot flow into an output", mediaFlow("leaf a { return { value: input.photo ?? input.note } }"));
check("jy202-media-field", "Media values have no fields", mediaGuard('input.photo != null and input.photo.url == "x"'));
check("jy202-media-order", "Media values cannot be ordered", mediaGuard("input.photo != null and input.photo >= input.photo"));
check("jy202-media-equality", "Media compares only with null", mediaGuard('input.doc != null and (input.doc == input.doc or input.note != input.doc)'));
check("jy202-media-membership", "Media values cannot be tested for membership", mediaGuard('"x" in input.photos'));
check("jy202-media-string-builtins", "String built-ins reject media", mediaGuard('starts_with(input.voice, "a") or ends_with("a", input.note) or lower(input.clip) == "x"'));
check("jy202-media-any-in", "any_in cannot compare media", mediaGuard("any_in(input.photos, input.photos)"));
check("jy202-media-len", "len counts media lists, not one media value", mediaGuard("len(input.photos) > 0 and len(input.photo) > 0"));
check("jy202-media-optional-field", "Optional media reports that media has no fields before narrowing", mediaGuard('input.photo.url == "x"'));

const completion = examples["completion-gate"];
const selection = `flow Rows 1.0.0 { max_scan_items: 3 }
input { rows: { id: number, info: { tag: string }? }[], wanted: number }
output: boolean
let found = first(input.rows, r => r.id == input.wanted)
start -> find
guard find {
  when null == found or not (found.info != null) -> return false
  else -> compare
}
leaf compare { return any(input.rows, r => r.id != found.id and r.info != null and r.info.tag == found.info.tag) }`;
const unbounded = selection.replace("max_scan_items: 3", "");
check("rows-policy", "Policy supplies the traversal limit", unbounded, { maxScanItems: 5 });
check("rows-tighter", "Tighter policy wins", selection, { maxScanItems: 1 });
check("jy405-no-bound", "No implicit scan limit", unbounded);
check("jy405-overflow", "Reject unsafe total visit counts", unbounded, { maxScanItems: Number.MAX_SAFE_INTEGER });
check("jy008-policy-bound", "Reject fractional bounds", selection, { maxScanItems: 1.5 });
check("jy202-nested-scan", "Cannot nest any in first", selection.replace("r.id == input.wanted", "any(input.rows, s => s.id == r.id)"));
check("jy201-shadow-scan", "Cannot shadow a selector", selection.replace("any(input.rows, r", "any(input.rows, found"));
check("jy202-row-body", "Require a boolean", selection.replace("r.id == input.wanted", "r.id"));
check("jy202-row-source", "Require an array", selection.replace("first(input.rows", "first(input.wanted"));
check("jy203-optional-list", "Optional source needs proof", selection.replace("}[], wanted", "}[]?, wanted"));
check("jy202-row-membership", "No hidden nested scans", selection.replace("r.id == input.wanted", "r in input.rows"));
const diamondFacts = `flow Facts 1.0.0 {}
input { item: { value: string }?, flag: boolean }
output: string
start -> split
leaf end { return input.item.value }
guard split { when input.flag -> left else -> right }
guard left { when input.item != null -> end else -> return "none" }
guard right { when null == input.item -> return "none" else -> end }`;
check("facts-diamond", "Join uses facts from every predecessor", diamondFacts);
check("jy203-diamond", "One unsafe edge drops the proof", diamondFacts.replace("null == input.item", "input.flag"));
check("jy203-same-destination", "Parallel edges stay distinct", diamondFacts.replace('-> end else -> return "none"', '-> end else -> end'));
check("jy203-and-false", "A failed conjunction proves no presence", diamondFacts.replace("null == input.item", "null == input.item and input.flag"));
const ordered = `flow Ordered 1.0.0 {}
input { x: string }
output: boolean
start -> choose
judge choose {
  state: [input.x]
  min_confidence: 0.6
  high: bool { ask: "Block?" }
  low: bool { ask: "Enough?" }
  on error -> return false
  route {
    when high or low -> return true
    on uncertain -> return false
    else -> return false
  }
}`;
check("jy106-ordered-no-error", "Require on error", ordered.replace("on error -> return false", ""));
check("jy002-ordered-duplicate", "Reject two handler positions", ordered.replace("on error", "on uncertain -> return false on error"));
check("jy002-ordered-first", "Require an earlier arm", ordered.replace("when high or low -> return true", ""));
check("jy403-capped-host", "Capped route needs pricing", ordered, { maxCostUsd: 1, model: "unknown" });

// 0.5.0 durable watch, probe, store, wait, and arithmetic checks.
const webWatch = examples["web-watch"];
const watchPricing = { "probe:web_search": { kind: "probe", perCallUsd: 0.002, p95Ms: 180 } };
const cappedWatch = webWatch.source.replace("max_resumes: 29", "max_resumes: 29\n  max_cost_usd: 0.25");
check("durable-watch-priced", "Web watch passes max_cost_usd when probe pricing is supplied", cappedWatch, { pricing: watchPricing });
check("jy403-unpriced-probe", "max_cost_usd rejects an unpriced probe source", cappedWatch);
check("jy406-max-probes", "Worst path exceeding max_probes is rejected", webWatch.source.replace("max_probes: 30", "max_probes: 5"));
check("jy407-cyclic-wait-needs-resumes", "Cyclic wait requires max_resumes", webWatch.source.replace("max_resumes: 29", ""));
check("jy108-cyclic-wait-needs-limit", "Cyclic wait requires on limit", webWatch.source.replace("  on limit -> finish_expired\n", ""));
check("jy009-duplicate-wait-event", "Duplicate event name on wait is rejected",
  webWatch.source.replace('on event "monitor_batch" as batch: Batch -> check_empty',
    'on event "monitor_batch" as batch: Batch -> check_empty\n  on event "monitor_batch" -> finish_expired'));
check("jy101-wait-cancel-cycle", "Cycle through on cancel is rejected as synchronous",
  webWatch.source.replace('on cancel -> return { status: "cancelled", checks: store.checks, errors: store.errors, evidence: [] }', "on cancel -> fetch"));
check("jy204-store-needs-default", "Store fields require defaults",
  `flow S 1.0.0 {}\ninput { x: string }\nstore { n: number }\noutput: number\nstart -> done\nleaf done { return store.n }`);
check("jy201-dag-join-binding-mismatch", "DAG join drops burst-local bindings with mismatched types",
  `flow BadJoin 1.0.0 {}\ninput { f: boolean }\noutput: string\nstart -> g\nguard g { when input.f -> p1 else -> p2 }\nprobe p1 { source: "a" params: {} returns: { s: string } as v on error -> return "e" then -> j }\nprobe p2 { source: "b" params: {} returns: { n: number } as v on error -> return "e" then -> j }\nleaf j { return v.s }`);

for (const { name, description, source, policy } of checks) {
  const expected = plain(policy === undefined ? checkFlow(source) : checkFlow(source, policy));
  await emit("check", name, { description, source, ...(policy === undefined ? {} : { policy }), expected });
}

// ---------------------------------------------------------------------------------------------
// parse/: AST shape for the examples (spans included).
for (const { file, source } of Object.values(examples))
  await emit("parse", file, { description: `AST of examples/${file}.jevy`, source, expected: plain(jevy.parseFlow(source)) });

// ---------------------------------------------------------------------------------------------
// normalize/: provider-agnostic probability normalization.
const boolQ = { type: "bool", instructions: "Does the recipient need to reply?" };
const choiceQ = { type: "choice", instructions: "Route", criteria: { payments: "Payments", misc: "Other", support: "Tech support" } };
const pairQ = { type: "choice", instructions: "Pick", criteria: { left: "Left", right: "Right" } };
const scoreQ = { type: "score", instructions: "Urgency", criteria: ["Low", "Medium", "High"] };
const score2Q = { type: "score", instructions: "Two", criteria: ["No", "Yes"] };
const score5Q = { type: "score", instructions: "Five", criteria: ["0", "1", "2", "3", "4"] };
const score10Q = { type: "score", instructions: "Ten", criteria: Array.from({ length: 10 }, (_, i) => `L${i}`) };
const groups = {
  bool: [
    ...[0, 0.02, 0.25, 0.4999, 0.5, 0.51, 0.875, 0.97, 1].map(p => ["p=" + p, boolQ, { type: "bool", p, confidence: 0.99 }]),
    ["provider confidence is ignored", boolQ, { type: "bool", p: 0.7, confidence: 0.01 }],
    ["p below zero", boolQ, { type: "bool", p: -0.1 }],
    ["p above one", boolQ, { type: "bool", p: 1.5 }],
    ["p as a string", boolQ, { type: "bool", p: "0.5" }],
    ["missing p", boolQ, { type: "bool" }],
  ],
  choice: [
    ["uniform baseline and top-two margin", choiceQ, { type: "choice", confidence: 0.99, probabilities: { misc: 0.15, support: 0.10, payments: 0.75 } }],
    ["ties resolve in declaration order", choiceQ, { type: "choice", label: "misc", probabilities: { misc: 0.45, support: 0.10, payments: 0.45 } }],
    ["matching label is accepted", choiceQ, { type: "choice", label: "support", probabilities: { misc: 0.2, support: 0.7, payments: 0.1 } }],
    ["rounded sum within tolerance", choiceQ, { type: "choice", probabilities: { payments: 0.333, misc: 0.333, support: 0.333 } }],
    ["certain", pairQ, { type: "choice", probabilities: { left: 1, right: 0 } }],
    ["even pair", pairQ, { type: "choice", probabilities: { left: 0.5, right: 0.5 } }],
    ["fixture pair", pairQ, choiceAnswer("left", 0.95)],
    ["below uniform clamps to zero", choiceQ, { type: "choice", probabilities: { payments: 0.34, misc: 0.33, support: 0.33 } }],
  ],
  score: [
    ["mode, dispersion, and expectation", scoreQ, { type: "score", score: 1.99, confidence: 0.9, probabilities: { 0: 0.05, 1: 0.25, 2: 0.7 } }],
    ["bimodal spread", scoreQ, { type: "score", probabilities: { 0: 0.5, 1: 0, 2: 0.5 } }],
    ["inbox fixture", scoreQ, { type: "score", probabilities: { 0: 0.01, 1: 0.04, 2: 0.95 } }],
    ["ambiguous urgency", scoreQ, { type: "score", probabilities: { 0: 0.05, 1: 0.49, 2: 0.46 } }],
    ["two levels", score2Q, { type: "score", probabilities: { 0: 0.3, 1: 0.7 } }],
    ["five levels", score5Q, { type: "score", probabilities: { 0: 0.1, 1: 0.2, 2: 0.4, 3: 0.2, 4: 0.1 } }],
    ["ten levels", score10Q, { type: "score", probabilities: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, i === 7 ? 0.55 : 0.05])) }],
    ["score with a label field", scoreQ, { type: "score", label: "anything", probabilities: { 0: 0.2, 1: 0.6, 2: 0.2 } }],
  ],
  failures: [
    ["refusal", choiceQ, { type: "refusal" }],
    ["missing answer", choiceQ, undefined],
    ["null answer", boolQ, null],
    ["wrong type", choiceQ, { type: "score" }],
    ["no probabilities", choiceQ, { type: "choice", confidence: 0.99, label: "payments" }],
    ["missing option", choiceQ, { type: "choice", probabilities: { payments: 1, misc: 0 } }],
    ["sum too large", choiceQ, { type: "choice", probabilities: { payments: 0.8, misc: 0.8, support: 0.8 } }],
    ["probability above one", choiceQ, { type: "choice", probabilities: { payments: 1.1, misc: 0, support: 0 } }],
    ["extra key", pairQ, { type: "choice", probabilities: { left: 0.5, right: 0.5, up: 0 } }],
    ["unknown key", pairQ, { type: "choice", probabilities: { left: 0.5, up: 0.5 } }],
    ["label disagrees with winner", choiceQ, { type: "choice", label: "misc", probabilities: { payments: 0.8, misc: 0.2, support: 0 } }],
    ["non-string label", choiceQ, { type: "choice", label: 1, probabilities: { payments: 0.8, misc: 0.2, support: 0 } }],
    ["score sum off by more than 0.005", scoreQ, { type: "score", probabilities: { 0: 0.3, 1: 0.3, 2: 0.3 } }],
    ["score missing a level", scoreQ, { type: "score", probabilities: { 0: 0.5, 1: 0.5 } }],
  ],
};
for (const [group, rows] of Object.entries(groups)) {
  await emit("normalize", group, { description: `normalizeAnswer: ${group}`, cases: rows.map(([name, question, raw]) => ({
    name, question, ...(raw === undefined ? {} : { raw }), expected: plain(normalizeAnswer(raw, question)),
  })) });
}

// ---------------------------------------------------------------------------------------------
// eval/: end-to-end runs through the stepping evaluator.
const USAGE = { inputTokens: 500, outputTokens: 0, cost: 0.000021 };
const VOLATILE = new Set(["latencyMs", "nodeHash", "stateHash", "flowHash", "startedAt", "totalLatencyMs"]);
const scrub = value => Array.isArray(value) ? value.map(scrub)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value)
    .filter(([key]) => !VOLATILE.has(key)).map(([key, child]) => [key, scrub(child)])) : value;

function probeWire(entry, node) {
  if ("status" in entry) return { provider: "mock", id: entry.receiptId ?? ("mock-probe-" + node), outcome: entry };
  if ("error" in entry) return {
    provider: "mock", id: entry.receiptId ?? ("mock-probe-" + node),
    ...(entry.usage ? { usage: entry.usage } : {}),
    outcome: { status: "error", code: entry.error, ...(entry.retryable !== undefined ? { retryable: entry.retryable } : {}),
      ...(entry.receiptId ? { receiptId: entry.receiptId } : {}) },
  };
  return {
    provider: entry.provider ?? "mock", id: entry.receiptId ?? ("mock-probe-" + node),
    ...(entry.usage ? { usage: entry.usage } : {}),
    outcome: { status: "ok", value: entry.value, ...(entry.receiptId ? { receiptId: entry.receiptId } : {}) },
  };
}

/** Translate a mock script into explicit host responses keyed by node ID. */
function responsesFor(script, nodes) {
  const responses = {};
  for (const [node, entry] of Object.entries(script.judge ?? {})) {
    if (entry instanceof AdapterError) responses[node] = { error: entry.code };
    else {
      const judge = nodes[node];
      responses[node] = { provider: "mock", model: judge?.model ?? "mock", id: "mock-" + node,
        usage: script.usage ?? USAGE, answers: entry };
    }
  }
  for (const [node, value] of Object.entries(script.escalate ?? {})) {
    if (value instanceof AdapterError) responses[node] = { error: value.code };
    else responses[node] = { provider: "mock", model: nodes[node]?.model ?? "mock", usage: script.usage ?? USAGE,
      content: JSON.stringify(value) };
  }
  for (const [node, entry] of Object.entries(script.probe ?? {})) {
    responses[node] = Array.isArray(entry) ? entry.map(e => probeWire(e, node)) : probeWire(entry, node);
  }
  return responses;
}

async function evalCase(source, name, input, script, options = {}, resumes = undefined) {
  const compiled = compileFlow(source, options.policy);
  if (!compiled.ok) throw new Error(`${name}: ${JSON.stringify(compiled.diagnostics)}`);
  const flow = compiled.flow;
  const adapter = mockAdapter(script);
  const runOpts = { adapter, ...(adapter.probe ? { probe: adapter.probe } : {}), ...options };
  let expected;
  try {
    if (resumes !== undefined || Object.values(flow.nodes).some(n => n.kind === "wait")) {
      let outcome = await startFlow(flow, input, runOpts);
      const queue = [...(resumes ?? [])];
      while (outcome.status === "suspended" && queue.length) {
        outcome = await resumeFlow(flow, outcome.checkpoint, queue.shift(), runOpts);
      }
      expected = outcome.status === "suspended"
        ? { status: "suspended", checkpoint: scrub(plain(outcome.checkpoint)), trace: scrub(plain(outcome.trace)) }
        : { output: plain(outcome.output), trace: scrub(plain(outcome.trace)) };
    } else {
      const { output, trace } = await runFlow(flow, input, runOpts);
      expected = { output: plain(output), trace: scrub(plain(trace)) };
    }
  } catch (error) {
    if (error instanceof FlowInputError) expected = { error: { kind: "input", message: error.message, issues: plain(error.issues) } };
    else if (error instanceof FlowExecutionError) expected = { error: { kind: "execution", message: error.message, code: error.code, nodeId: error.nodeId } };
    else throw error;
  }
  const requestMedia = Object.fromEntries(adapter.calls.filter(call => call.media).map(call => [call.nodeId, plain(call.media)]));
  return { name, input, ...(Object.keys(options).length ? { options } : {}),
    ...(resumes?.length ? { resumes } : {}),
    responses: responsesFor(script, flow.nodes), ...(Object.keys(requestMedia).length ? { requestMedia } : {}), expected };
}

const evalFiles = [];
const [review, author] = completion.input.runs;
const judgePair = (a, b) => ({ judge: { independence: { different_family: bool(a), substantive: bool(b) } } });
evalFiles.push(["completion-gate", completion.source, [
  ["complete history", {}, completion.script],
  ["no change", { change: null }, {}],
  ["empty", { runs: [] }, {}],
  ["no authorship", { runs: [review] }, {}],
  ["same actor last", { runs: [review, author, { ...author, actor: review.actor }] }, {}],
  ["old pass cannot rescue newest", { runs: [{ ...review, review: { ...review.review, head: "old" } }, review, author] }, {}],
  ["oversize before local return", { change: null, runs: [review, author, author, author, author] }, {}],
  ["early failure outranks later uncertainty", {}, judgePair(0.02, 0.5)],
  ["unknown high priority blocks", {}, judgePair(0.51, 0.01)],
  ["handler catches unread low", {}, judgePair(0.99, 0.52)],
  ["malformed beats known failure", {}, { judge: { independence: { different_family: bool(0.01) } } }],
  ["explicit refusal", {}, { judge: { independence: { different_family: bool(0.01), substantive: refusal } } }],
]]);
const support = examples["support-triage"], inbox = examples["inbox-triage"], pr = examples["pr-review-gate"], pager = examples["pager-router"];
const supportAnswers = support.script.judge.ticket;
const pagerAnswers = pager.script.judge.read_alert;
evalFiles.push(["support-triage", support.source, [
  ["public fixture", {}, support.script],
  ...[
    ["fraud wins even if another signal is uncertain", {}, { unauthorized: bool(0.97), wants_refund: bool(0.52) }],
    ["explicit handoff", {}, { wants_person: bool(0.98) }],
    ["formal legal threat", {}, { legal_threat: bool(0.95) }],
    ["refund at the cap", { charge_cents: 2500 }, {}],
    ["refund just above the cap", { charge_cents: 2501 }, {}],
    ["eligible with amount unknown", { charge_cents: null }, {}],
    ["optional amount omitted", { charge_cents: undefined }, {}],
    ["cannot refund without eligibility", { refund_eligible: false }, {}],
    ["retention requires openness and an active subscription", { active_subscription: true },
      { wants_refund: bool(0.04), wants_cancel: bool(0.92), open_to_offer: bool(0.95) }],
    ["ambiguous request", {}, { wants_refund: bool(0.55) }],
    ["refusal", {}, { wants_refund: refusal }],
    ["missing answer", {}, { wants_cancel: undefined }],
  ].map(([name, input, overrides]) => [name, input, { judge: { ticket: { ...supportAnswers, ...overrides } } }]),
  ["provider error takes on error", {}, { judge: { ticket: new AdapterError("timeout") } }],
  ["invalid input", { refund_eligible: "yes", message: undefined }, {}],
]]);
evalFiles.push(["inbox-triage", inbox.source, [
  ["public fixture", {}, inbox.script],
  ["public fixture with projected state", {}, inbox.script, { includeState: true }],
  ["direct VIP bypasses the model", { vip_sender: true }, {}],
  ["automated broadcast bypasses the model", { sender: "NO-REPLY@example.test", automated: true, recipient_is_direct: false }, {}],
  ...[
    ["routine action", { 0: 0.9, 1: 0.09, 2: 0.01 }, 0.9],
    ["no time pressure or action", { 0: 0.9, 1: 0.09, 2: 0.01 }, 0.1],
    ["ambiguous urgency", { 0: 0.05, 1: 0.49, 2: 0.46 }, 0.95],
  ].map(([name, probabilities, action]) => [name, {}, { judge: { classify_message: {
    urgency: { type: "score", probabilities }, action_needed: bool(action), reply_expected: bool(0.04) } } }]),
]]);
evalFiles.push(["pr-review-gate", pr.source, [
  ["public fixture", {}, pr.script],
  ...[
    ["auth change", { touches_auth: true }], ["protected path", { changed_paths: ["security/policy.yml"] }],
    ["migration", { has_migration: true }], ["large change", { lines_changed: 401 }],
  ].map(([name, input]) => [name + " bypasses the model", input, {}]),
  ...[
    ["breaking change", 0.97, { adequate: 0.95, missing: 0.05 }, 28],
    ["missing tests", 0.02, { adequate: 0.08, missing: 0.92 }, 28],
    ["too large for automatic approval", 0.02, { adequate: 0.95, missing: 0.05 }, 61],
    ["uncertain coverage", 0.02, { adequate: 0.58, missing: 0.42 }, 28],
  ].map(([name, p, probabilities, lines_changed]) => [name, { lines_changed }, { judge: { evaluate_change: {
    breaking_risk: bool(p), test_adequacy: { type: "choice", probabilities } } } }]),
  ["network failure takes the human-review path", {}, { judge: { evaluate_change: new AdapterError("network") } }],
]]);
evalFiles.push(["pager-router", pager.source, [
  ["public fixture", {}, pager.script],
  ...[
    ["security outranks everything", {}, { security: bool(0.91), customers_hit: bool(0.97) }],
    ["possible data loss", {}, { data_loss: bool(0.88) }],
    ["fresh deploy at the window edge", { deploy_age_min: 30 }, {}],
    ["old deploy on a tier-1 service", { deploy_age_min: 31 }, {}],
    ["old deploy on a tier-2 service", { deploy_age_min: 240, tier: 2 }, {}],
    ["flapping check", { deploy_age_min: 240 }, { customers_hit: bool(0.05), flapping: bool(0.9) }],
    ["unsure whether customers are hit", {}, { customers_hit: bool(0.55) }],
    ["refusal", {}, { security: refusal }],
  ].map(([name, input, overrides]) => [name, input, { judge: { read_alert: { ...pagerAnswers, ...overrides } } }]),
]]);

const claim = examples["claim-review"];
const claimAnswers = claim.script.judge.evidence;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
evalFiles.push(["claim-review", claim.source, [
  ["public fixture", {}, claim.script],
  ["public fixture with projected state", {}, claim.script, { includeState: true }],
  ["inactive policy denies without the model", { policy_active: false }, {}],
  ["missing photo goes to a person", { damage_photo: null }, {}],
  ["omitted invoice goes to a person", { invoice: undefined }, {}],
  ["inline data URL photo", { damage_photo: { url: `data:image/png;base64,${PNG}` } }, claim.script, { includeState: true }],
  ...[
    ["altered evidence", { looks_altered: bool(0.92) }, {}],
    ["no visible damage", { damage_shown: bool(0.04) }, {}],
    ["uncertain invoice", { item_on_invoice: bool(0.6) }, {}],
    ["claim above the instant cap", {}, { claim_cents: 50001 }],
  ].map(([name, overrides, input]) => [name, input, { judge: { evidence: { ...claimAnswers, ...overrides } } }]),
  ["provider without PDF support fails closed", {}, { judge: { evidence: new AdapterError("unsupported_media") } }],
  ["photo with a PDF MIME type", { damage_photo: { data: PNG, mimeType: "application/pdf" } }, {}],
  ["invoice without base64 data", { invoice: { data: "not base64", mimeType: "application/pdf" } }, {}],
  ["invoice with both url and data", { invoice: { url: "https://example.com/i.pdf", data: PNG, mimeType: "application/pdf" } }, {}],
  ["mismatched data URL MIME type", { damage_photo: { url: `data:image/png;base64,${PNG}`, mimeType: "image/gif" } }, {}],
]]);

for (const [file, source, rows] of evalFiles) {
  const base = examples[file].input;
  const cases = [];
  for (const [name, overrides, script, options, resumes] of rows) {
    const input = plain({ ...base, ...overrides });
    cases.push(await evalCase(source, name, input, script, options, resumes));
  }
  await emit("eval", file, { description: `Runs of examples/${file}.jevy`, source, options: { model: "mock", escalationModel: "mock", provider: "mock" }, cases });
}

// Durable web-watch multi-burst conformance cases (matching waitToken, idempotencyKey, store, usage, limits).
const watchItem = {
  url: "https://example.org/screening",
  title: "Restored 70mm print opens Friday in San Francisco",
  snippet: "One week engagement starting January 10.",
  seen_at: "2027-01-03T10:00:00Z",
};
const watchOpts = { runId: "watch-conformance-1", now: "2027-01-01T00:00:00Z", probeProvider: "mock" };
const watchCases = [
  await evalCase(webWatch.source, "initial empty poll suspends with deterministic waitToken and store",
    webWatch.input, webWatch.script, watchOpts),
  await evalCase(webWatch.source, "empty poll then retryable error then push event match",
    webWatch.input,
    {
      probe: {
        fetch: [
          { value: { items: [], next_cursor: "c1" }, usage: { cost: 0.002 } },
          { error: "source_error", retryable: true, usage: { cost: 0.002 } },
        ],
      },
      judge: { assess: { matched: bool(0.96) } },
    },
    watchOpts,
    [
      { kind: "timer" },
      { kind: "event", name: "monitor_batch", payload: { items: [watchItem], next_cursor: "c2" }, eventId: "run_99" },
    ]),
  await evalCase(webWatch.source, "permanent probe error fails fast via on error as err",
    webWatch.input, { probe: { fetch: { error: "unsupported", retryable: false } } }, watchOpts),
  await evalCase(webWatch.source, "schema violation on probe routes to on error as non-retryable",
    webWatch.input, { probe: { fetch: { value: { wrong: true } } } }, watchOpts),
  await evalCase(webWatch.source, "all-error watch reports source_error on deadline",
    webWatch.input, { probe: { fetch: { error: "timeout", retryable: true } } }, watchOpts, [{ kind: "deadline" }]),
  await evalCase(webWatch.source, "cancel returns cancelled without incrementing resumes",
    webWatch.input, webWatch.script, watchOpts, [{ kind: "cancel" }]),
  await evalCase(webWatch.source, "invalid ISO deadline fails closed with invalid_wait",
    { ...webWatch.input, deadline_at: "2027-02-30T00:00:00Z" }, webWatch.script, watchOpts),
  await evalCase(webWatch.source, "non-positive cadence fails closed with invalid_wait",
    { ...webWatch.input, cadence_seconds: 0 }, webWatch.script, watchOpts),
  await evalCase(webWatch.source, "oversized checkpoint fails closed with checkpoint_too_large",
    webWatch.input, webWatch.script, { ...watchOpts, maxCheckpointBytes: 64 }),
  await evalCase(webWatch.source, "malformed event payload fails closed with input error",
    webWatch.input, webWatch.script, watchOpts, [{ kind: "event", name: "monitor_batch", payload: { items: "bad" } }]),
];
await emit("eval", "web-watch", {
  description: "Runs of examples/web-watch.jevy (probe, store, wait, resume, fail-closed guards)",
  source: webWatch.source,
  options: { model: "mock", escalationModel: "mock", provider: "mock" },
  cases: watchCases,
});

const smallWatch = webWatch.source.replace("max_resumes: 29", "max_resumes: 1");
await emit("eval", "edge-durable-limit", {
  description: "Edge semantics: max_resumes limit and arithmetic overflow",
  source: smallWatch,
  options: { model: "mock", escalationModel: "mock", provider: "mock" },
  cases: [
    await evalCase(smallWatch, "second cycle takes on limit synchronously",
      webWatch.input, webWatch.script, watchOpts, [{ kind: "timer" }]),
  ],
});

// Edge semantics shared by every host: defaults, failure precedence, escalation, and scalar outputs.
const defaultRoute = simple.replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.8 default: right }');
const escalationFlow = simple.replace('  on error', '  on uncertain -> second_pass\n  on error')
  .replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.75 }')
  + 'escalate second_pass { state: [input.x] ask: "Try again." returns: output on error -> return { value: "fallback" } }';
const scalarFlow = scalarSource.replace("  on error", "  on uncertain -> second_pass\n  on error")
  .replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.75 }')
  + 'escalate second_pass { state: [input.x] ask: "Try again." returns: output on error -> return "human" }\n';
const pair = (a, b) => ({ judge: { choose: { high: bool(a), low: bool(b) } } });
const row = (id, tag) => ({ id, info: tag ? { tag } : null });
// The host bound this route during checking. A different runtime option must
// stop the traversal before the adapter can receive even the first request.
const capped = ordered.replace("1.0.0 {}", "1.0.0 { max_cost_usd: 1 }");
await emit("eval", "edge-model-mismatch", {
  description: "Capped host route is immutable", source: capped,
  options: { policy: { model: "typesafe/jev-1.14" } },
  cases: [await evalCase(capped, "recompile after a route change", { x: "" }, {}, { model: "gemini-decision-1" })],
});
const selectedMedia = `flow Evidence 1.0.0 { max_scan_items: 2 }
input { files: { keep: boolean, photo: image? }[] }
output: boolean
let chosen = first(input.files, f => f.keep)
start -> ready
guard ready {
  when chosen == null or chosen.photo == null -> return false
  else -> inspect
}
judge inspect {
  state: { evidence: { photo: chosen.photo }, other: any(input.files, f => not f.keep) }
  ok: bool { ask: "Usable?" }
  on error -> return false
  route { when ok -> return true else -> return false }
}`;
const edges = [
  ["selected-media", selectedMedia, [
    ["selected media retains its shape", { files: [{ keep: false, photo: null }, { keep: true, photo: { data: PNG, mimeType: "image/png" } }] },
      { judge: { inspect: { ok: bool(0.95) } } }, { includeState: true }],
  ]],
  ["scans", selection, [
    ["no match", { rows: [], wanted: 2 }, {}],
    ["null subrecord", { rows: [row(1), row(2)], wanted: 2 }, {}],
    ["last match", { rows: [row(1, "a"), row(2), row(3, "a")], wanted: 3 }, {}],
    ["no independent witness", { rows: [row(1, "a"), row(2, "b")], wanted: 1 }, {}],
  ]],
  ["ordered", ordered, [
    ["short circuit", { x: "" }, pair(0.99, 0.51)],
    ["unresolved left", { x: "" }, pair(0.51, 0.99)],
    ["unresolved right", { x: "" }, pair(0.01, 0.51)],
    ["both confident", { x: "" }, pair(0.01, 0.99)],
  ]],
  ["ordered-return", ordered.replace("high or low -> return true", "high -> return low"), [
    ["low value in inline return", { x: "" }, pair(0.99, 0.51)],
  ]],
  ["ordered-default", ordered.replace('ask: "Enough?"', 'ask: "Enough?" default: true'), [
    ["explicit default", { x: "" }, pair(0.01, 0.51)],
  ]],
  ["ordered-metric", ordered.replace("high or low", "low.confidence > 0.1 or high"), [
    ["low value metric", { x: "" }, pair(0.99, 0.6)],
  ]],
  ["match-choice", simple, [
    ["left", { x: "a" }, { judge: { choose: { result: choiceAnswer("left") } } }],
    ["right", { x: "a" }, { judge: { choose: { result: choiceAnswer("right") } } }],
    ["timeout", { x: "a" }, { judge: { choose: new AdapterError("timeout") } }],
    ["missing required input", {}, {}],
  ]],
  ["threshold-default", defaultRoute, [
    ["low confidence uses the default and records the observed label", { x: "a" }, { judge: { choose: { result: choiceAnswer("left", 0.3) } } }],
    ["confident answer is kept", { x: "a" }, { judge: { choose: { result: choiceAnswer("left", 0.95) } } }],
    ["refusal takes on error, not the default", { x: "a" }, { judge: { choose: { result: refusal } } }],
  ]],
  ["default-without-error-path", simple.replace('right: "Right" } }', 'right: "Right" } default: right }').replace(/^  on error.*\n/m, ""), [
    ["missing answer uses the default", { x: "a" }, { judge: { choose: {} } }],
    ["refusal has no failure branch", { x: "a" }, { judge: { choose: { result: refusal } } }],
    ["request error has no failure branch", { x: "a" }, { judge: { choose: new AdapterError("http") } }],
  ]],
  ["uncertain-fallback", simple.replace('on error -> return { value: "error" }', 'on uncertain -> return { value: "safe" }'), [
    ["request error falls back to on uncertain", { x: "a" }, { judge: { choose: new AdapterError("timeout") } }],
  ]],
  ["state-too-large", simple.replace('1.14" }', '1.14" max_state_tokens: 8 }'), [
    ["oversized UTF-8 state is not sent", { x: "🚀🚀🚀🚀🚀🚀" }, {}],
    ["small state is sent", { x: "ok" }, { judge: { choose: { result: choiceAnswer("left") } } }],
  ]],
  ["escalation", escalationFlow, [
    ["uncertain judgment escalates", { x: "first" }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: { value: "second pass" } } }],
    ["schema violation takes on error", { x: "first" }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: { other: 1 } } }],
    ["escalation error takes on error", { x: "first" }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: new AdapterError("network") } }],
  ]],
  ["scalar-output", scalarFlow, [
    ["guard returns a scalar without the model", { x: "a", amount: 500 }, {}],
    ["guard reaches a scalar leaf", { x: "a", amount: -1 }, {}],
    ["match returns a scalar", { x: "a", amount: 5 }, { judge: { choose: { result: choiceAnswer("right") } } }, { includeState: true }],
    ["judgment error returns a scalar", { x: "a", amount: 5 }, { judge: { choose: new AdapterError("timeout") } }],
    ["escalation answer is unwrapped from its envelope", { x: "a", amount: 5 }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: { value: "slow" } } }],
    ["bare scalar escalation is a schema violation", { x: "a", amount: 5 }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: "slow" } }],
    ["escalation outside the union is a schema violation", { x: "a", amount: 5 }, { judge: { choose: { result: choiceAnswer("left", 0.3) } }, escalate: { second_pass: { value: "wire" } } }],
  ]],
  ["escalation-record-union", recordUnion, [
    ["a record union travels inside the envelope", { x: "a" }, { escalate: { decide_payment: { value: { value: "card" } } } }],
    ["an unwrapped record union is a schema violation", { x: "a" }, { escalate: { decide_payment: { value: "card" } } }],
  ]],
];
const mediaEdge = `flow Media 0.3.0 { max_state_tokens: 2600 }
type Shot = { label: string, shot: image }
input { note: string shots: Shot[] clip: video? voice: audio? scan: pdf? either: (image | pdf)? }
output { value: string }
start -> look
judge look {
  state: { note: input.note, shots: input.shots, clip: input.clip, extra: [input.voice, input.scan], either: input.either }
  ok: bool { ask: "Does it agree?" }
  on error -> return { value: "error" }
  route { when ok -> return { value: "agree" } else -> return { value: "disagree" } }
}
`;
const big = "A".repeat(3000);
const signed = "https://user:secret@CDN.Example.com:8443/front.jpg?X-Amz-Signature=deadbeef&X-Amz-Credential=key#frag";
edges.push(["media", mediaEdge, [
  ["nested media paths, summaries, and reference tokens", {
    note: "two angles", shots: [{ label: "front", shot: { url: signed } },
      { label: "back", shot: { data: big, mimeType: "image/webp", filename: "back.webp" } }],
    clip: { url: `data:video/mp4;base64,${PNG}` }, voice: null, scan: { data: PNG, mimeType: "application/pdf" },
    either: { url: "https://example.com/e.png?token=t", mimeType: "image/png; name=\"e.png\"" },
  }, { judge: { look: { ok: bool(0.9) } } }, { includeState: true }],
  ["array literals keep each element's media kind", {
    note: "x", shots: [], voice: { url: "https://example.com/v" }, scan: { url: "https://example.com/s" },
  }, { judge: { look: { ok: bool(0.9) } } }, { includeState: true }],
  ["a MIME-less URL in a mixed media union is rejected as ambiguous", {
    note: "x", shots: [], either: { url: "https://example.com/scan" },
  }, {}],
  ["a data URL settles the kind in a mixed media union", {
    note: "x", shots: [], either: { url: `data:application/pdf;base64,${PNG}` },
  }, { judge: { look: { ok: bool(0.2) } } }, { includeState: true }],
  ["reference tokens can exceed max_state_tokens", {
    note: "x", shots: [1, 2, 3, 4].map(i => ({ label: String(i), shot: { url: `https://example.com/${i}.jpg` } })),
    clip: { url: "https://example.com/c.mp4" }, either: { url: "https://example.com/s.pdf", mimeType: "application/pdf" },
  }, {}, { includeState: true }],
  ["megabyte payloads are summarized, never copied into the trace", {
    note: "x", shots: [], voice: { data: "A".repeat(1_500_000), mimeType: "audio/wav" }, either: { data: PNG, mimeType: "image/png" },
  }, { judge: { look: { ok: bool(0.9) } } }, { includeState: true }],
  ["base64 must be canonical and padded", {
    note: "x", shots: [{ label: "a", shot: { data: "A", mimeType: "image/png" } }, { label: "b", shot: { data: "AB==", mimeType: "image/png" } },
      { label: "c", shot: { url: "data:image/png;base64,AAAA AAAA" } }],
  }, {}],
  ["URLs need a valid host and no whitespace", {
    note: "x", shots: [{ label: "a", shot: { url: "https:// " } }, { label: "b", shot: { url: "https://exa mple.com/a.png" } },
      { label: "c", shot: { url: "https://user@:80/a.png" } }],
    clip: { url: "https://example.com:port/c.mp4" },
  }, {}],
  ["MIME parameters must be tokens or quoted strings", {
    note: "x", shots: [], voice: { data: PNG, mimeType: "audio/webm; codecs" }, scan: { data: PNG, mimeType: "application/pdf; x=\"open" },
    clip: { url: `data:video/mp4;junk;base64,${PNG}` },
  }, {}],
]]);
for (const [file, source, rows] of edges) {
  const cases = [];
  for (const [name, input, script, options] of rows) cases.push(await evalCase(source, name, input, script, options));
  await emit("eval", "edge-" + file, { description: `Edge semantics: ${file}`, source, options: { model: "mock", escalationModel: "mock", provider: "mock" }, cases });
}

console.log(`Wrote ${written.length} fixtures:\n  ${written.join("\n  ")}`);
