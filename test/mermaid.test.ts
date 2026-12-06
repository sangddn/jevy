import { expect, test } from "vitest";
import { mockAdapter, runFlow, toMermaid } from "../src/index.js";
import { checked, examples } from "./support.js";

test("Mermaid highlights only the traversed edges", async () => {
  const { source, input, script } = examples[1];
  const flow = checked(source);
  const { trace } = await runFlow(flow, input, { adapter: mockAdapter(script) });
  const graph = toMermaid(flow, { trace });
  expect(graph).toContain("classDef taken");
  expect(graph).toContain("class entry,n0,n1,n1r2 taken");
  expect(graph).toContain("linkStyle 0,3,6 stroke:");
});
