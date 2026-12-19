import type { Expr } from "./ast.js";
import type { ExecutionTrace } from "./runtime.js";

const PRECEDENCE: Record<string, number> = { or: 1, and: 2, "+": 5, "-": 5, "??": 6 };
export function describeExpr(expr: Expr, parent = 0): string {
  switch (expr.kind) {
    case "literal": return JSON.stringify(expr.value);
    case "name": return expr.name;
    case "field": return describeExpr(expr.base, 7) + "." + expr.name;
    case "array": return "[" + expr.items.map(item => describeExpr(item)).join(", ") + "]";
    case "record": return "{ " + expr.fields.map(({ name, value }) => name + ": " + describeExpr(value)).join(", ") + " }";
    case "scan": return `${expr.name}(${describeExpr(expr.source)}, ${expr.variable.name} => ${describeExpr(expr.predicate)})`;
    case "call": return expr.name + "(" + expr.args.map(arg => describeExpr(arg)).join(", ") + ")";
    case "not": return "not " + describeExpr(expr.operand, 3);
    case "binary": {
      const level = PRECEDENCE[expr.op] ?? 4;
      const text = `${describeExpr(expr.left, level)} ${expr.op} ${describeExpr(expr.right, level + 1)}`;
      return level < parent ? `(${text})` : text;
    }
  }
}

const value = (input: unknown): string => JSON.stringify(input) ?? "undefined";
const metric = (n: number) => Number(n.toFixed(4)).toString();
const dollars = (n: number) => "$" + (n === 0 ? "0" : Number(n.toPrecision(6)));
const latency = (n: number) => `${metric(n)} ms`;

/** Format an execution receipt. Raw responses and unprojected input values are never included. */
export function formatTrace(trace: ExecutionTrace): string {
  const end = trace.steps.at(-1);
  const lines = [`${trace.flowName} @ ${trace.flowVersion}`,
    end?.kind === "return" ? `Exit  ${value(end.output)}`
      : end?.kind === "wait" && end.suspended ? `Suspended  wait ${end.nodeId}`
      : "Exit  [unavailable]"];
  for (const step of trace.steps) {
    if (step.kind === "return") continue;
    lines.push("", `${step.kind} ${step.nodeId}`);
    if (step.kind === "wait") {
      if (step.suspended) {
        const parts: string[] = [];
        if (step.trigger?.afterMs !== undefined) parts.push(`after ${step.trigger.afterMs}ms`);
        if (step.trigger?.deadlineAt) parts.push(`deadline ${step.trigger.deadlineAt}`);
        if (step.trigger?.events?.length) parts.push(`events [${step.trigger.events.map(e => e.name).join(", ")}]`);
        lines.push(`  suspended · ${parts.join(" · ")}`);
      } else {
        for (const rule of step.rules) {
          lines.push(`  ${rule.text}${rule.taken ? ` → ${step.next.includes(":return:") ? "return" : step.next}  ← decided` : "  [false]"}`);
        }
      }
      continue;
    }
    if (step.kind === "probe") {
      const meta = [`source ${step.source}`, ...(step.provider ? ["provider " + step.provider] : []), latency(step.latencyMs)];
      if (step.costUsd !== null && step.attempted && !step.replayed)
        meta.push(`usage.cost ${dollars(step.costUsd)}${step.usage?.costEstimated ? " (estimated)" : ""}`);
      if (!step.attempted) meta.push("not called");
      lines.push(`  ${meta.join(" · ")}`);
      for (const fact of step.projection) {
        lines.push(`  param ${fact.name} ← ${fact.expression}${"value" in fact ? ` = ${value(fact.value)}` : ""}`);
      }
      if (step.errorCode) lines.push(`  Error  ${step.errorCode}`);
      for (const rule of step.rules) {
        lines.push(`  ${rule.text}${rule.taken ? ` → ${step.next.includes(":return:") ? "return" : step.next}  ← decided` : "  [false]"}`);
      }
      continue;
    }
    if (step.kind !== "guard") {
      const model = step.responseModel ?? step.model;
      const meta = [...(model ? ["model " + model] : []), ...(step.provider ? ["provider " + step.provider] : []),
        latency(step.latencyMs)];
      if (step.costUsd !== null && step.attempted && !step.replayed)
        meta.push(`usage.cost ${dollars(step.costUsd)}${step.usage?.costEstimated ? " (estimated)" : ""}`);
      if (step.replayed) meta.push("replayed");
      if (!step.attempted) meta.push("not called");
      lines.push(`  ${meta.join(" · ")}`);
      for (const fact of step.projection) {
        lines.push(`  state ${fact.name} ← ${fact.expression}${"value" in fact ? ` = ${value(fact.value)}` : ""}`);
      }
      if (step.kind === "judge") {
        for (const [name, answer] of Object.entries(step.answers)) {
          const stats = "p" in answer ? [
            `p=${metric(answer.p)}`, `confidence=${metric(answer.confidence)}`, `margin=${metric(answer.margin)}`,
            ...(answer.expected === undefined ? [] : [`expected=${metric(answer.expected)}`]),
          ] : [];
          if (answer.defaulted) stats.push("defaulted");
          if (!answer.confident && !answer.defaulted) stats.push("below threshold");
          lines.push(`  ${name} = ${value(answer.label)}${stats.length ? `  [${stats.join(" · ")}]` : ""}`);
        }
        if (step.failure) lines.push(`  Error  ${step.failure.code}${step.failure.questions?.length
          ? ` (${step.failure.questions.join(", ")})` : ""}`);
      } else if (step.errorCode) lines.push(`  Error  ${step.errorCode}`);
    }
    for (const rule of step.rules) {
      lines.push(`  ${rule.text}${rule.taken ? ` → ${step.next.includes(":return:") ? "return" : step.next}  ← decided` : "  [false]"}`);
    }
  }
  const stats = [`${trace.judgeCalls} judgment${trace.judgeCalls === 1 ? "" : "s"}`, latency(trace.totalLatencyMs),
    trace.totalCostUsd === null ? "cost unknown" : `${dollars(trace.totalCostUsd)} total`];
  if (trace.escalateCalls) stats.splice(1, 0, `${trace.escalateCalls} escalation${trace.escalateCalls === 1 ? "" : "s"}`);
  if (trace.probeCalls) stats.splice(1, 0, `${trace.probeCalls} probe${trace.probeCalls === 1 ? "" : "s"}`);
  return [...lines, "", stats.join(" · ")].join("\n");
}
