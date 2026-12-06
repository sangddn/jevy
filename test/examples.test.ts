import { expect, test } from "vitest";
import { AdapterError, formatTrace, mockAdapter, runFlow, toMermaid, type MockAnswer } from "../src/index.js";
import { bool, checked, examples } from "./support.js";

const [support, inbox, pr, pager] = examples;
const supportFlow = checked(support.source), inboxFlow = checked(inbox.source), prFlow = checked(pr.source);
const pagerFlow = checked(pager.source);

test.each(examples)("$name runs against its public fixture and renders its flowchart", async example => {
  const flow = checked(example.source);
  const { output, trace } = await runFlow(flow, example.input, { adapter: mockAdapter(example.script) });
  expect(output).toEqual(example.exit);
  expect(trace.judgeCalls).toBe(1);
  expect(toMermaid(flow)).toMatchSnapshot();
  const text = formatTrace(trace);
  expect(text).toContain(`Exit  ${JSON.stringify(example.exit)}`);
  expect(text).toContain("← decided");
  expect(text).toContain("usage.cost $0.000021");
});

const refusal = { type: "refusal" } as const;
const supportAnswers = support.script.judge!.ticket as Record<string, MockAnswer>;

test.each([
  ["fraud wins even if another signal is uncertain", {}, { unauthorized: bool(0.97), wants_refund: bool(0.52) }, "fraud_team"],
  ["explicit handoff", {}, { wants_person: bool(0.98) }, "hand_to_person"],
  ["formal legal threat", {}, { legal_threat: bool(0.95) }, "hand_to_person"],
  ["refund at the cap", { charge_cents: 2500 }, {}, "instant_refund"],
  ["refund just above the cap", { charge_cents: 2501 }, {}, "refunds_review"],
  ["eligible with amount unknown", { charge_cents: null }, {}, "refunds_review"],
  ["cannot refund without eligibility", { refund_eligible: false }, {}, "answer_and_continue"],
  ["retention requires openness and an active subscription", { active_subscription: true },
    { wants_refund: bool(0.04), wants_cancel: bool(0.92), open_to_offer: bool(0.95) }, "retention_offer"],
  ["ambiguous request", {}, { wants_refund: bool(0.55) }, "hand_to_person"],
  ["refusal", {}, { wants_refund: refusal }, "hand_to_person"],
] as const)("support handles %s", async (_name, input, overrides, lane) => {
  const adapter = mockAdapter({ judge: { ticket: { ...supportAnswers, ...overrides } } });
  expect((await runFlow(supportFlow, { ...support.input, ...input }, { adapter })).output).toEqual({ lane });
});

test.each([
  ["direct VIP", { vip_sender: true }, "interrupt"],
  ["automated broadcast", { sender: "NO-REPLY@example.test", automated: true, recipient_is_direct: false }, "archive"],
] as const)("inbox guards bypass the model for %s", async (_name, input, lane) => {
  const adapter = mockAdapter({});
  const { output, trace } = await runFlow(inboxFlow, { ...inbox.input, ...input }, { adapter });
  expect(output).toEqual({ lane });
  expect(trace.judgeCalls).toBe(0);
});

test.each([
  ["routine action", { 0: 0.9, 1: 0.09, 2: 0.01 }, 0.9, "digest"],
  ["no time pressure or action", { 0: 0.9, 1: 0.09, 2: 0.01 }, 0.1, "archive"],
  ["ambiguous urgency", { 0: 0.05, 1: 0.49, 2: 0.46 }, 0.95, "review"],
] as const)("inbox routes %s", async (_name, probabilities, action, lane) => {
  const adapter = mockAdapter({ judge: { classify_message: {
    urgency: { type: "score", probabilities }, action_needed: bool(action), reply_expected: bool(0.04),
  } } });
  expect((await runFlow(inboxFlow, inbox.input, { adapter })).output).toEqual({ lane });
});

test.each([
  ["auth change", { touches_auth: true }, "security_review"],
  ["protected path", { changed_paths: ["security/policy.yml"] }, "security_review"],
  ["migration", { has_migration: true }, "human_review"],
  ["large change", { lines_changed: 401 }, "human_review"],
] as const)("PR guard handles %s without a model", async (_name, input, lane) => {
  const adapter = mockAdapter({});
  const { output, trace } = await runFlow(prFlow, { ...pr.input, ...input }, { adapter });
  expect(output).toEqual({ lane });
  expect(trace.judgeCalls).toBe(0);
});

test.each([
  ["breaking change", 0.97, { adequate: 0.95, missing: 0.05 }, 28, "request_changes"],
  ["missing tests", 0.02, { adequate: 0.08, missing: 0.92 }, 28, "request_changes"],
  ["too large for automatic approval", 0.02, { adequate: 0.95, missing: 0.05 }, 61, "human_review"],
  ["uncertain coverage", 0.02, { adequate: 0.58, missing: 0.42 }, 28, "human_review"],
] as const)("PR judgment handles %s", async (_name, p, probabilities, lines_changed, lane) => {
  const adapter = mockAdapter({ judge: { evaluate_change: {
    breaking_risk: bool(p), test_adequacy: { type: "choice", probabilities },
  } } });
  expect((await runFlow(prFlow, { ...pr.input, lines_changed }, { adapter })).output).toEqual({ lane });
});

test("execution failure on a normal PR takes the dedicated human-review path", async () => {
  const adapter = mockAdapter({ judge: { evaluate_change: new AdapterError("network") } });
  const { output, trace } = await runFlow(prFlow, pr.input, { adapter });
  expect(output).toEqual({ lane: "human_review" });
  expect(trace.steps[1]).toMatchObject({ matchedBranch: "on error", failure: { code: "network" } });
});

test("trace lists evaluated rules in order, highlights the one taken, and optionally includes projected values", async () => {
  const { trace } = await runFlow(inboxFlow, inbox.input, { adapter: mockAdapter(inbox.script), includeState: true });
  const text = formatTrace(trace);
  const lines = text.split("\n");
  const rules = lines.filter(line => /^  (when |else)/.test(line));
  expect(rules).toEqual([
    "  when input.vip_sender and input.recipient_is_direct and not input.automated  [false]",
    '  when input.automated and starts_with(lower(input.sender), "no-reply@") and not input.recipient_is_direct  [false]',
    "  else → classify_message  ← decided",
    "  when urgency.expected >= 1.6 and (action_needed or reply_expected) → return  ← decided",
  ]);
  expect(text).toContain('state subject ← input.subject = "Need the signed delivery receipt in 20 minutes"');
  expect(text).toContain("urgency = 2  [p=0.95 · confidence=0.91 · margin=0.91 · expected=1.94]");
  expect(text).not.toContain(String(inbox.input.sender));
  expect(trace.steps[1]).toMatchObject({ model: "mock", responseModel: "mock", provider: "mock" });

  const another = await runFlow(inboxFlow, inbox.input, { adapter: mockAdapter(inbox.script) });
  expect(formatTrace(another.trace)).not.toContain(String(inbox.input.subject));
});

const pagerAnswers = pager.script.judge!.read_alert as Record<string, MockAnswer>;

test.each([
  ["security outranks everything", {}, { security: bool(0.91), customers_hit: bool(0.97) }, "page_security"],
  ["possible data loss", {}, { data_loss: bool(0.88) }, "page_oncall"],
  ["fresh deploy at the window edge", { deploy_age_min: 30 }, {}, "roll_back"],
  ["old deploy on a tier-1 service", { deploy_age_min: 31 }, {}, "page_oncall"],
  ["old deploy on a tier-2 service", { deploy_age_min: 240, tier: 2 }, {}, "ticket"],
  ["flapping check", { deploy_age_min: 240 }, { customers_hit: bool(0.05), flapping: bool(0.9) }, "snooze"],
  ["unsure whether customers are hit", {}, { customers_hit: bool(0.55) }, "page_oncall"],
  ["refusal", {}, { security: refusal }, "page_oncall"],
] as const)("pager handles %s", async (_name, input, overrides, action) => {
  const adapter = mockAdapter({ judge: { read_alert: { ...pagerAnswers, ...overrides } } });
  expect((await runFlow(pagerFlow, { ...pager.input, ...input }, { adapter })).output).toEqual({ action });
});

test("pager never sends tier or deploy age to the model", async () => {
  const requests: unknown[] = [];
  const mock = mockAdapter(pager.script);
  await runFlow(pagerFlow, pager.input, { adapter: { judge: request => (requests.push(request), mock.judge(request)) } });
  const sent = JSON.stringify(requests);
  expect(sent).toContain("checkout-api");
  expect(sent).not.toContain("deploy_age_min");
  expect(sent).not.toContain("tier");
});
