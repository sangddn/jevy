#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import {
  JEVY_META, checkFlow, compileFlow, formatDiagnostic, formatTrace, geminiAdapter,
  mockAdapter, openAIAdapter, openRouterAdapter, renderFlowSvg, resumeFlow, runFlow, startFlow, toMermaid,
  type Checkpoint, type ExecutionTrace, type JudgmentAdapter, type MockScript, type ProbeAdapter, type ResumeInput,
} from "./index.js";

const { cli, extension } = JEVY_META;
const fileArg = `<flow${extension}>`;
const usage = `Usage:
  ${cli} check ${fileArg} [more files] [--model ID] [--max-scan-items N]
  ${cli} graph ${fileArg} [more files]
  ${cli} run   ${fileArg} (--input in.json | --checkpoint ckpt.json --resume wake.json)
                [--mock script.json | --provider openrouter|openai|gemini]
                [--model ID] [--trace | --trace-state]
  ${cli} render ${fileArg} [--input in.json] [--trace trace.json | --mock script.json]
                [--layout wide|tall] [-o|--out flow.svg]

All commands accept --max-scan-items N to bound each scanned input array.
Output is JSON on stdout. --trace writes a readable receipt on stderr.
--trace-state also shows projected values. render writes an SVG diagram (stdout unless -o):
the flow alone, or one run from --input with a recorded --trace or a --mock answer script.
Hosted runs use OPENROUTER_API_KEY (default), OPENAI_API_KEY, or GEMINI_API_KEY.`;

async function jsonFile(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8"));
}

function hostedAdapter(provider: string): JudgmentAdapter {
  const key = { openrouter: "OPENROUTER_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY" } as const;
  if (provider !== "openrouter" && provider !== "openai" && provider !== "gemini")
    throw new Error("Expected --provider openrouter, openai, or gemini");
  const apiKey = process.env[key[provider]];
  if (!apiKey) throw new Error(`Set ${key[provider]} or pass --mock <file>`);
  return { openrouter: openRouterAdapter, openai: openAIAdapter, gemini: geminiAdapter }[provider]({ apiKey });
}

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  let maxScanItems: number | undefined;
  const scanFlag = rest.indexOf("--max-scan-items");
  if (scanFlag !== -1 && (rest.indexOf("--") === -1 || scanFlag < rest.indexOf("--"))) {
    maxScanItems = Number(rest[scanFlag + 1]);
    if (!Number.isSafeInteger(maxScanItems) || maxScanItems <= 0) throw new Error("Expected a positive --max-scan-items N");
    rest.splice(scanFlag, 2);
  }
  if (command === "--help" || command === "-h") { console.log(usage); return 0; }
  if (command === "render") return render(rest, maxScanItems);
  if (command !== "check" && command !== "graph" && command !== "run") throw new Error(usage);
  const positionals: string[] = [];
  const values: { input?: string; checkpoint?: string; resume?: string; mock?: string; provider?: string; model?: string; trace?: boolean; includeState?: boolean } = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") { positionals.push(...rest.slice(i + 1)); break; }
    if (!arg.startsWith("-")) { positionals.push(arg); continue; }
    if (command === "run" && (arg === "--trace" || arg === "--trace-state")) {
      values.trace = true;
      values.includeState ||= arg === "--trace-state";
      continue;
    }
    if ((command === "run" && (arg === "--input" || arg === "--checkpoint" || arg === "--resume" || arg === "--mock" || arg === "--provider"))
        || (command !== "graph" && arg === "--model")) {
      const value = rest[++i];
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a value`);
      const key = arg.slice(2) as "input" | "checkpoint" | "resume" | "mock" | "provider" | "model";
      values[key] = value;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  if (positionals.length === 0 || (command === "run" && positionals.length !== 1)) throw new Error(usage);
  if (values.mock && values.provider) throw new Error("Choose either --mock or --provider");
  let status = 0;
  for (const file of positionals) {
    const source = await readFile(file, "utf8");
    if (command === "check") {
      const result = checkFlow(source, { maxScanItems, model: values.model });
      for (const diagnostic of result.diagnostics) console.error(`${file}:${formatDiagnostic(diagnostic, source)}`);
      if (!result.ok) { status = 1; continue; }
      const { worstCaseCostUsd, worstCaseLatencyMs, ...analysis } = result.analysis!;
      console.log(file);
      console.table(Object.entries({ ...analysis,
        estimatedWorstCaseCostUsd: Number(worstCaseCostUsd.toPrecision(6)),
        estimatedWorstCaseLatencyMs: worstCaseLatencyMs,
      }).map(([metric, value]) => ({ metric, value: Array.isArray(value) ? value.join(", ") || "—" : value })));
      continue;
    }
    let adapter: JudgmentAdapter | undefined;
    let probe: ProbeAdapter | undefined;
    if (command === "run") {
      if (!values.input && !(values.checkpoint && values.resume))
        throw new Error("run requires --input <file> or --checkpoint <file> --resume <file>");
      if (values.mock) {
        const mock = mockAdapter(await jsonFile(values.mock) as MockScript);
        adapter = mock;
        probe = mock.probe;
      } else {
        adapter = hostedAdapter(values.provider ?? "openrouter");
      }
    }
    const result = compileFlow(source, { maxScanItems, model: values.model ?? (values.mock ? undefined : adapter?.defaultModel),
      escalationModel: values.mock ? undefined : adapter?.defaultEscalationModel });
    if (!result.ok) {
      for (const diagnostic of result.diagnostics) console.error(`${file}:${formatDiagnostic(diagnostic, source)}`);
      status = 1;
      continue;
    }
    if (command === "graph") {
      console.log(toMermaid(result.flow).trimEnd());
      continue;
    }
    for (const warning of result.warnings) console.error(`${file}:${formatDiagnostic(warning, source)}`);
    const runOpts = { adapter: adapter!, probe, model: values.model, includeState: values.includeState };
    const outcome = values.checkpoint
      ? await resumeFlow(result.flow, await jsonFile(values.checkpoint) as Checkpoint, await jsonFile(values.resume!) as ResumeInput, runOpts)
      : Object.values(result.flow.nodes).some(n => n.kind === "wait")
        ? await startFlow(result.flow, await jsonFile(values.input!), runOpts)
        : { status: "done" as const, ...(await runFlow(result.flow, await jsonFile(values.input!), runOpts)) };
    if (outcome.status === "suspended") {
      console.log(JSON.stringify({ status: "suspended", checkpoint: outcome.checkpoint }, null, 2));
    } else {
      console.log(JSON.stringify({ output: outcome.output }, null, 2));
    }
    if (values.trace) console.error(formatTrace(outcome.trace));
  }
  return status;
}

async function render(args: string[], maxScanItems?: number): Promise<number> {
  const values: { input?: string; trace?: string; mock?: string; layout?: string; out?: string } = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) { positionals.push(arg); continue; }
    const key = ({ "--input": "input", "--trace": "trace", "--mock": "mock", "--layout": "layout", "-o": "out", "--out": "out" } as const)[arg];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error(`${arg} requires a value`);
    values[key] = value;
  }
  if (positionals.length !== 1) throw new Error(usage);
  if (values.trace && values.mock) throw new Error("Choose either --trace or --mock");
  if (values.mock && !values.input) throw new Error("--mock requires --input <file>");
  if (values.layout && values.layout !== "wide" && values.layout !== "tall") throw new Error("Expected --layout wide or tall");
  const [file] = positionals;
  const source = await readFile(file, "utf8");
  const result = compileFlow(source, { maxScanItems });
  if (!result.ok) {
    for (const diagnostic of result.diagnostics) console.error(`${file}:${formatDiagnostic(diagnostic, source)}`);
    return 1;
  }
  const input = values.input ? await jsonFile(values.input) : undefined;
  let trace: ExecutionTrace | undefined;
  if (values.trace) {
    const recorded = await jsonFile(values.trace) as { trace?: ExecutionTrace } & ExecutionTrace;
    trace = recorded.trace ?? recorded;
  } else if (values.mock) {
    const mock = mockAdapter(await jsonFile(values.mock) as MockScript);
    const outcome = await startFlow(result.flow, input, { adapter: mock, probe: mock.probe });
    trace = outcome.trace;
  }
  const svg = renderFlowSvg(result.flow, { input, trace, layout: values.layout as "wide" | "tall" | undefined });
  if (values.out) {
    await writeFile(values.out, svg);
    console.error(`wrote ${values.out}`);
  } else process.stdout.write(svg);
  return 0;
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
