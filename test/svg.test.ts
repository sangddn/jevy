import { expect, test } from "vitest";
import { mockAdapter, renderFlowSvg, runFlow } from "../src/index.js";
import { checked, examples } from "./support.js";

// Geometry of drawn elements; <defs> filters use percentages on purpose.
const numbers = (svg: string) => [...svg.replace(/<defs>[\s\S]*<\/defs>/, "").matchAll(/ (?:x|y|width|height|x1|y1|x2|y2|cx|cy)="([^"]*)"/g)].map(m => m[1]);

test.each(examples)("$name renders statically and as a traced run in both layouts", async example => {
  const flow = checked(example.source);
  const { trace } = await runFlow(flow, example.input, { adapter: mockAdapter(example.script) });
  const exit = example.exit;
  for (const layout of ["wide", "tall"] as const) {
    const plain = renderFlowSvg(flow, { layout });
    const run = renderFlowSvg(flow, { input: example.input, trace, layout });
    for (const svg of [plain, run]) {
      expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 \d+ [\d.]+"/);
      expect(numbers(svg).every(value => Number.isFinite(Number(value)))).toBe(true);
      expect(svg).toContain("first match wins");
      expect(svg).not.toMatch(/undefined|NaN/);
    }
    // Only a run highlights the decided rule and its output.
    expect(plain).not.toContain('class="jv-pill"');
    expect(run).toContain('class="jv-pill"');
    expect(run).toContain(`→ ${exit}`);
    expect(run).toContain("#D6286E");
  }
});

test("a run shows what the model read and the local facts that bypassed it", async () => {
  const pager = examples.find(e => e.file === "pager-router")!;
  const flow = checked(pager.source);
  const { trace } = await runFlow(flow, pager.input, { adapter: mockAdapter(pager.script) });
  const svg = renderFlowSvg(flow, { input: pager.input, trace });
  expect(svg).toContain("input.alert");
  expect(svg).toContain("LOCAL");
  expect(svg).toContain("bypasses the model");
  expect(svg).toContain(">0.97<");
  expect(svg).toContain("deploy_age_min");
  expect(svg).toContain("&lt;=");
});

test("text is escaped", () => {
  const flow = checked(`flow Esc 0.1.0 { max_calls: 1 }
input { note: string  amount: number }
output { lane: "a<b" | "c&d" }
start -> rules
guard rules {
  when input.amount > 3 -> return { lane: "a<b" }
  else -> return { lane: "c&d" }
}`);
  const svg = renderFlowSvg(flow, { input: { note: "<script>", amount: 5 } });
  expect(svg).not.toContain("<script>");
  expect(svg).toContain("a&lt;b");
  expect(svg).toContain("c&amp;d");
});

test("scalar string returns label their exit without quotes", async () => {
  const flow = checked(`flow Scalar 0.2.0 { max_calls: 1 }
input { amount: number }
output: "approve" | "deny"
start -> rules
guard rules {
  when input.amount > 3 -> return "deny"
  else -> return "approve"
}`);
  for (const [amount, exit] of [[5, "deny"], [1, "approve"]] as const) {
    const { output, trace } = await runFlow(flow, { amount }, { adapter: mockAdapter({}) });
    expect(output).toBe(exit);
    const svg = renderFlowSvg(flow, { input: { amount }, trace });
    expect(svg).toContain(`→ ${exit}`);
    expect(svg).not.toContain("→ &quot;");
    expect(svg).not.toContain(">&quot;");
  }
});

test("empty and whitespace-only string returns keep quotes in SVG labels", () => {
  const flow = checked(`flow Blank 0.2.0 {}
input { blank: boolean }
output: "" | " "
start -> rules
guard rules {
  when input.blank -> return ""
  else -> return " "
}`);
  const svg = renderFlowSvg(flow);
  expect(svg).toContain("→ </tspan>&quot;&quot;");
  expect(svg).toContain("→ </tspan>&quot; &quot;");
});

test("idPrefix scopes all SVG element IDs and references while preserving default IDs when omitted", () => {
  const flow = checked(examples[0].source);
  const extractIds = (svg: string) => [...svg.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  const extractUrlRefs = (svg: string) => [...svg.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]);

  const defaultSvg = renderFlowSvg(flow);
  expect(extractIds(defaultSvg)).toEqual(["jv-t", "jv-d", "jv-grid", "jv-fade", "jv-mask", "jv-lift"]);
  expect(defaultSvg).toContain('aria-labelledby="jv-t jv-d"');
  expect(new Set(extractUrlRefs(defaultSvg))).toEqual(new Set(["jv-fade", "jv-grid", "jv-mask", "jv-lift"]));

  const first = renderFlowSvg(flow, { idPrefix: "completion-gate" });
  const second = renderFlowSvg(flow, { idPrefix: "mail-clerk" });
  const firstIds = extractIds(first);
  const secondIds = extractIds(second);
  expect(firstIds).toEqual([
    "completion-gate-jv-t",
    "completion-gate-jv-d",
    "completion-gate-jv-grid",
    "completion-gate-jv-fade",
    "completion-gate-jv-mask",
    "completion-gate-jv-lift",
  ]);
  expect(first).toContain('aria-labelledby="completion-gate-jv-t completion-gate-jv-d"');
  expect(new Set(extractUrlRefs(first))).toEqual(new Set([
    "completion-gate-jv-fade",
    "completion-gate-jv-grid",
    "completion-gate-jv-mask",
    "completion-gate-jv-lift",
  ]));
  // Zero collisions between two inline SVGs on the same page.
  expect(firstIds.some(id => secondIds.includes(id))).toBe(false);
  expect(first).not.toMatch(/id="jv-/);
  expect(first).not.toMatch(/url\(#jv-/);

  // Unsafe characters in idPrefix are sanitized cleanly.
  const sanitized = renderFlowSvg(flow, { idPrefix: 'slot/1 "bad"' });
  expect(extractIds(sanitized)[0]).toBe("slot-1--bad--jv-t");
  expect(sanitized).toContain('aria-labelledby="slot-1--bad--jv-t slot-1--bad--jv-d"');
});
