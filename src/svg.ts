// Editorial SVG of a compiled flow: what reaches the model, what the model answers, and the ordered
// rules that decide. Pure string building with no DOM and no dependencies, so it runs in Node and browsers.
import type { Expr, Target } from "./ast.js";
import type { CompiledFlow, CompiledNode, CompiledQuestion } from "./check.js";
import { evaluate, inputReads, visitExpr } from "./expr.js";
import { prepareInput, type ExecutionTrace, type TraceStep } from "./runtime.js";
import { describeExpr } from "./trace.js";
import { fieldType, members, type Type } from "./types.js";

export interface RenderOptions {
  /** The run's input. Shows the text the model reads and the local facts that bypass it. */
  input?: unknown;
  /** A run to highlight: model answers, the rule that fired at each step, and the output. */
  trace?: ExecutionTrace;
  /** "wide" (default, 1200px) puts input, model, and rules side by side; "tall" (460px) stacks them for phones. */
  layout?: "wide" | "tall";
  /** Prefix for internal SVG IDs so multiple inline diagrams on one page do not collide. */
  idPrefix?: string;
}

const C = {
  canvas: "#F7F6F3", card: "#FFFFFF", hair: "rgba(17,17,24,0.09)", hairSoft: "rgba(17,17,24,0.06)",
  ink: "#18181B", ink2: "#3F3F46", muted: "#71717A", faint: "#A1A1AA", action: "#52525B",
  track: "#ECECE8", bar: "#B8BCC6", accent: "#D6286E", wash: "rgba(17,17,24,0.045)", hotKw: "#5B6070",
  model: "#3B5BDB", modelInk: "#2F4BBF", path: "#27272A", fired: "#27272A", err: "#C2410C",
  local: "#F1F0EC", localLine: "rgba(17,17,24,0.22)", slate: "#6B6E7A", num: "#4338CA", off: "rgba(17,17,24,0.2)",
};
const SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
const MONO = "ui-monospace, 'SF Mono', SFMono-Regular, 'JetBrains Mono', Menlo, Consolas, 'Liberation Mono', monospace";
/** Advance of one monospace glyph in em, rounded up across the fallback stack (Menlo is 0.602). */
const MONO_EM = 0.605;
const RX = 12, HEAD = 46;

// ── Text measurement ───────────────────────────────────────────────────────

const NARROW = new Set("iljI.,:;'|!·");
const SEMI = new Set("ftr()[]{}-\"“”‘’ ");
const WIDE = new Set("mwMW@%&");
/** Conservative width of proportional text, tuned on Inter. Overestimates slightly so wraps never overflow. */
function sansWidth(s: string, size: number): number {
  let em = 0;
  for (const ch of s) {
    em += NARROW.has(ch) ? 0.27 : SEMI.has(ch) ? 0.36 : WIDE.has(ch) ? 0.86
      : /[A-Z]/.test(ch) ? 0.7 : /[0-9]/.test(ch) ? 0.62 : ch.charCodeAt(0) > 0x2000 ? 1 : 0.57;
  }
  return em * size * 1.04;
}
const monoWidth = (s: string, size: number) => [...s].length * size * MONO_EM;

function clip(s: string, width: number, measure: (s: string) => number): string {
  if (measure(s) <= width + 0.5) return s;
  const chars = [...s];
  while (chars.length && measure(chars.join("") + "…") > width) chars.pop();
  return chars.join("") + "…";
}

function clipRuns(runs: Run[], width: number, size: number): Run[] {
  const out: Run[] = [];
  let used = 0;
  for (const [s, o] of runs) {
    const w = monoWidth(s, size);
    if (used + w <= width + 0.5) { out.push([s, o]); used += w; continue; }
    out.push([clip(s, width - used, t => monoWidth(t, size)), o]);
    break;
  }
  return out;
}

function wrapWords(s: string, width: number, measure: (s: string) => number, maxLines = Infinity): string[] {
  const lines: string[] = [];
  let line = "";
  const push = (next: string) => { lines.push(next); };
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const candidate = line ? line + " " + word : word;
    if (measure(candidate) <= width) { line = candidate; continue; }
    if (line) push(line);
    line = word;
    // A single word wider than the line breaks by character.
    while (measure(line) > width) {
      const chars = [...line];
      let cut = chars.length - 1;
      while (cut > 1 && measure(chars.slice(0, cut).join("")) > width) cut--;
      push(chars.slice(0, cut).join(""));
      line = chars.slice(cut).join("");
    }
  }
  if (line) push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = clip(kept[maxLines - 1] + " …", width, measure).replace(/ …$|…$/, "…");
    return kept;
  }
  return lines.length ? lines : [""];
}

// ── SVG primitives ─────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (v: number) => String(Math.round(v * 100) / 100);

interface Style { fill?: string; weight?: number; mono?: boolean; size?: number; italic?: boolean }
type Run = [string, Style?];
interface TextOptions extends Style { anchor?: "middle" | "end"; ls?: string; cls?: string }

function styleAttrs(o: Style, inherit = false): string[] {
  return [
    o.mono !== undefined || !inherit ? `font-family="${o.mono ? MONO : SANS}"` : "",
    o.size !== undefined || !inherit ? `font-size="${n(o.size ?? 16)}"` : "",
    o.weight !== undefined || !inherit ? `font-weight="${o.weight ?? 400}"` : "",
    o.fill !== undefined || !inherit ? `fill="${o.fill ?? C.ink}"` : "",
    o.italic ? `font-style="italic"` : "",
  ].filter(Boolean);
}

function text(x: number, y: number, content: string | Run[], o: TextOptions = {}): string {
  const attrs = [`x="${n(x)}"`, `y="${n(y)}"`, ...styleAttrs(o),
    o.anchor ? `text-anchor="${o.anchor}"` : "", o.ls ? `letter-spacing="${o.ls}"` : "",
    o.cls ? `class="${o.cls}"` : ""].filter(Boolean).join(" ");
  const body = typeof content === "string" ? esc(content) : content.map(([s, so]) => {
    const a = so ? styleAttrs(so, true).join(" ") : "";
    return a ? `<tspan ${a}>${esc(s)}</tspan>` : esc(s);
  }).join("");
  return `<text ${attrs}>${body}</text>`;
}

interface RectOptions { rx?: number; fill?: string; stroke?: string; sw?: number; dash?: string; filter?: string; cls?: string }
const rect = (x: number, y: number, w: number, h: number, o: RectOptions = {}) =>
  `<rect x="${n(x)}" y="${n(y)}" width="${n(Math.max(0, w))}" height="${n(Math.max(0, h))}" rx="${o.rx ?? 0}" fill="${o.fill ?? "none"}"` +
  (o.stroke ? ` stroke="${o.stroke}" stroke-width="${o.sw ?? 1}"` : "") + (o.dash ? ` stroke-dasharray="${o.dash}"` : "") +
  (o.filter ? ` filter="url(#${o.filter})"` : "") + (o.cls ? ` class="${o.cls}"` : "") + "/>";
const line = (x1: number, y1: number, x2: number, y2: number, stroke = C.hair, sw = 1) =>
  `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="${stroke}" stroke-width="${sw}"/>`;
const dot = (x: number, y: number, color: string) =>
  `<circle cx="${n(x)}" cy="${n(y)}" r="3" fill="${color}" stroke="${C.canvas}" stroke-width="2"/>`;
/** Notched arrowhead with its tip at (x, y). Shafts stop 5px short of the tip. */
const head = (x: number, y: number, dir: "right" | "up" | "down", color: string) =>
  `<path d="M0 0 L-9 -4.5 L-6.5 0 L-9 4.5 Z" fill="${color}" stroke="${color}" stroke-width="0.75" stroke-linejoin="round" ` +
  `transform="translate(${n(x)} ${n(y)}) rotate(${{ right: 0, up: -90, down: 90 }[dir]})"/>`;

// ── Flow model ─────────────────────────────────────────────────────────────

type Decision = Extract<CompiledNode, { kind: "guard" | "judge" | "escalate" | "probe" | "wait" }>;
type Step = Extract<TraceStep, { kind: "guard" | "judge" | "escalate" | "probe" | "wait" }>;
type JudgeStep = Extract<TraceStep, { kind: "judge" }>;
interface Dest { label: string; exit: boolean }
interface Branch { edge: string; num: string; code: string; test?: Expr; dest: Dest }
interface Group {
  node: Decision;
  rows: Branch[];
  specials: Branch[];
  step?: Step;
  fired?: string;
  final: boolean;
}
interface Fact { path: string; name: string; type?: Type; value: unknown; known: boolean }
interface Projection { label: string; type?: Type; value: unknown; known: boolean }

function exitLabel(expr: Expr): string {
  if (expr.kind === "literal" && typeof expr.value === "string")
    return expr.value.trim() ? expr.value : JSON.stringify(expr.value);
  if (expr.kind === "record" && expr.fields.length && expr.fields.every(f => f.value.kind === "literal"))
    return expr.fields.map(f => String((f.value as Extract<Expr, { kind: "literal" }>).value)).join(" · ");
  return describeExpr(expr);
}

function typeName(type: Type | undefined): string {
  if (!type) return "";
  const parts = members(type);
  const nullable = parts.some(p => p.kind === "null");
  const rest = parts.filter(p => p.kind !== "null");
  const one = (t: Type): string => t.kind === "literal" ? JSON.stringify(t.value)
    : t.kind === "array" ? `${typeName(t.item)}[]` : t.kind === "record" ? "record" : t.kind;
  const body = rest.length > 2 && rest.every(p => p.kind === "literal") ? "choice" : rest.map(one).join(" | ");
  return body + (nullable ? "?" : "");
}

function inputType(flow: CompiledFlow, path: string): Type | undefined {
  let type: Type | undefined = flow.input;
  for (const part of path.split(".").slice(1)) type = type && fieldType(type, part);
  return type;
}

function readPath(value: unknown, path: string): { value: unknown; known: boolean } {
  let current = value;
  for (const part of path.split(".").slice(1)) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return { value: undefined, known: false };
    current = (current as Record<string, unknown>)[part];
  }
  return { value: current, known: true };
}

function questionNames(test: Expr | undefined, names: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (test) visitExpr(test, e => { if (e.kind === "name" && names.includes(e.name)) out.add(e.name); });
  return out;
}

function modelOf(flow: CompiledFlow, options: RenderOptions) {
  const trace = options.trace;
  const steps = new Map<string, Step>();
  let last: string | undefined;
  for (const step of trace?.steps ?? []) {
    if (step.kind === "return") continue;
    steps.set(step.nodeId, step);
    last = step.nodeId;
  }
  const fired = (step: Step) => step.kind === "guard"
    ? step.matchedArm === "else" ? "else" : `when ${step.matchedArm + 1}`
    : step.kind === "wait" ? (step.suspended ? undefined : step.matchedBranch) : step.matchedBranch;

  const resolve = (target: Target, seen = new Set<string>()): Dest => {
    if (target.kind === "return") return { label: exitLabel(target.expr), exit: true };
    const node = flow.nodes[target.name];
    if (node?.kind === "leaf" && !seen.has(target.name)) return resolve(node.target, new Set([...seen, target.name]));
    return { label: target.name, exit: false };
  };
  const arms = (list: readonly { test?: Expr; target: Target }[]): Branch[] => list.map((arm, i) => ({
    edge: arm.test ? `when ${i + 1}` : "else", num: String(i + 1), test: arm.test,
    code: arm.test ? "when " + describeExpr(arm.test) : "else", dest: resolve(arm.target),
  }));

  // Breadth-first from start, so cards read in execution order.
  const groups: Group[] = [];
  const queue = [flow.start];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const node = flow.nodes[name];
    if (!node) return;
    if (node.kind === "leaf") {
      if (node.target.kind === "goto") queue.push(node.target.name);
      return;
    }
    let rows: Branch[] = [], specials: Branch[] = [];
    if (node.kind === "guard") rows = arms(node.arms);
    else if (node.kind === "probe") {
      rows = [{ edge: "then", num: "1", code: `then (${node.source})`, dest: resolve(node.then) }];
      specials = [{ edge: "on error", num: "", code: "on error", dest: resolve(node.error) }];
    } else if (node.kind === "wait") {
      let n = 1;
      if (node.timer) rows.push({ edge: "on timer", num: String(n++), code: "on timer", dest: resolve(node.timer.target) });
      for (const ev of node.events) {
        const edge = `on event ${JSON.stringify(ev.name)}`;
        rows.push({ edge, num: String(n++), code: edge, dest: resolve(ev.target) });
      }
      if (node.onDeadline) specials.push({ edge: "on deadline", num: "", code: "on deadline", dest: resolve(node.onDeadline.target) });
      if (node.limit) specials.push({ edge: "on limit", num: "", code: "on limit", dest: resolve(node.limit.target) });
      specials.push({ edge: "on cancel", num: "", code: "on cancel", dest: resolve(node.cancel.target) });
    } else if (node.kind === "escalate") {
      rows = [{ edge: "then", num: "1", code: "then", dest: resolve(node.then) }];
      specials = [{ edge: "on error", num: "", code: "on error", dest: resolve(node.error) }];
    } else {
      const routing = node.routing;
      rows = routing.kind === "match"
        ? routing.branches.map((b, i) => ({ edge: b.name, num: String(i + 1), code: JSON.stringify(b.name), dest: resolve(b.value) }))
        : arms(routing.arms);
      if (node.uncertain && routing.kind === "route" && routing.uncertainAfter !== undefined)
        rows.splice(routing.uncertainAfter, 0, { edge: "on uncertain", num: "", code: "on uncertain", dest: resolve(node.uncertain) });
      else if (node.uncertain) specials.push({ edge: "on uncertain", num: "", code: "on uncertain", dest: resolve(node.uncertain) });
      if (node.error) specials.push({ edge: "on error", num: "", code: "on error", dest: resolve(node.error) });
    }
    const step = steps.get(name);
    groups.push({ node, rows, specials, step, fired: step && fired(step), final: name === last });
    for (const b of [...rows, ...specials]) if (!b.dest.exit) queue.push(b.dest.label);
  };
  while (queue.length) visit(queue.shift()!);
  for (const name of Object.keys(flow.nodes)) visit(name);

  const input = options.input;
  const hasInput = input !== undefined;
  // A diagram may have partial sample input. Only run selectors for a
  // validated, in-budget snapshot, just as the interpreter does.
  let scope;
  try { scope = hasInput && flow.scans ? prepareInput(flow, input) : { input }; }
  catch { scope = undefined; }
  const models = groups.filter(g => g.node.kind === "judge" || g.node.kind === "escalate");
  const projections: Projection[] = [];
  const sent = new Set<string>();
  for (const g of models) {
    const node = g.node as Extract<Decision, { kind: "judge" | "escalate" }>;
    for (const { name, value: expr } of node.state) {
      const label = describeExpr(expr);
      if (projections.some(p => p.label === label)) continue;
      inputReads(expr, path => { sent.add(path); });
      let value: unknown, known = false;
      if (hasInput) {
        try { if (scope) { value = evaluate(expr, scope); known = true; } } catch { known = false; }
      } else {
        const projected = (g.step && "projection" in g.step ? g.step.projection : []).find(p => p.name === name);
        if (projected && "value" in projected) { value = projected.value; known = true; }
      }
      const path = label.startsWith("input.") && /^[\w.]+$/.test(label) ? label : undefined;
      projections.push({ label, type: path ? inputType(flow, path) : undefined, value, known });
    }
  }

  const facts: Fact[] = (flow.bindings ?? []).map(b => ({
    path: b.name, name: "let " + b.name + " = " + describeExpr(b.value),
    value: scope?.bindings?.get(b.name) == null ? "no match" : "matched", known: !!scope?.bindings,
  }));
  const tests = groups.flatMap(g => g.rows.map(r => r.test).filter((t): t is Expr => t !== undefined));
  for (const test of tests) inputReads(test, path => {
    if (path === "input" || sent.has(path) || facts.some(f => f.path === path)) return;
    const read = hasInput ? readPath(input, path) : { value: undefined, known: false };
    facts.push({ path, name: path.slice("input.".length), type: inputType(flow, path), ...read });
  });
  return { groups, models, projections, facts, traced: trace !== undefined, last };
}

type FlowView = ReturnType<typeof modelOf>;

// ── Code tokens ────────────────────────────────────────────────────────────

const TOKEN = /"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|<=|>=|==|!=|\?\?|\s+|\S/g;
const KEYWORDS = new Set(["when", "and", "or", "not", "else", "in", "then", "on", "uncertain", "error"]);
type Tok = { t: string; kind: "kw" | "lit" | "op" | "id" | "punct" | "space" };

function tokens(code: string): Tok[] {
  return (code.match(TOKEN) ?? []).map(t => {
    if (/^\s+$/.test(t)) return { t: " ", kind: "space" };
    if (t.startsWith('"') || /^\d/.test(t) || t === "true" || t === "false" || t === "null") return { t, kind: "lit" };
    if (KEYWORDS.has(t)) return { t, kind: "kw" };
    // Facts read the same with or without the input. prefix; the local card names them without it.
    if (/^[A-Za-z_]/.test(t)) return { t: t.replace(/^input\./, ""), kind: "id" };
    if (/^[<=>!?]+$/.test(t)) return { t, kind: "op" };
    return { t, kind: "punct" };
  });
}

/** Greedy wrap at token spaces. Continuation lines indent past a leading `when `.
 * `broken` reports that a comparison had to split across lines. */
function wrapCode(toks: Tok[], maxChars: number): Tok[][] & { broken?: boolean } {
  const words: Tok[][] = [[]];
  for (const tok of toks) {
    if (tok.kind === "space") { if (words.at(-1)!.length) words.push([]); }
    else words.at(-1)!.push(tok);
  }
  if (!words.at(-1)!.length) words.pop();
  // Keep `a <= b` and `not x` on one line when they fit: glue operators to both neighbours.
  const groups: Tok[][][] = [];
  let glue = false;
  for (const word of words) {
    const op = word.length === 1 && word[0].kind === "op";
    const not = word.length === 1 && word[0].t === "not";
    if ((op || glue) && groups.length) groups.at(-1)!.push(word);
    else groups.push([word]);
    glue = op || not;
  }
  const indent = toks[0]?.t === "when" ? 5 : 0;
  const len = (ws: Tok[]) => ws.reduce((a, t) => a + [...t.t].length, 0);
  const lines: Tok[][] & { broken?: boolean } = [];
  let cur: Tok[] = [], width = 0;
  const place = (word: Tok[]) => {
    const w = len(word);
    const room = maxChars - (lines.length ? indent : 0);
    if (cur.length && width + 1 + w > room) {
      lines.push(cur);
      cur = [];
      width = 0;
    }
    if (cur.length) { cur.push({ t: " ", kind: "space" }); width++; }
    cur.push(...word);
    width += w;
  };
  for (const group of groups) {
    const w = group.reduce((a, word) => a + len(word), 0) + group.length - 1;
    // A glued group wider than a whole line falls back to word breaks.
    if (group.length > 1 && w <= maxChars - indent) place(group.flatMap((word, i) => i ? [{ t: " ", kind: "space" } as Tok, ...word] : word));
    else {
      if (group.length > 1) lines.broken = true;
      group.forEach(place);
    }
  }
  if (cur.length) lines.push(cur);
  if (!lines.length) lines.push([]);
  return lines;
}

function codeRuns(toks: Tok[], hot: boolean): Run[] {
  return toks.map(({ t, kind }): Run => {
    switch (kind) {
      case "space": return [t];
      case "kw": return [t, { fill: hot ? C.hotKw : C.faint, weight: 450 }];
      case "lit": return [t, { fill: C.num, weight: hot ? 600 : 450 }];
      case "op": case "punct": return [t, { fill: C.muted, weight: 450 }];
      default: return [t, { fill: hot ? C.ink : C.ink2, weight: hot ? 600 : 450 }];
    }
  });
}

// ── Cards ──────────────────────────────────────────────────────────────────

interface Box { x: number; y: number; w: number; h: number }
interface Card { h: number; draw(box: Box): void }
interface Anchors { state?: Box & { mid: number }; local?: Box; judges: Map<string, Box>; routes: Map<string, Box & { hot?: number }> }
interface Sizes { code: number; tall: boolean }

function renderCards(view: FlowView, sizes: Sizes, add: (s: string) => void, anchors: Anchors, id: (name: string) => string) {
  /** Draws the card surface. A dimmed card (not reached in this run) opens a group its drawer must close. */
  const cardBox = (b: Box, dim = false) => {
    if (dim) add(`<g opacity="0.5">`);
    add(rect(b.x, b.y, b.w, b.h, { rx: RX, fill: C.card, filter: id("lift") }) +
      rect(b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, { rx: RX - 0.5, stroke: C.hair }));
  };
  const header = (b: Box, tag: string, meta?: string, metaFill: string = C.faint) => {
    const metaW = meta ? monoWidth(meta, 11.5) : 0;
    add(text(b.x + 20, b.y + 28, clip(tag, b.w - 40 - metaW - 12, s => monoWidth(s, 11.5)),
      { mono: true, size: 11.5, weight: 500, fill: C.muted }));
    if (meta) add(text(b.x + b.w - 20, b.y + 28, meta, { mono: true, size: 11.5, fill: metaFill, anchor: "end" }));
    add(line(b.x + 1, b.y + HEAD + 0.5, b.x + b.w - 1, b.y + HEAD + 0.5, C.hairSoft));
  };
  const footerLines = (b: Box, lines: Run[][], hot = -1) => {
    const top = b.y + b.h - footerHeight(lines.length);
    add(line(b.x + 1, top + 0.5, b.x + b.w - 1, top + 0.5, C.hairSoft));
    if (hot >= 0) add(rect(b.x + 1, top + 1, b.w - 2, b.y + b.h - top - 2, { fill: C.wash, rx: 0, cls: "jv-hot" }));
    lines.forEach((runs, i) => {
      const y = top + 24.5 + i * 18;
      add(line(b.x + 20.5, y - 10.5, b.x + 20.5, y + 1.5, hot === i ? C.fired : "rgba(17,17,24,0.4)"));
      add(text(b.x + 29, y, clipRuns(runs, b.w - 49, 11.5), { mono: true, size: 11.5, weight: 450, fill: C.muted }));
    });
  };

  // State the model reads.
  const stateCard = (w: number): Card | undefined => {
    if (!view.projections.length) return undefined;
    const chars = view.projections.reduce((a, p) => a + (typeof p.value === "string" ? p.value.length : 24), 0);
    const base = sizes.tall ? (chars <= 140 ? 16.5 : 14.5) : chars <= 110 ? 18.5 : chars <= 240 ? 16 : 14.5;
    const inner = w - 40;
    type Section = { p: Projection; lines: string[]; prose: boolean; size: number; step: number };
    const bodyOf = (s: Section) => 22 + s.size * 0.73 + (s.lines.length - 1) * s.step + s.size * 0.27 + 20;
    const layout = (size: number): { sections: Section[]; block: number } => {
      const sections = view.projections.map((p): Section => {
        if (!p.known) return { p, lines: ["Sent to the model at run time"], prose: false, size: 14, step: 20 };
        if (typeof p.value === "string") {
          const hang = sansWidth("“", size);
          return { p, prose: true, size, step: size * 1.57,
            lines: wrapWords(`“${p.value}”`, inner + hang * 0.6, s => sansWidth(s, size), sizes.tall ? 6 : 8) };
        }
        const json = JSON.stringify(p.value) ?? "null";
        return { p, prose: false, size: 13.5, step: 20, lines: wrapWords(json, inner, s => monoWidth(s, 13.5), 6) };
      });
      const block = sections.reduce((a, s, i) => a + bodyOf(s) + (i ? 34 : 0), 0);
      return { sections, block };
    };
    const natural = layout(base);
    return {
      h: HEAD + natural.block,
      draw(b) {
        cardBox(b);
        // A stretched card sets its quote larger rather than leaving a hole, up to an editorial ceiling.
        let fit = natural;
        const prose = natural.sections.some(s => s.prose);
        for (let size = base + 0.5; prose && size <= (sizes.tall ? 19 : 22); size += 0.5) {
          const next = layout(size);
          if (next.block > b.h - HEAD - 28 || next.sections.some(s => s.lines.at(-1)!.endsWith("…"))) break;
          fit = next;
        }
        const { sections, block } = fit;
        const first = sections[0];
        header(b, first.p.label, typeName(first.p.type));
        let y = b.y + HEAD + Math.max(0, (b.h - HEAD - block) / 2);
        sections.forEach((s, i) => {
          if (i) {
            add(line(b.x + 20, y + 0.5, b.x + b.w - 20, y + 0.5, C.hairSoft));
            add(text(b.x + 20, y + 24, s.p.label, { mono: true, size: 11.5, weight: 500, fill: C.muted }));
            const t = typeName(s.p.type);
            if (t) add(text(b.x + b.w - 20, y + 24, t, { mono: true, size: 11.5, fill: C.faint, anchor: "end" }));
            y += 34;
          }
          const first = y + 22 + s.size * 0.73;
          s.lines.forEach((ln, j) => {
            const hang = s.prose && j === 0 && ln.startsWith("“") ? sansWidth("“", s.size) * 0.95 : 0;
            add(text(b.x + 20 - hang, first + j * s.step, ln, s.prose
              ? { size: s.size, weight: 460, fill: C.ink }
              : s.p.known ? { mono: true, size: s.size, fill: C.ink2 } : { size: s.size, fill: C.faint, italic: true }));
          });
          y += bodyOf(s);
        });
        anchors.state = { ...b, mid: b.y + HEAD + (b.h - HEAD) / 2 };
      },
    };
  };

  // Facts that bypass the model.
  const localCard = (w: number): Card | undefined => {
    if (!view.facts.length) return undefined;
    const size = 13.5, inner = w - 40, measure = (s: string) => monoWidth(s, size);
    const rows = view.facts.map(f => {
      const shown = f.known
        ? typeof f.value === "string" ? f.value : JSON.stringify(f.value) ?? "null" : typeName(f.type) || "?";
      const single = measure(f.name) + 16 + measure(shown) <= inner;
      return { f, shown: single ? shown : clip(shown, inner, measure), single };
    });
    const pitches = rows.map(r => r.single ? 35 : 54);
    const h = 70 + pitches.slice(0, -1).reduce((a, p) => a + p, 0) + (rows.at(-1)!.single ? 0 : 19) + 21;
    return {
      h,
      draw(b) {
        const x = b.x + 20, r = b.x + b.w - 20;
        add(rect(b.x + 0.625, b.y + 0.625, b.w - 1.25, b.h - 1.25, { rx: RX - 0.5, fill: C.local, stroke: C.localLine, sw: 1.25, dash: "4 3" }));
        add(rect(x, b.y + 19, 46, 18, { rx: 4, fill: "rgba(17,17,24,0.06)" }));
        add(text(x + 23, b.y + 31.5, "LOCAL", { size: 9.5, weight: 650, ls: "0.1em", fill: C.ink2, anchor: "middle" }));
        add(text(r, b.y + 31.5, sizes.tall ? "bypasses the model" : "in-process", { mono: true, size: 11, fill: C.faint, anchor: "end" }));
        let y = b.y + 70;
        rows.forEach((row, i) => {
          const valueStyle: TextOptions = row.f.known
            ? { mono: true, size, weight: 650, fill: C.ink } : { mono: true, size, fill: C.faint };
          add(text(x, y, clip(row.f.name, inner, measure), { mono: true, size, weight: 450, fill: C.muted }));
          if (row.single) add(text(r, y, row.shown, { ...valueStyle, anchor: "end" }));
          else add(text(x, y + 19, row.shown, valueStyle));
          if (i < rows.length - 1) add(line(x, y + pitches[i] - 20.5, r, y + pitches[i] - 20.5, "rgba(17,17,24,0.08)"));
          y += pitches[i];
        });
        anchors.local = b;
      },
    };
  };

  // One card per model call.
  const modelCard = (g: Group, w: number): Card => {
    const x0 = 20, inner = w - 40;
    const step = g.step?.kind === "judge" ? g.step : undefined;
    const meta = !view.traced ? "1 call" : !g.step ? "not called"
      : (g.step.kind === "judge" || g.step.kind === "escalate") && !g.step.attempted ? "not called"
        : (g.step.kind === "judge" || g.step.kind === "escalate") && g.step.replayed ? "replayed" : "1 call";
    const errorCode = g.step?.kind === "judge" ? g.step.failure?.code : g.step?.kind === "escalate" ? g.step.errorCode : undefined;
    const dim = view.traced && meta === "not called";
    if (g.node.kind === "escalate") {
      const ask = wrapWords(g.node.ask.value, inner, s => sansWidth(s, 13), 5);
      const value = g.step?.kind === "escalate" && g.step.succeeded ? JSON.stringify(g.step.value) ?? "" : "";
      const out = value ? wrapWords(value, inner, s => monoWidth(s, 12.5), 4) : [];
      const h = HEAD + 26 + ask.length * 19 + (out.length ? 14 + out.length * 18 : 0) + 18;
      return { h, draw(b) {
        cardBox(b, dim);
        header(b, `escalate ${g.node.name}`, errorCode ? `error · ${errorCode}` : meta, errorCode ? C.err : C.faint);
        let y = b.y + HEAD + 30;
        for (const l of ask) { add(text(b.x + x0, y, l, { size: 13, fill: C.ink2 })); y += 19; }
        y += 10;
        for (const l of out) { add(text(b.x + x0, y, l, { mono: true, size: 12.5, fill: C.model, weight: 600 })); y += 18; }
        if (dim) add("</g>");
        anchors.judges.set(g.node.name, b);
      } };
    }
    const node = g.node as Extract<Decision, { kind: "judge" }>;
    const names = node.questions.map(q => q.name);
    const firedRow = g.rows.find(r => r.edge === g.fired);
    const hot = questionNames(firedRow?.test, names);
    type QRow = { q: CompiledQuestion; natural: number; draw(top: number, pitch: number, b: Box): void };
    const rows: QRow[] = node.questions.map(q => {
      const answer = step?.answers[q.name];
      const isHot = hot.has(q.name);
      const nameStyle = (on: boolean): TextOptions => ({ mono: true, size: 14, weight: on ? 600 : 450, fill: on ? C.ink : C.ink2 });
      if (!view.traced) {
        const ask = wrapWords(q.spec.instructions, inner, s => sansWidth(s, 12.5), 2);
        const kind = q.spec.type === "bool" ? "bool" : q.spec.type === "choice"
          ? `choice · ${Object.keys(q.spec.criteria).length}` : `score · ${q.spec.criteria.length}`;
        return { q, natural: 62 + 17 * (ask.length - 1), draw(top, pitch, b) {
          const y = top + (pitch - this.natural) / 2 + 30;
          add(text(b.x + x0, y, clip(q.name, inner - monoWidth(kind, 12) - 12, s => monoWidth(s, 14)), nameStyle(false)));
          add(text(b.x + b.w - 20, y, kind, { mono: true, size: 12, fill: C.faint, anchor: "end" }));
          ask.forEach((l, i) => add(text(b.x + x0, y + 21 + i * 17, l, { size: 12.5, fill: C.muted })));
        } };
      }
      if (!answer || !("p" in answer)) {
        const note = answer ? `${JSON.stringify(answer.label)} · default` : step?.failure?.details[q.name] ?? "no answer";
        return { q, natural: 48, draw(top, pitch, b) {
          const y = top + (pitch - 48) / 2 + 30;
          add(text(b.x + x0, y, q.name, nameStyle(false)));
          add(text(b.x + b.w - 20, y, note, { mono: true, size: 12.5, fill: C.faint, anchor: "end", italic: true }));
        } };
      }
      const low = !answer.confident;
      const valueStyle = (on: boolean): TextOptions => ({ mono: true, size: 14, weight: on ? 650 : 450,
        fill: on ? C.model : low ? C.faint : C.muted, italic: low && !on });
      const bar = (y: number, x: number, width: number, p: number, on: boolean, ticks: number[] = []) => {
        add(rect(x, y, width, 6, { rx: 3, fill: C.track }));
        add(rect(x, y, Math.max(6, width * p), 6, { rx: 3, fill: on ? C.model : C.bar, cls: on ? "jv-bar" : undefined }));
        for (const t of ticks) {
          const tx = x + width * t;
          const under = width * p >= width * t;
          add(line(tx, y - 3, tx, y + 9, under && on ? "rgba(255,255,255,0.85)" : "rgba(17,17,24,0.28)"));
          if (under && on) add(line(tx, y - 3, tx, y, "rgba(17,17,24,0.28)") + line(tx, y + 6, tx, y + 9, "rgba(17,17,24,0.28)"));
        }
      };
      if (q.spec.type === "bool") {
        const t = Math.max(q.minConfidence ?? 0, q.minMargin ?? 0);
        const ticks = t > 0 ? [...new Set([(1 - t) / 2, (1 + t) / 2])] : [];
        return { q, natural: 58, draw(top, pitch, b) {
          const y = top + (pitch - 58) / 2 + 30;
          add(text(b.x + x0, y, q.name, nameStyle(isHot)));
          add(text(b.x + b.w - 20, y, answer.p.toFixed(2), { ...valueStyle(isHot), anchor: "end" }));
          bar(y + 13, b.x + x0, inner, answer.p, isHot, ticks);
        } };
      }
      const probs = answer.probabilities ?? {};
      const keys = Object.keys(probs);
      const labelW = Math.min(Math.max(...keys.map(k => monoWidth(k, 12))), inner * 0.45);
      const winner = String(answer.label);
      const summary = q.spec.type === "score" && answer.expected !== undefined
        ? `${answer.label} · E ${answer.expected.toFixed(2)}` : `${answer.label}`;
      const natural = 34 + keys.length * 21 + 10;
      return { q, natural, draw(top, pitch, b) {
        const y = top + (pitch - natural) / 2 + 30;
        const sumW = monoWidth(summary, 13);
        add(text(b.x + x0, y, clip(q.name, inner - sumW - 12, s => monoWidth(s, 14)), nameStyle(isHot)));
        add(text(b.x + b.w - 20, y, summary, { ...valueStyle(isHot), size: 13, anchor: "end" }));
        keys.forEach((k, i) => {
          const ky = y + 24 + i * 21;
          const on = k === winner;
          add(text(b.x + x0, ky, clip(k, labelW, s => monoWidth(s, 12)), { mono: true, size: 12, fill: on ? C.ink2 : C.muted, weight: on ? 550 : 400 }));
          add(text(b.x + b.w - 20, ky, probs[k].toFixed(2), { mono: true, size: 12, fill: on && isHot ? C.model : C.muted, anchor: "end", weight: on ? 600 : 400 }));
          const bx = b.x + x0 + labelW + 10, bw = b.x + b.w - 20 - 40 - bx;
          bar(ky - 7, bx, bw, probs[k], on && isHot);
        });
      } };
    });
    // Thresholds: one shared line, or one line per question that has its own.
    const sig = (q: CompiledQuestion) => [q.minConfidence !== undefined ? `min_confidence ${q.minConfidence}` : "",
      q.minMargin !== undefined ? `min_margin ${q.minMargin}` : ""].filter(Boolean).join("  ");
    const sigs = node.questions.map(sig);
    const foot: Run[][] = sigs.every(s => s === sigs[0]) && sigs[0] ? [[[sigs[0]]]]
      : node.questions.filter((_, i) => sigs[i]).slice(0, 4).flatMap((q): Run[][] =>
        monoWidth(`${q.name} ${sig(q)}`, 11.5) <= inner - 9 ? [[[q.name + " ", { fill: C.faint }], [sig(q)]]]
          : [[[q.name, { fill: C.faint }]], [["  " + sig(q)]]]);
    const footH = foot.length ? footerHeight(foot.length) : 0;
    const natural = rows.reduce((a, r) => a + r.natural, 0);
    return {
      h: HEAD + 8 + natural + 8 + footH,
      draw(b) {
        cardBox(b, dim);
        header(b, `judge ${node.name}`, errorCode ? `error · ${errorCode}` : meta, errorCode ? C.err : C.faint);
        // Spread rows like the hero, but never so far apart that they stop reading as one list.
        const spare = Math.max(0, b.h - (HEAD + 16 + natural + footH));
        const extra = Math.min(spare / Math.max(1, rows.length), 44);
        let top = b.y + HEAD + 8 + (spare - extra * rows.length) / 2;
        for (const row of rows) {
          const pitch = row.natural + extra;
          row.draw(top, pitch, b);
          top += pitch;
        }
        if (foot.length) footerLines(b, foot.map(runs => runs.map(([s, o]) => [s, o ?? { fill: C.ink2 }] as Run)));
        if (dim) add("</g>");
        anchors.judges.set(node.name, b);
      },
    };
  };

  // Ordered rules: guards and the routing of each model call.
  const routeCard = (g: Group, w: number): Card => {
    const size = sizes.code, cw = size * MONO_EM, lead = Math.round(size * 1.53);
    const xn = 24, cx = xn + Math.max(26, monoWidth(String(g.rows.length), size) + 14), rPad = 22;
    const inner = w - cx - rPad;
    const actionW = (d: Dest) => monoWidth(`→ ${d.label}`, size);
    const pillW = (d: Dest) => monoWidth(`→ ${d.label}`, 13) + 22;
    const rows = g.rows.map(row => {
      const hot = g.fired === row.edge;
      const toks = tokens(row.code);
      const aw = Math.min(hot ? Math.max(actionW(row.dest), pillW(row.dest)) : actionW(row.dest), inner * 0.6);
      let lines = wrapCode(toks, Math.floor((inner - aw - 18) / cw));
      let side = true, ownLine = false;
      if (lines.length > 3 || lines.broken) {
        side = false;
        lines = wrapCode(toks, Math.floor(inner / cw));
        const lastW = lines.at(-1)!.reduce((a, t) => a + [...t.t].length, 0) * cw + (lines.length > 1 && toks[0]?.t === "when" ? 5 * cw : 0);
        ownLine = lastW + 18 + aw > inner;
      }
      const count = lines.length + (ownLine ? 1 : 0);
      return { row, hot, lines, side, ownLine, aw, h: 42 + (count - 1) * lead + (hot && count > 1 ? 8 : 0) };
    });
    const special = g.specials.find(s => s.edge === g.fired);
    const footRuns: Run[][] = [];
    if (g.specials.length) {
      const parts = g.specials.map(s => [[s.code + " ", { fill: s === special ? C.ink : C.muted, weight: s === special ? 600 : 450 }],
        [`→ ${s.dest.label}`, { fill: s === special ? C.ink : C.ink2, weight: s === special ? 650 : 450 }]] as Run[]);
      const width = g.specials.reduce((a, s) => a + monoWidth(`${s.code} → ${s.dest.label}`, 11.5), 0) + 28 * (g.specials.length - 1);
      if (width <= w - 49) footRuns.push(parts.flatMap((p, i) => i ? [["    "] as Run, ...p] : p));
      else footRuns.push(...parts);
    }
    const hotFoot = special ? footRuns.findIndex((_, i) => footRuns.length === 1 || g.specials[i] === special) : -1;
    const footH = footRuns.length ? footerHeight(footRuns.length) : 0;
    const total = rows.reduce((a, r) => a + r.h, 0);
    const routing = g.node.kind === "judge" ? g.node.routing : undefined;
    const tag = g.node.kind === "guard" ? `guard ${g.node.name}`
      : g.node.kind === "probe" ? `probe ${g.node.name}`
      : g.node.kind === "wait" ? `wait ${g.node.name}`
      : g.node.kind === "escalate" ? `then ${g.node.name}`
        : routing?.kind === "match" ? `match ${routing.question.name}`
          : view.models.length > 1 || view.groups.length > 1 ? `route ${g.node.name}` : "route";
    const meta = g.node.kind === "escalate" ? ""
      : g.node.kind === "probe" ? g.node.source
      : g.node.kind === "wait" ? (g.step?.kind === "wait" && g.step.suspended ? "suspended" : "durable wait")
      : routing?.kind === "match" ? "one branch per option" : "first match wins";
    return {
      h: HEAD + 20 + total + 20 + footH,
      draw(b) {
        const dim = view.traced && !g.step;
        cardBox(b, dim);
        header(b, tag, meta || undefined);
        const xN = b.x + xn, xC = b.x + cx, r = b.x + b.w - rPad;
        const bodyH = b.h - HEAD - footH;
        let top = b.y + HEAD + Math.max(10, (bodyH - total) / 2);
        let hotY: number | undefined;
        const capMid = size * 0.73 / 2;
        rows.forEach((it, i) => {
          const mid = top + it.h / 2;
          const count = it.lines.length + (it.ownLine ? 1 : 0);
          const ys = Array.from({ length: count }, (_, j) => mid - (count - 1) * lead / 2 + j * lead + capMid);
          if (it.hot) {
            hotY = mid;
            // A neutral wash, square on the left where a straight 3px ink bar marks the rule that fired.
            const wx = b.x + 8, wy = top + 2, ww = b.w - 16, wh = it.h - 4, wr = 8;
            add(`<path d="M${n(wx)} ${n(wy)}H${n(wx + ww - wr)}Q${n(wx + ww)} ${n(wy)} ${n(wx + ww)} ${n(wy + wr)}` +
              `V${n(wy + wh - wr)}Q${n(wx + ww)} ${n(wy + wh)} ${n(wx + ww - wr)} ${n(wy + wh)}H${n(wx)}Z" fill="${C.wash}" class="jv-hot"/>`);
            add(rect(wx, wy, 3, wh, { fill: C.fired, cls: "jv-hot" }));
          } else if (i > 0 && !rows[i - 1].hot) {
            add(line(xN, top + 0.5, r, top + 0.5, C.hairSoft));
          }
          add(text(xN, ys[0], it.row.num, { mono: true, size, weight: it.hot ? 650 : 450, fill: it.hot ? C.ink : C.faint }));
          const indent = it.row.code.startsWith("when ") ? 5 * cw : 0;
          it.lines.forEach((toks, j) => add(text(xC + (j ? indent : 0), ys[j], codeRuns(toks, it.hot), { mono: true, size })));
          const ay = it.side ? (count === 1 ? ys[0] : mid + capMid) : ys[count - 1];
          const label = `→ ${it.row.dest.label}`;
          if (it.hot) {
            const final = g.final && it.row.dest.exit;
            const pw = Math.min(pillW(it.row.dest), it.aw), ph = 26, py = ay - capMid;
            add(`<g class="jv-pill">` + rect(r - pw, py - ph / 2, pw, ph, final
              ? { rx: 6, fill: C.accent } : { rx: 6, fill: C.card, stroke: "rgba(59,91,219,0.4)", sw: 1.25 }));
            add(text(r - pw / 2, py + 13 * 0.73 / 2, clip(label, pw - 18, s => monoWidth(s, 13)),
              { mono: true, size: 13, weight: 600, fill: final ? "#FFFFFF" : C.modelInk, anchor: "middle" }) + "</g>");
          } else {
            add(text(r, ay, [["→ ", { fill: C.faint }], [clip(it.row.dest.label, it.aw - 2 * cw, s => monoWidth(s, size))]],
              { mono: true, size, weight: 450, fill: C.action, anchor: "end" }));
          }
          top += it.h;
        });
        if (footRuns.length) {
          footerLines(b, footRuns, hotFoot);
          if (hotFoot >= 0) hotY = b.y + b.h - footH + 24.5 + hotFoot * 18 - 4;
        }
        if (dim) add("</g>");
        anchors.routes.set(g.node.name, { ...b, hot: hotY });
      },
    };
  };

  return { stateCard, localCard, modelCard, routeCard };
}

const footerHeight = (lines: number) => 40 + (lines - 1) * 18;

// ── Layout ─────────────────────────────────────────────────────────────────

/** Render a compiled flow as a standalone SVG string. With `input` and `trace` it shows one run. */
export function renderFlowSvg(flow: CompiledFlow, options: RenderOptions = {}): string {
  const view = modelOf(flow, options);
  const tall = options.layout === "tall";
  const prefix = options.idPrefix ? options.idPrefix.replace(/[^A-Za-z0-9_-]/g, "-") : "";
  const id = (name: string) => (prefix ? `${prefix}-jv-${name}` : `jv-${name}`);
  const parts: string[] = [];
  const add = (s: string) => { parts.push(s); };
  const anchors: Anchors = { judges: new Map(), routes: new Map() };
  const cards = renderCards(view, { code: tall ? 13.5 : 15, tall }, add, anchors, id);
  const rules = view.groups;
  const calls = view.models;
  const called = (g: Group) => !view.traced || (g.step !== undefined && (g.step.kind === "judge" || g.step.kind === "escalate") && g.step.attempted);
  const signal = (on: boolean) => on ? C.path : C.off;

  const eyebrow = (x: number, y: number, num: string, label: string) =>
    add(text(x + 1, y, [[num, { mono: true, fill: C.faint, weight: 500, size: 11 }], ["  "], [label]],
      { size: 12, weight: 600, ls: "0.12em", fill: C.ink2 }));

  let W: number, H: number;
  if (!tall) {
    W = 1200;
    const TOP = 92, GAP = 16, MIN = 384;
    const cols = calls.length
      ? [{ x: 48, w: 248 }, { x: 348, w: 268 }, { x: 668, w: 484 }]
      : [{ x: 48, w: 360 }, undefined, { x: 460, w: 692 }];
    const IN = cols[0]!, MO = cols[1], RU = cols[2]!;
    const state = cards.stateCard(IN.w), local = cards.localCard(IN.w);
    const models = MO ? calls.map(g => cards.modelCard(g, MO.w)) : [];
    const routes = rules.map(g => cards.routeCard(g, RU.w));
    const stack = (list: (Card | undefined)[]) => list.filter((c): c is Card => !!c);
    const colIn = stack([state, local]), colMo = models, colRu = routes;
    const natural = (list: Card[]) => list.reduce((a, c) => a + c.h, 0) + Math.max(0, list.length - 1) * GAP;
    const bottom = TOP + Math.max(MIN, natural(colIn), natural(colMo), natural(colRu));
    const place = (list: Card[], col: { x: number; w: number }, stretch: number) => {
      const extra = bottom - TOP - natural(list);
      let y = TOP;
      list.forEach((c, i) => {
        const h = c.h + (i === stretch ? extra : 0);
        c.draw({ x: col.x, y, w: col.w, h });
        y += h + GAP;
      });
    };
    eyebrow(IN.x, TOP - 20, "01", "INPUT");
    if (MO) eyebrow(MO.x, TOP - 20, "02", "MODEL");
    eyebrow(RU.x, TOP - 20, MO ? "03" : "02", "RULES");
    place(colIn, IN, state ? 0 : colIn.length - 1);
    if (MO) place(colMo, MO, colMo.length - 1);
    place(colRu, RU, colRu.length - 1);

    // Connectors: the signal path in ink, the local bypass in slate.
    const elbow = (x1: number, y1: number, x2: number, y2: number, color: string) => {
      const mx = (x1 + x2) / 2, rr = Math.min(8, Math.abs(y2 - y1) / 2);
      const d = Math.abs(y2 - y1) < 1 ? `M${n(x1)} ${n(y1)} H${n(x2 - 5)}`
        : `M${n(x1)} ${n(y1)} H${n(mx - rr)} Q${n(mx)} ${n(y1)} ${n(mx)} ${n(y1 + Math.sign(y2 - y1) * rr)} ` +
          `V${n(y2 - Math.sign(y2 - y1) * rr)} Q${n(mx)} ${n(y2)} ${n(mx + rr)} ${n(y2)} H${n(x2 - 5)}`;
      add(`<path d="${d}" stroke="${color}" stroke-width="1.75" stroke-linecap="round" fill="none"/>` + dot(x1, y1, color) + head(x2, y2, "right", color));
    };
    const clampTo = (y: number, b: Box) => Math.min(Math.max(y, b.y + 30), b.y + b.h - 30);
    for (const g of calls) {
      const jb = anchors.judges.get(g.node.name), rb = anchors.routes.get(g.node.name);
      if (!jb) continue;
      if (anchors.state) {
        const y = clampTo(anchors.state.mid, jb);
        elbow(IN.x + IN.w, clampTo(anchors.state.mid, anchors.state), jb.x - 3, y, signal(called(g)));
      }
      if (rb) {
        const target = rb.hot ?? clampTo(jb.y + HEAD + (jb.h - HEAD) / 2, rb);
        elbow(jb.x + jb.w, clampTo(target, jb), rb.x - 3, target, signal(called(g)));
      }
    }
    H = bottom + 64;
    if (anchors.local && MO) {
      const x1 = IN.x + IN.w / 2, x2 = RU.x + 120, y = bottom + 50, rr = 10, tip = bottom + 4;
      add(`<path d="M${n(x1)} ${n(bottom + 4)} V${n(y - rr)} Q${n(x1)} ${n(y)} ${n(x1 + rr)} ${n(y)} H${n(x2 - rr)} Q${n(x2)} ${n(y)} ${n(x2)} ${n(y - rr)} V${n(tip + 5)}" fill="none" stroke="${C.slate}" stroke-width="1.75" stroke-dasharray="5 5"/>`);
      add(dot(x1, anchors.local.y + anchors.local.h, C.slate));
      add(head(x2, tip, "up", C.slate));
      const lx = MO.x + MO.w / 2, lw = 152;
      add(rect(lx - lw / 2, y - 11, lw, 22, { rx: 11, fill: C.canvas, stroke: "rgba(17,17,24,0.12)" }));
      add(text(lx, y + 3.8, "bypasses the model", { mono: true, size: 11, fill: C.slate, anchor: "middle" }));
      H = y + 52;
    }
  } else {
    W = 460;
    const M = 16, w = W - 2 * M, GAP = 14, SECTION = 58;
    let y = 60;
    const sections: { label: string; cards: Card[] }[] = [];
    const inputCards = [cards.localCard(w), cards.stateCard(w)].filter((c): c is Card => !!c);
    if (inputCards.length) sections.push({ label: "INPUT", cards: inputCards });
    if (calls.length) sections.push({ label: "MODEL", cards: calls.map(g => cards.modelCard(g, w)) });
    sections.push({ label: "RULES", cards: rules.map(g => cards.routeCard(g, w)) });
    const live = calls.length === 0 || calls.some(called);
    sections.forEach((s, i) => {
      if (i) {
        const color = signal(live);
        const x = W / 2, y1 = y - SECTION + 10, y2 = y - 10;
        add(`<path d="M${n(x)} ${n(y1)} V${n(y2 - 5)}" stroke="${color}" stroke-width="1.75" stroke-linecap="round" fill="none"/>` +
          dot(x, y1, color) + head(x, y2, "down", color));
      }
      eyebrow(M, y - 14, String(i + 1).padStart(2, "0"), s.label);
      s.cards.forEach((c, j) => {
        c.draw({ x: M, y, w, h: c.h });
        y += c.h + (j < s.cards.length - 1 ? GAP : 0);
      });
      y += SECTION;
    });
    H = y - SECTION + 32;
  }

  const exit = options.trace?.steps.at(-1);
  const verdict = exit?.kind === "return" ? ` Output: ${JSON.stringify(exit.output)}.` : "";
  const desc = `${flow.name} ${flow.version}: ${view.projections.length ? view.projections.map(p => p.label).join(", ") + " go to the model" : "no model input"}` +
    `${view.facts.length ? "; " + view.facts.map(f => f.name).join(", ") + " stay local" : ""}; ordered rules decide.${verdict}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" class="jevy-flow" viewBox="0 0 ${W} ${n(H)}" width="${W}" height="${n(H)}" role="img" aria-labelledby="${id("t")} ${id("d")}">
<title id="${id("t")}">${esc(flow.name)}: the model reads, jevy decides</title>
<desc id="${id("d")}">${esc(desc)}</desc>
<style>.jevy-flow text{font-kerning:normal;font-variant-ligatures:none;font-feature-settings:'liga' 0,'calt' 0,'tnum' 1;font-variant-numeric:tabular-nums;white-space:pre}</style>
<defs>
<pattern id="${id("grid")}" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="8" cy="8" r="0.9" fill="#111118" fill-opacity="0.11"/></pattern>
<radialGradient id="${id("fade")}" cx="50%" cy="48%" r="62%"><stop offset="0" stop-color="#fff" stop-opacity="0.55"/><stop offset="0.7" stop-color="#fff" stop-opacity="0.35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
<mask id="${id("mask")}"><rect width="${W}" height="${n(H)}" fill="url(#${id("fade")})"/></mask>
<filter id="${id("lift")}" x="-15%" y="-15%" width="130%" height="140%"><feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#0F172A" flood-opacity="0.04"/><feDropShadow dx="0" dy="10" stdDeviation="11" flood-color="#0F172A" flood-opacity="0.055"/></filter>
</defs>
<rect width="${W}" height="${n(H)}" fill="${C.canvas}"/>
<rect width="${W}" height="${n(H)}" fill="url(#${id("grid")})" mask="url(#${id("mask")})"/>
${parts.join("\n")}
</svg>
`;
}
