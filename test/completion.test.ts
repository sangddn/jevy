import { expect, test } from "vitest";
import { AdapterError, checkFlow, compileFlow, jevy, mockAdapter, renderFlowSvg, runFlow,
  type JudgmentAdapter, type MockAnswer } from "../src/index.js";
import { bool, checked, choice, examples, header, simple } from "./support.js";

const completion = examples.find(x => x.file === "completion-gate")!;
const gate = checked(completion.source);
const { change, runs } = completion.input as { change: { head: string }; runs: { role: string; review: { head: string } }[] };
const [review, author] = runs;
const script = (a: number, b: MockAnswer) => mockAdapter({ judge: { independence: {
  different_family: bool(a), substantive: b,
} } });
const codes = (source: string) => checkFlow(source).diagnostics.map(d => d.code);

test("complete history, selected witness and data policy reach one call", async () => {
  const adapter = mockAdapter(completion.script);
  expect(gate.staticAnalysis).toMatchObject({ maxPredicateVisits: 16, maxTotalCalls: 1 });
  const { output } = await runFlow(gate, completion.input, { adapter });
  expect(output).toBe("pass");
  expect(adapter.calls).toMatchObject([{ dataCollection: "deny",
    state: { history: runs, report: expect.stringContaining("outbox") } }]);
  expect(renderFlowSvg(gate, { input: completion.input })).toContain("outbox");
});

test.each([
  ["no linked change", { change: null }, "not_applicable"],
  ["empty", { runs: [] }, "rework"],
  ["missing authorship", { runs: [review] }, "needs_human"],
  ["same actor at the end", { runs: [review, author, { ...review, role: "author" }] }, "rework"],
  ["newest stale", { runs: [{ ...review, review: { ...review.review, head: "old" } }, review, author] }, "rework"],
  ["no details on newest", { runs: [{ ...review, review: null }, review, author] }, "rework"],
] as const)("%s blocks model traffic", async (_, patch, expected) => {
  const adapter = mockAdapter({});
  const result = await runFlow(gate, { ...completion.input, ...patch }, { adapter });
  expect(result.output).toBe(expected);
  expect(adapter.calls).toHaveLength(0);
});

test("oversize input fails before a first-row match or even a local exit", async () => {
  const adapter = mockAdapter({});
  const input = { change: null, runs: [...runs, author, author, author] };
  await expect(runFlow(gate, input, { adapter })).rejects.toMatchObject({ name: "FlowInputError", issues: [{ path: "$.runs" }] });
  await expect(jevy(completion.source, completion.input, { adapter, policy: { maxScanItems: 1 } }))
    .rejects.toMatchObject({ name: "FlowInputError" });
  expect(adapter.calls).toHaveLength(0);
});

test("max visits use the longer branch and count state, selectors and inline returns", () => {
  const flow = `flow B 1.0.0 {}
input { flags: boolean[], local: boolean }
output: boolean
let flag = first(input.flags, b => b)
start -> split
guard split { when input.local -> local else -> ask }
leaf local { return any(input.flags, b => b) }
judge ask {
  state: { one: any(input.flags, b => b) }
  yes: bool { ask: "Yes?" }
  on error -> return false
  route { when yes -> return any(input.flags, b => not b) else -> return false }
}`;
  expect(codes(flow)).toContain("JY405");
  expect(checkFlow(flow, { maxScanItems: 7 }).analysis?.maxPredicateVisits).toBe(21);
  const capped = flow.replace("1.0.0 {}", "1.0.0 { max_scan_items: 3 }");
  expect(checkFlow(capped, { maxScanItems: 7 }).analysis?.maxPredicateVisits).toBe(9);
  expect(codes(capped.replace("b => b)", "b => any(input.flags, c => c))"))).toContain("JY202");
  expect(codes(capped.replace("b => b)", "b => b in input.flags)"))).toContain("JY202");
  expect(codes(capped.replace("b => b)", "b => flag)"))).toContain("JY201");
});

test("joins include parallel, error, and uncertainty edges without leaking branch proofs", () => {
  const flow = `flow G 1.0.0 {}
input { info: { note: string }?, flag: boolean }
output: string
start -> gate
leaf ok { return input.info.note }
guard gate { when not (null != input.info) -> return "none" else -> ask }
judge ask {
  state: [input.flag]
  q: bool { ask: "Check?" min_confidence: 0.5 }
  on uncertain -> ok
  on error -> ok
  route { when q -> ok else -> ok }
}`;
  expect(codes(flow)).toEqual([]);
  expect(codes(flow.replace('-> return "none"', "-> ok"))).toContain("JY203");
  expect(codes(flow.replace("not (null != input.info)", "input.flag")
    .replace("when q -> ok else -> ok", 'when input.info != null and q -> ok else -> return "none"'))).toContain("JY203");
  expect(codes(flow.replace("not (null != input.info)", "input.info == null and input.flag"))).toContain("JY203");
});

test("projection mutation in either adapter cannot invalidate downstream proofs or trace values", async () => {
  const source = `flow Isolation 1.0.0 {}
input { rec: { detail: { value: string }? }? }
output: string
start -> guard_input
guard guard_input { when input.rec == null or input.rec.detail == null -> return "empty" else -> ask }
judge ask {
  state: [input.rec]
  ok: bool { ask: "Done?" }
  on error -> return "error"
  route { when ok -> refine else -> return "error" }
}
escalate refine {
  state: [input.rec]
  ask: "Review."
  returns: string
  then -> done
  on error -> return "error"
}
leaf done { return input.rec.detail.value }`;
  const input = { rec: { detail: { value: "safe" } } };
  const mock = mockAdapter({ judge: { ask: { ok: bool(1) } }, escalate: { refine: { value: "ok" } } });
  const corrupt = (state: Record<string, unknown>) => { (state.rec as { detail: null }).detail = null; };
  const adapter: JudgmentAdapter = {
    async judge(req) { if (typeof req.state !== "string") corrupt(req.state); return mock.judge(req); },
    async escalate(req) { corrupt(req.state); return mock.escalate!(req); },
  };
  const { output, trace } = await jevy(source, input, { adapter, includeState: true });
  expect(output).toBe("safe");
  expect(input.rec.detail.value).toBe("safe");
  for (const step of trace.steps.filter(s => s.kind === "judge" || s.kind === "escalate"))
    expect(step.projection[0].value).toEqual(input.rec);
});

test.each([
  [0.01, bool(0.5), "rework", "when 1"],
  [0.5, bool(0.01), "needs_human", "on uncertain"],
  [0.99, bool(0.5), "needs_human", "on uncertain"],
  [0.99, bool(0.01), "rework", "when 2"],
  [0.01, { type: "refusal" }, "needs_human", "on error"],
] as const)("ordered route %s / %j → %s", async (a, b, expected, branch) => {
  const { output, trace } = await runFlow(gate, { change, runs }, { adapter: script(a, b) });
  expect(output).toBe(expected);
  expect(trace.steps[1]).toMatchObject({ matchedBranch: branch });
});

test("legacy handler still preempts the early failure and cancellation always aborts", async () => {
  const legacy = completion.source.replace('    on uncertain -> return "needs_human"', "")
    .replace("  on error", '  on uncertain -> return "needs_human"\n  on error');
  expect((await jevy(legacy, completion.input, { adapter: script(0.01, bool(0.51)) })).output).toBe("needs_human");
  await expect(runFlow(gate, completion.input, { adapter: mockAdapter({ judge: { independence: new AdapterError("aborted") } }) }))
    .rejects.toMatchObject({ code: "aborted" });
});

const capped = simple.replace(header, "flow Capped 1.0.0 { max_cost_usd: 1 }");
test("a priced route is stable through execution and explicit DSL pins retain priority", async () => {
  const result = compileFlow(capped, { model: "gpt-6-luna" });
  if (!result.ok) throw new Error("priced model must compile");
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  await expect(runFlow(result.flow, { x: "a" }, { adapter, model: "gemini-decision-1" }))
    .rejects.toMatchObject({ code: "model_mismatch", nodeId: "choose" });
  expect(adapter.calls).toHaveLength(0);
  await runFlow(result.flow, { x: "a" }, { adapter });
  await jevy(simple, { x: "a" }, { adapter, policy: { maxCostUsd: 1 }, model: "gpt-6-luna" });
  expect(adapter.calls.map(c => c.model)).toEqual(["gpt-6-luna", "typesafe/jev-1.14"]);
});

test("an unpriced adapter default or a conflicting receipt fails closed", async () => {
  const mock = mockAdapter({ judge: { choose: { result: choice("left") } } });
  await expect(jevy(capped, { x: "a" }, { adapter: { ...mock, defaultModel: "unpriced" } }))
    .rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: "JY403" })] });
  expect(mock.calls).toHaveLength(0);
  const adapter: JudgmentAdapter = {
    async judge(req) { return { ...await mock.judge(req), model: "wrong" }; },
  };
  await expect(jevy(capped, { x: "a" }, { adapter })).rejects.toMatchObject({ code: "model_mismatch" });
});
