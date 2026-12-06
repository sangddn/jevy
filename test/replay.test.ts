import { expect, test } from "vitest";
import { diffFlows, mockAdapter, runFlow, tuneThresholds, type ExecutionTrace } from "../src/index.js";
import { checked, choice, simple } from "./support.js";

const cases = [{ id: "A", input: { x: "a" } }, { id: "B", input: { x: "b" } }];
const defaultAdapter = () => mockAdapter({ judge: { choose: { result: choice("left") } } });
const before = checked(simple);
const outputKey = (output: unknown) => (output as { value: string }).value;

test("route edits are free, preserve hashes, and identify the first changed edge", async () => {
  const baseline = Object.fromEntries(await Promise.all(cases.map(async ({ id, input }) =>
    [id, (await runFlow(before, input, { adapter: defaultAdapter() })).trace])));
  const after = checked(simple.replace('left -> return { value: "left" }', "left -> changed")
    + 'leaf changed { return { value: "changed" } }');
  const adapter = mockAdapter({});
  const result = await diffFlows({ before, after, cases, baseline, adapter, key: outputKey });
  expect(result).toEqual({
    transitions: { "left→changed": 2 },
    changed: cases.map(({ id }) => ({ id, before: { value: "left" }, after: { value: "changed" }, divergedAt: "choose" })),
    escalationRate: { before: 0, after: 0 }, liveCalls: 0, costUsd: { before: 0.000042, after: 0 },
  });
  expect(adapter.calls).toHaveLength(0);
});

test("a prompt edit makes one live call per case that reaches it and no call on bypass", async () => {
  const withGuard = simple.replace("start -> choose",
    'start -> skip\nguard skip { when input.x == "a" -> return { value: "bypassed" } else -> choose }');
  const before = checked(withGuard), after = checked(withGuard.replace("Pick a lane.", "Choose a lane."));
  const baseline = Object.fromEntries(await Promise.all(cases.map(async ({ id, input }) =>
    [id, (await runFlow(before, input, { adapter: defaultAdapter() })).trace])));
  const adapter = mockAdapter({ usage: {}, judge: { choose: { result: choice("right") } } });
  const result = await diffFlows({ before, after, cases, baseline, adapter, key: outputKey });
  expect(result.liveCalls).toBe(1);
  expect(result.transitions).toEqual({ "bypassed→bypassed": 1, "left→right": 1 });
  expect(result.changed).toMatchObject([{ id: "B", divergedAt: "choose" }]);
  expect(result.costUsd).toEqual({ before: 0.000021, after: null });
  expect(adapter.calls[0].state).toEqual({ x: "b" });
});

const thresholdFlow = (threshold: number) => simple
  .replace('1.14" }', '1.14" escalate_model: "openai/gpt-6-luna" }')
  .replace('right: "Right" } }', `right: "Right" } min_confidence: ${threshold} }`)
  .replace("  on error", "  on uncertain -> refine\n  on error")
  + 'escalate refine { state: [input.x] ask: "Try again." returns: output on error -> return { value: "unknown" } }';

test("a threshold that would newly escalate yields unknown, not a guessed output", async () => {
  const flow = checked(thresholdFlow(0.5));
  const input = { x: "a" };
  const { trace } = await runFlow(flow, input, { adapter: mockAdapter({ judge: { choose: { result: choice("left", 0.6) } } }) });
  const report = tuneThresholds({ flow,
    cases: [{ id: "one", input, expected: { value: "left" } }],
    traces: { one: JSON.parse(JSON.stringify(trace)) }, confidenceGrid: [0.5, 0.8],
  });
  expect(report.sweeps[0]).toMatchObject({
    parameter: "minConfidence", points: [
      { threshold: 0.5, decided: 1, correct: 1, escalated: 0, unknown: 0, accuracyOnDecided: 1, escalationRate: 0 },
      { threshold: 0.8, decided: 0, correct: 0, escalated: 1, unknown: 1, accuracyOnDecided: null, escalationRate: 1 },
    ],
    pareto: [{ threshold: 0.5 }],
  });
});

test("Pareto retains two trade-offs and drops the equally accurate, more escalatory third", async () => {
  const flow = checked(thresholdFlow(0.95));
  const observations = [
    { id: "A", value: "left", confidence: 0.55, expected: { value: "right" } },
    { id: "B", value: "right", confidence: 0.75, expected: { value: "right" } },
    { id: "C", value: "left", confidence: 0.90, expected: { value: "left" } },
  ];
  const traces: Record<string, ExecutionTrace> = {};
  for (const row of observations) {
    const adapter = mockAdapter({ judge: { choose: { result: choice(row.value, row.confidence) } },
      escalate: { refine: row.expected } });
    traces[row.id] = (await runFlow(flow, { x: row.id }, { adapter })).trace;
  }
  const report = tuneThresholds({
    flow, traces, confidenceGrid: [0.5, 0.65, 0.8],
    cases: observations.map(row => ({ id: row.id, input: { x: row.id }, expected: row.expected })),
  });
  expect(report.sweeps[0].points.map(({ correct, escalated, unknown }) => [correct, escalated, unknown]))
    .toEqual([[2, 0, 0], [3, 1, 0], [3, 2, 0]]);
  expect(report.sweeps[0].pareto.map(point => point.threshold)).toEqual([0.5, 0.65]);
});

test("threshold replay can recover an observed label that a previous default replaced", async () => {
  const flow = checked(simple.replace('right: "Right" } }', "right: \"Right\" } min_confidence: 0.8 default: right }"));
  const input = { x: "a" };
  const { trace, output } = await runFlow(flow, input, { adapter: mockAdapter({ judge: { choose: { result: choice("left", 0.65) } } }) });
  expect(output).toEqual({ value: "right" });
  const report = tuneThresholds({ flow, cases: [{ id: "one", input, expected: { value: "left" } }],
    traces: { one: trace }, confidenceGrid: [0.6, 0.8] });
  expect(report.sweeps[0].points.map(({ correct }) => correct)).toEqual([1, 0]);
});

test("identical wire requests at distinct nodes retain their own baseline observations", async () => {
  const source = simple.replace('left -> return { value: "left" }', "left -> next")
    + simple.slice(simple.indexOf("judge choose")).replace("judge choose", "judge next");
  const flow = checked(source), input = { x: "a" };
  const baseline = (await runFlow(flow, input, { adapter: mockAdapter({ judge: {
    choose: { result: choice("left") }, next: { result: choice("right") },
  } }) })).trace;
  const result = await diffFlows({ before: flow, after: flow, cases: [{ id: "one", input }],
    baseline: { one: baseline }, adapter: mockAdapter({}), key: outputKey });
  expect(result).toMatchObject({ liveCalls: 0, changed: [], transitions: { "right→right": 1 } });
});

test("replays an escalation's validated answer when only host composition changes", async () => {
  const source = thresholdFlow(0.9).replace("returns: output on error",
    'returns: output then -> return { value: answer.value } on error');
  const afterSource = source.replace("then -> return { value: answer.value }", 'then -> return { value: "host override" }');
  const before = checked(source), after = checked(afterSource);
  const input = { x: "a" };
  const original = await runFlow(before, input, { adapter: mockAdapter({
    judge: { choose: { result: choice("left", 0.5) } }, escalate: { refine: { value: "escalated" } },
  }) });
  const result = await diffFlows({ before, after, cases: [{ id: "one", input }],
    baseline: { one: original.trace }, adapter: mockAdapter({}), key: outputKey });
  expect(result).toMatchObject({ liveCalls: 0, costUsd: { after: 0 }, escalationRate: { before: 1, after: 1 },
    transitions: { "escalated→host override": 1 }, changed: [{ id: "one", divergedAt: "refine" }],
  });
});

test("changing the runtime provider invalidates replay even with identical state and model IDs", async () => {
  const input = { x: "one" };
  const baselineAdapter = defaultAdapter();
  const { trace } = await runFlow(before, input, { adapter: baselineAdapter });
  const replacement = mockAdapter({ judge: { choose: { result: choice("right") } } });
  const result = await diffFlows({ before, after: before, cases: [{ id: "one", input }],
    baseline: { one: trace }, adapter: { ...replacement, provider: "other-provider" }, key: outputKey });
  expect(result).toMatchObject({ liveCalls: 1, transitions: { "left→right": 1 } });
});

test("reordering choice options invalidates replay because equal probabilities use declaration order", async () => {
  const input = { x: "one" };
  const adapter = mockAdapter({ judge: { choose: { result: choice("left", 0) } } });
  const { trace } = await runFlow(before, input, { adapter });
  const after = checked(simple.replace('left: "Left" right: "Right"', 'right: "Right" left: "Left"'));
  const result = await diffFlows({ before, after, cases: [{ id: "one", input }],
    baseline: { one: trace }, adapter, key: outputKey });
  expect(result).toMatchObject({ liveCalls: 1, transitions: { "left→right": 1 } });
});
