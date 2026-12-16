import { expect, test } from "vitest";
import { checkFlow, formatDiagnostic, parseFlow } from "../src/index.js";
import { lex } from "../src/lexer.js";
import { examples, header, simple } from "./support.js";

test.each(examples)("parses $name with a model-free header", ({ name, source }) => {
  const parsed = parseFlow(source);
  expect(parsed.name).toBe(name);
  expect(parsed.version).toBe(name === "CompletionGate" ? "0.4.0" : name === "ClaimReview" ? "0.3.0" : "0.2.0");
  expect(parsed.header.map(entry => entry.name)).not.toContain("model");
});

test("output declares a record block or any type expression", () => {
  const block = parseFlow(simple).output;
  expect(block).toMatchObject({ kind: "record", fields: [{ name: "value", type: { kind: "string" } }],
    span: { line: 3, col: 8, endLine: 3, endCol: 25 } });
  expect(block.kind === "record" && block.fields[0]).not.toHaveProperty("sensitive");
  const scalar = parseFlow(simple.replace("output { value: string }", 'output: "a" | "b"')).output;
  expect(scalar).toMatchObject({ kind: "union", members: [{ kind: "literal", value: "a" }, { kind: "literal", value: "b" }] });
  expect(parseFlow(simple.replace("output { value: string }", "output: boolean")).output).toMatchObject({ kind: "boolean" });
  expect(parseFlow(simple.replace("output { value: string }", "output: { value: string }")).output).toMatchObject({ kind: "record" });
});

test("@sensitive is no longer syntax", () => {
  const { diagnostics } = checkFlow(simple.replace("x: string", "x: string @sensitive"));
  expect(diagnostics).toEqual([{ code: "JY001", severity: "error", message: 'Unexpected character "@"',
    span: { line: 2, col: 19, endLine: 2, endCol: 20 } }]);
  expect(checkFlow(simple.replace("output { value: string }", "output string")).diagnostics)
    .toMatchObject([{ code: "JY002", message: 'Expected ":" or "{", found "string"' }]);
});

test("dedents block strings and preserves interior line breaks and relative indentation", () => {
  const source = simple.replace('"Pick a lane."', '"""\r\n    First\r\n      nested\r\n\r\n    Last\r\n  """');
  const node = parseFlow(source).nodes[0];
  if (node.kind !== "judge") throw new Error("Expected judge");
  expect(node.questions[0].ask.value).toBe("First\n  nested\n\nLast");
});

test("supports optional and trailing commas with contextual field, question, and option names", () => {
  const source = `flow Context 1.0.0 { model: "typesafe/jev-1.14", }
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
}`;
  expect(checkFlow(source).diagnostics).toEqual([]);
});

test("distinguishes version and number tokens with exact exclusive end positions", () => {
  expect([...lex("1.2.3 4.05\n  word")]).toEqual([
    { kind: "VERSION", text: "1.2.3", span: { line: 1, col: 1, endLine: 1, endCol: 6 } },
    { kind: "NUMBER", text: "4.05", span: { line: 1, col: 7, endLine: 1, endCol: 11 } },
    { kind: "IDENT", text: "word", span: { line: 2, col: 3, endLine: 2, endCol: 7 } },
    { kind: "EOF", text: "", span: { line: 2, col: 7, endLine: 2, endCol: 7 } },
  ]);
});

test("parses not in separately from adjacent not-prefixed list members", () => {
  const tree = parseFlow(`${header}
input { x: string flag: boolean }
output { ok: boolean }
start -> first
guard first {
  when input.x not in ["x" "y",] -> return { ok: true }
  else -> return { ok: true in [input.flag not input.flag] }
}`);
  const node = tree.nodes[0];
  if (node.kind !== "guard") throw new Error("Expected guard");
  expect(node.arms[0].test).toMatchObject({ kind: "binary", op: "not in" });
  expect(node.arms[1].target).toMatchObject({ expr: { fields: [{ value: {
    kind: "binary", op: "in", right: { kind: "array", items: [{ kind: "field" }, { kind: "not" }] },
  } }] } });
});

test("decodes literal escapes without interpolation", () => {
  const [token] = [...lex(String.raw`"A\n\t\"\\\u{1F680}"`)];
  expect(token.text).toBe('A\n\t"\\🚀');
});

test.each([
  ["bad character", "$", "JY001", 5],
  ["unclosed string", '"what', "JY001", 5],
  ["unclosed block", '"""what', "JY001", 5],
  ["bad escape", '"\\q"', "JY001", 5],
  ["unknown header prop", 'wat: "a"', "JY002", 5],
  ["missing colon", 'model "a"', "JY002", 11],
  ["nonliteral model", 'model: input.x', "JY002", 12],
])("reports only the first diagnostic for %s", (_name, token, code, col) => {
  const source = `flow X 1.0.0 {\n    ${token}\n}`;
  const { diagnostics } = checkFlow(source);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ code, span: { line: 2, col } });
  expect(formatDiagnostic(diagnostics[0], source).split("\n")[2].indexOf("^")).toBe(col - 1);
});
