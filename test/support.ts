import { readFile } from "node:fs/promises";
import { compileFlow, formatDiagnostic, type MockAnswer, type MockScript } from "../src/index.js";

const catalog = [
  ["support-triage", "SupportTriage", "support", "instant_refund"],
  ["inbox-triage", "InboxTriage", "inbox", "interrupt"],
  ["pr-review-gate", "PrReviewGate", "pr", "auto_approve"],
  ["pager-router", "PagerRouter", "pager", "roll_back"],
  ["completion-gate", "CompletionGate", "completion", "pass"],
  ["claim-review", "ClaimReview", "claim", "instant_approve"],
] as const;

export const examples = await Promise.all(catalog.map(async ([file, name, prefix, exit]) => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  const [source, input, script] = await Promise.all([
    read(`../examples/${file}.jevy`), read(`./fixtures/${prefix}-input.json`), read(`./fixtures/${prefix}-mock.json`),
  ]);
  return { file, name, prefix, exit, source, input: JSON.parse(input) as Record<string, unknown>,
    script: JSON.parse(script) as MockScript };
}));

export function checked(source: string) {
  const result = compileFlow(source);
  if (!result.ok) throw new Error(result.diagnostics.map(d => formatDiagnostic(d, source)).join("\n"));
  return result.flow;
}

export const header = 'flow Test 0.1.0 { model: "typesafe/jev-1.14" }';
export const simple = `${header}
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

export function choice(label: string, confidence = 0.95): MockAnswer {
  const p = (1 + confidence) / 2;
  return { type: "choice", probabilities: { left: label === "left" ? p : 1 - p, right: label === "right" ? p : 1 - p } };
}
export const bool = (p: number): MockAnswer => ({ type: "bool", p });
