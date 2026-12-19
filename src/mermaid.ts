import { branchTargets, isRepeatingEdge, type CompiledFlow } from "./check.js";
import { returnId, type ExecutionTrace } from "./runtime.js";

const label = (name: string) => '"' + name.replace(/["&<>`]/g, char => `&#${char.charCodeAt(0)};`) + '"';

export function toMermaid(flow: CompiledFlow, options?: { trace?: ExecutionTrace }): string {
  const lines = ["flowchart TD", '  entry(["start"])'];
  const nodes = Object.values(flow.nodes);
  const id = new Map(nodes.map((node, index) => [node.name, `n${index}`]));
  const path = options?.trace?.steps ?? [];
  const active = new Set<string>();
  const styledLinks: number[] = [];
  let nextLink = 0;
  const writeLink = (from: string, to: string, edge?: string, traversed = false, dashed = false) => {
    const arrow = dashed ? "-.->" : "-->";
    lines.push(`  ${from} ${arrow}${edge ? `|${label(edge)}| ` : " "}${to}`);
    if (traversed) styledLinks.push(nextLink);
    nextLink++;
  };

  writeLink("entry", id.get(flow.start)!, undefined, path.length > 0);
  for (const node of nodes) {
    const name = id.get(node.name)!;
    const visited = path.find(step => step.nodeId === node.name && step.kind !== "return");
    if (visited || path.some(step => step.nodeId === node.name)) active.add(name);
    const title = label(node.name);
    if (node.kind === "leaf") { lines.push(`  ${name}((${title}))`); continue; }
    const shape = node.kind === "guard" ? `{${title}}`
      : node.kind === "judge" ? `([${title}])`
      : node.kind === "probe" ? `[/${title}/]`
      : node.kind === "wait" ? `[[${title}]]`
      : `{{${title}}}`;
    lines.push(`  ${name}${shape}`);
    branchTargets(node).forEach(({ edge, target }, index) => {
      const to = target.kind === "goto" ? id.get(target.name)! : `${name}r${index}`;
      if (target.kind === "return") {
        const { expr } = target;
        const text = expr.kind === "literal" && typeof expr.value === "string"
          ? "return " + (expr.value.trim() ? expr.value : JSON.stringify(expr.value))
          : "return";
        lines.push(`  ${to}((${label(text)}))`);
      }
      const branch = visited?.kind === "guard"
        ? visited.matchedArm === "else" ? "else" : `when ${visited.matchedArm + 1}`
        : visited && "matchedBranch" in visited ? visited.matchedBranch : undefined;
      const targetId = target.kind === "goto" ? target.name : returnId(node.name, edge);
      const traversed = branch === edge && visited !== undefined && "next" in visited && visited.next === targetId;
      if (traversed) active.add(to);
      writeLink(name, to, edge, traversed, isRepeatingEdge(node, edge));
    });
  }
  if (active.size) {
    lines.push("  classDef taken stroke:#14804a,stroke-width:3px",
      `  class entry,${[...active].join(",")} taken`);
    if (styledLinks.length) lines.push(`  linkStyle ${styledLinks.join(",")} stroke:#14804a,stroke-width:3px`);
  }
  return lines.join("\n") + "\n";
}
