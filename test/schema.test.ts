import { expect, test } from "vitest";
import { jevy, mockAdapter } from "../src/index.js";
import { header } from "./support.js";

const source = `${header.replace(" }", ' escalate_model: "openai/gpt-6-luna" }')}
type Kind = "red" | "blue"
input { topic: string }
output { color: Kind? count: number = 0 }
start -> answer_topic
escalate answer_topic {
  state: [input.topic]
  ask: "Pick a color."
  returns: output
  on error -> return { color: "blue" }
}
`;

test("optional literal union is a nullable enum, required even when other fields have defaults", async () => {
  const adapter = mockAdapter({ escalate: { answer_topic: { color: null, count: 2 } } });
  const run = await jevy(source, { topic: "palette" }, { adapter });
  expect(run.output).toEqual({ color: null, count: 2 });
  expect(adapter.calls[0]).toMatchObject({
    schema: {
      type: "object",
      properties: { color: { anyOf: [{ type: "string", enum: ["red", "blue"] }, { type: "null" }] }, count: { type: "number" } },
      required: ["color", "count"],
      additionalProperties: false,
    },
  });
});

test("runtime validation rejects unknown keys rather than silently projecting model output", async () => {
  const adapter = mockAdapter({ escalate: { answer_topic: { color: "red", count: 2, other: 3 } } });
  const run = await jevy(source, { topic: "palette" }, { adapter });
  expect(run.output).toEqual({ color: "blue", count: 0 });
  expect(run.trace.steps[0]).toMatchObject({ kind: "escalate", errorCode: "schema_violation" });
});
