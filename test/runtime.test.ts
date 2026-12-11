import { expect, test } from "vitest";
import { AdapterError, FlowCompileError, FlowExecutionError, FlowInputError, compileFlow, formatTrace, mockAdapter, openRouterAdapter, runFlow, jevy, type MockAnswer } from "../src/index.js";
import { choice, header, simple } from "./support.js";

const defaultRoute = simple.replace('right: "Right" } }', 'right: "Right" } default: right }')
  .replace(/match result \{[\s\S]*?\n  \}/, 'route { else -> return { value: "would be allowed" } }');
const escalationOnly = `${header}
input { x: string }
output { value: string }
start -> refine
escalate refine { state: [input.x] ask: "Try again." returns: output on error -> return { value: "fallback" } }`;

test.each([
  { branches: 'on uncertain -> return { value: "safe" }\n  on error -> return { value: "error" }', branch: "on error", value: "error" },
  { branches: 'on uncertain -> return { value: "safe" }', branch: "on uncertain", value: "safe" },
  { branches: "", branch: "no failure branch", value: undefined },
])("OpenRouter HTTP 401 with $branch never routes on a question default", async ({ branches, branch, value }) => {
  const source = defaultRoute.replace('on error -> return { value: "error" }', branches);
  const adapter = openRouterAdapter({ apiKey: "key", fetch: async () => new Response(null, { status: 401 }) });
  const run = jevy(source, { x: "a" }, { adapter });
  if (value === undefined) {
    await expect(run).rejects.toMatchObject({ name: FlowExecutionError.name, code: "http", nodeId: "choose" });
  } else {
    const { output, trace } = await run;
    expect(output).toEqual({ value });
    const step = trace.steps[0];
    expect(step).toMatchObject({ kind: "judge", matchedBranch: branch, failure: { code: "http", request: true } });
    expect(step.kind === "judge" && step.answers).toEqual({});
  }
});

test("a pre-aborted signal rejects without attempting the judge or taking on error", async () => {
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  await expect(jevy(defaultRoute, { x: "a" }, { adapter, signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ name: FlowExecutionError.name, code: "aborted", nodeId: "choose" });
  expect(adapter.calls).toHaveLength(0);
});

test("an abort during judging discards even a successful adapter response", async () => {
  const controller = new AbortController();
  const mock = mockAdapter({ judge: { choose: { result: choice("left") } } });
  const adapter = { ...mock, async judge(req: Parameters<typeof mock.judge>[0]) {
    const response = await mock.judge(req);
    controller.abort();
    return response;
  } };
  await expect(jevy(defaultRoute, { x: "a" }, { adapter, signal: controller.signal }))
    .rejects.toMatchObject({ name: FlowExecutionError.name, code: "aborted", nodeId: "choose" });
});

test("a pre-aborted escalation rejects instead of taking its fallback", async () => {
  const adapter = mockAdapter({ escalate: { refine: { value: "reviewed" } } });
  await expect(jevy(escalationOnly, { x: "a" }, { adapter, signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ name: FlowExecutionError.name, code: "aborted", nodeId: "refine" });
  expect(adapter.calls).toHaveLength(0);
});

test("a successful request can still use a question default for a missing answer", async () => {
  const source = simple.replace('right: "Right" } }', 'right: "Right" } default: right }')
    .replace(/^  on error.*\n/m, "");
  const { output, trace } = await jevy(source, { x: "a" }, { adapter: mockAdapter({ judge: { choose: {} } }) });
  expect(output).toEqual({ value: "right" });
  expect(trace.steps[0]).toMatchObject({ kind: "judge", answers: { result: { label: "right", defaulted: true } },
    failure: { code: "missing_answer" } });
});

test("failed judge falls back to on uncertain if on error is absent", async () => {
  const source = simple.replace('on error -> return { value: "error" }', 'on uncertain -> return { value: "safe" }');
  const result = await jevy(source, { x: "a" }, { adapter: mockAdapter({ judge: { choose: new AdapterError("timeout") } }) });
  expect(result.output).toEqual({ value: "safe" });
  expect(result.trace.steps[0]).toMatchObject({ failure: { code: "timeout" }, uncertainTriggered: true });
});

test("oversized UTF-8 state does not call the adapter or claim upstream cost", async () => {
  const source = simple.replace('1.14" }', '1.14" max_state_tokens: 8 }');
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  const result = await jevy(source, { x: "🚀🚀🚀🚀🚀🚀" }, { adapter });
  expect(result.output).toEqual({ value: "error" });
  expect(result.trace.steps[0]).toMatchObject({ failure: { code: "state_too_large" }, attempted: false });
  expect(result.trace).toMatchObject({ judgeCalls: 0, totalCostUsd: 0 });
  expect(adapter.calls).toHaveLength(0);
});

test("only the state allowlist reaches the model; local reads stay out of requests and projections", async () => {
  const source = simple.replace("x: string", "x: string = \"fallback\" token: string")
    .replace("start -> choose", 'start -> rules\nguard rules { when input.token == "" -> return { value: "deny" } else -> choose }')
    .replace('value: "left"', "value: lower(input.token)");
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  const token = "local-canary-not-on-wire";
  const result = await jevy(source, { token, extra: "extra-canary" }, { adapter, includeState: true });
  expect(result.output).toEqual({ value: token });
  expect(adapter.calls[0].state).toEqual({ x: "fallback" });
  expect(JSON.stringify(adapter.calls)).not.toContain(token);
  expect(result.trace.steps[1]).toMatchObject({ kind: "judge", projection: [{ name: "x", expression: "input.x", value: "fallback" }] });
  expect(result.trace.steps.at(-1)).toEqual({ kind: "return", nodeId: "choose", output: { value: token } });
});

test("scalar outputs run end to end and print in the trace", async () => {
  const source = simple.replace("output { value: string }", 'output: "left" | "right" | "error"')
    .replace(/return \{ value: ("\w+") \}/g, "return $1");
  const adapter = mockAdapter({ judge: { choose: { result: choice("right") } } });
  const { output, trace } = await jevy(source, { x: "a" }, { adapter });
  expect(output).toBe("right");
  expect(trace.steps.at(-1)).toEqual({ kind: "return", nodeId: "choose", output: "right" });
  expect(formatTrace(trace)).toContain('Exit  "right"');
  const failed = await jevy(source, { x: "a" }, { adapter: mockAdapter({ judge: { choose: new AdapterError("timeout") } }) });
  expect(failed.output).toBe("error");
});

test("required field validation happens before any adapter call", async () => {
  const adapter = mockAdapter({});
  await expect(jevy(simple, {}, { adapter })).rejects.toMatchObject({
    name: FlowInputError.name, issues: [{ path: "$.x", message: "Missing required field" }],
  });
  expect(adapter.calls).toHaveLength(0);
});

test("missing cost remains unknown even when a later escalation has a known cost", async () => {
  const source = simple.replace('  on error', '  on uncertain -> second_pass\n  on error')
    .replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.75 }')
    + 'escalate second_pass { state: [input.x] ask: "Try again." returns: output on error -> return { value: "fallback" } }';
  const judgment = mockAdapter({ usage: { inputTokens: 31 }, judge: { choose: { result: choice("left", 0.3) } } });
  const escalation = mockAdapter({ escalate: { second_pass: { value: "second pass" } } });
  const { trace, output } = await jevy(source, { x: "first" }, {
    adapter: judgment, escalation: { provider: "local", defaultModel: "chat-fixture", escalate: escalation.escalate! },
  });
  expect(output).toEqual({ value: "second pass" });
  expect(trace.totalCostUsd).toBeNull();
  expect(trace.steps[0]).toMatchObject({ kind: "judge", inputTokens: 31, costUsd: null });
  expect(trace.steps[1]).toMatchObject({ kind: "escalate", model: "chat-fixture", costUsd: 0.000021 });
});

test("an adapter with no escalation capability takes on error without claiming a call", async () => {
  const { judge } = mockAdapter({});
  const run = await jevy(escalationOnly, { x: "a" }, { adapter: { judge } });
  expect(run.output).toEqual({ value: "fallback" });
  expect(run.trace).toMatchObject({ escalateCalls: 0, totalCostUsd: 0,
    steps: [{ kind: "escalate", errorCode: "unsupported", attempted: false }, { kind: "return" }] });
});

test("an explicit default handles low confidence, but does not hide a refusal when an error path exists", async () => {
  const source = simple.replace('right: "Right" } }', 'right: "Right" } min_confidence: 0.8 default: right }');
  const run = (result: MockAnswer) =>
    jevy(source, { x: "a" }, { adapter: mockAdapter({ judge: { choose: { result } } }) });
  const uncertain = await run(choice("left", 0.3));
  expect(uncertain.output).toEqual({ value: "right" });
  expect(uncertain.trace.steps[0]).toMatchObject({ answers: { result: {
    label: "right", observedLabel: "left", defaulted: true,
  } } });
  const refused = await run({ type: "refusal" });
  expect(refused.output).toEqual({ value: "error" });
  expect(refused.trace.steps[0]).toMatchObject({ failure: { code: "refusal", details: { result: "refusal" } } });
});

test("host policy is enforced even when source was previously cached", async () => {
  const source = simple.replace(header, header.replace(" }", " data_collection: allow }"));
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  await jevy(source, { x: "a" }, { adapter });
  await expect(jevy(source, { x: "a" }, { adapter, policy: { requireZeroRetention: true } })).rejects.toBeInstanceOf(FlowCompileError);
  expect(adapter.calls).toHaveLength(1);
});

test("pure built-ins support bounded computations with no adapter call", async () => {
  const source = `${header}
input { title: string words: string[] }
output { value: string }
start -> local
guard local {
  when len(input.words) > 0 and contains(lower(input.title), "today")
    and ends_with(input.title, "!") and any_in(input.words, ["urgent" "task"])
    and any_in([{ k: "x" }], [{ k: "x" }])
      -> return { value: "urgent" }
  else -> return { value: "other" }
}`;
  const adapter = mockAdapter({});
  const result = await jevy(source, { title: "Finish Today!", words: ["task"] }, { adapter });
  expect(result.output).toEqual({ value: "urgent" });
  expect(adapter.calls).toHaveLength(0);
});

test("estimate-only model does not bind a request and runtime binding respects DSL precedence", async () => {
  const free = simple.replace(header, "flow Test 0.1.0 {}");
  const adapter = mockAdapter({ judge: { choose: { result: choice("left") } } });
  const run = async (source: string, model?: string) => {
    const compiled = compileFlow(source, { model: "gemini-decision-1" });
    if (!compiled.ok) throw new Error("Expected a compiled flow");
    return runFlow(compiled.flow, { x: "a" }, { adapter, model });
  };
  await run(free);
  await run(free, "runtime-model");
  await run(simple, "runtime-model");
  await run(simple.replace("judge choose {", 'judge choose { model: "gpt-6-luna"'), "runtime-model");
  expect(adapter.calls.map(call => call.model)).toEqual(["mock", "runtime-model", "typesafe/jev-1.14", "gpt-6-luna"]);
});

test("runtime falls back to Date.now() when globalThis.performance is unavailable", async () => {
  const source = `${header}
input { flag: boolean  x: string }
output { value: string }
start -> gate
guard gate {
  when input.flag -> return { value: "fast" }
  else -> choose
}
judge choose {
  state: [input.x]
  result: choice { ask: "Pick a lane." options { left: "Left" right: "Right" } }
  on error -> return { value: "error" }
  match result {
    left -> return { value: "left" }
    right -> return { value: "right" }
  }
}`;
  const compiled = compileFlow(source);
  if (!compiled.ok) throw new Error("Expected a compiled flow");
  const original = Object.getOwnPropertyDescriptor(globalThis, "performance");
  for (const stub of [undefined, {}]) {
    Object.defineProperty(globalThis, "performance", { value: stub, configurable: true, writable: true });
    try {
      const { output, trace } = await runFlow(compiled.flow, { flag: false, x: "hello" }, {
        adapter: mockAdapter({ judge: { choose: { result: choice("left") } } }),
      });
      expect(output).toEqual({ value: "left" });
      expect(Number.isFinite(trace.totalLatencyMs) && trace.totalLatencyMs >= 0).toBe(true);
      const guardStep = trace.steps[0];
      const judgeStep = trace.steps[1];
      expect(guardStep.kind === "guard" && Number.isFinite(guardStep.latencyMs) && guardStep.latencyMs >= 0).toBe(true);
      expect(judgeStep.kind === "judge" && Number.isFinite(judgeStep.latencyMs) && judgeStep.latencyMs >= 0).toBe(true);
    } finally {
      if (original) Object.defineProperty(globalThis, "performance", original);
      else delete (globalThis as Record<string, unknown>).performance;
    }
  }
});
