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

test("migrating an escalation between a { value } record and a scalar invalidates replay in both directions", async () => {
  const recordSource = [
    'flow RecordEsc 0.2.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" }',
    "input { x: string }",
    "output { value: string }",
    "start -> refine",
    'escalate refine { state: [input.x] ask: "Decide." returns: output on error -> return { value: "err" } }',
  ].join("\n");
  const scalarSource = [
    'flow ScalarEsc 0.2.0 { model: "typesafe/jev-1.14" escalate_model: "openai/gpt-6-luna" }',
    "input { x: string }",
    "output: string",
    "start -> refine",
    'escalate refine { state: [input.x] ask: "Decide." returns: output on error -> return "err" }',
  ].join("\n");
  const recordFlow = checked(recordSource);
  const scalarFlow = checked(scalarSource);
  const input = { x: "a" };

  const recordRun = await runFlow(recordFlow, input, { adapter: mockAdapter({ escalate: { refine: { value: "ok" } } }) });
  const toScalarAdapter = mockAdapter({ escalate: { refine: { value: "ok" } } });
  const toScalar = await diffFlows({
    before: recordFlow, after: scalarFlow, cases: [{ id: "one", input }],
    baseline: { one: recordRun.trace }, adapter: toScalarAdapter,
  });
  expect(toScalar.liveCalls).toBe(1);
  expect(toScalar.changed).toEqual([{ id: "one", before: { value: "ok" }, after: "ok", divergedAt: "refine" }]);

  const scalarRun = await runFlow(scalarFlow, input, { adapter: mockAdapter({ escalate: { refine: { value: "ok" } } }) });
  const toRecordAdapter = mockAdapter({ escalate: { refine: { value: "ok" } } });
  const toRecord = await diffFlows({
    before: scalarFlow, after: recordFlow, cases: [{ id: "one", input }],
    baseline: { one: scalarRun.trace }, adapter: toRecordAdapter,
  });
  expect(toRecord.liveCalls).toBe(1);
  expect(toRecord.changed).toEqual([{ id: "one", before: "ok", after: { value: "ok" }, divergedAt: "refine" }]);
});

test("diffFlows rejects legacy v0.1 baselines with redacted return outputs", async () => {
  const input = { x: "a" };
  const { trace } = await runFlow(before, input, { adapter: defaultAdapter() });
  const legacyTrace = structuredClone(trace);
  const terminal = legacyTrace.steps.at(-1)!;
  if (terminal.kind === "return") {
    terminal.output = null;
    (terminal as { redacted?: boolean }).redacted = true;
  }
  await expect(diffFlows({
    before, after: before, cases: [{ id: "one", input }],
    baseline: { one: legacyTrace }, adapter: mockAdapter({}),
  })).rejects.toThrow(/redacted v0\.1 output/i);
});

test("retyping a { data, mimeType } record as image invalidates replay even though the state JSON is identical", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const flow = (shot: string) => checked(`flow Shot 0.3.0 { model: "typesafe/jev-1.14" }
input { shot: ${shot} }
output { value: string }
start -> look
judge look {
  state: [input.shot]
  ok: bool { ask: "Is it ok?" }
  on error -> return { value: "error" }
  route { when ok -> return { value: "yes" } else -> return { value: "no" } }
}`);
  const before = flow("{ data: string, mimeType: string }"), after = flow("image");
  const input = { shot: { data: PNG, mimeType: "image/png" } };
  const { trace } = await runFlow(before, input, { adapter: mockAdapter({ judge: { look: { ok: { type: "bool", p: 0.9 } } } }) });
  // Same runtime value, same projected state, same node spec: only the media refs differ.
  const sameState = mockAdapter({ judge: { look: { ok: { type: "bool", p: 0.9 } } } });
  await runFlow(after, input, { adapter: sameState });
  expect(sameState.calls[0].state).toEqual({ shot: input.shot });
  expect(sameState.calls[0].media).toEqual([{ kind: "image", path: ["shot"] }]);

  const adapter = mockAdapter({ judge: { look: { ok: { type: "bool", p: 0.1 } } } });
  const result = await diffFlows({ before, after, cases: [{ id: "one", input }], baseline: { one: trace }, adapter, key: outputKey });
  expect(result.liveCalls).toBe(1);
  expect(adapter.calls).toHaveLength(1);
  expect(adapter.calls[0].media).toEqual([{ kind: "image", path: ["shot"] }]);
  expect(result.transitions).toEqual({ "yes→no": 1 });

  const unchanged = mockAdapter({});
  expect((await diffFlows({ before, after: before, cases: [{ id: "one", input }], baseline: { one: trace }, adapter: unchanged })).liveCalls).toBe(0);
});
