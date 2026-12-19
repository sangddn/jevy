// The interactive diagram: live, direct-manipulation cards synchronized with the code pane.
// Every value is a control; hovering or clicking any rule, question, or input highlights its lines in code.
import type { MockAnswer, MockProbeEntry } from "../src/adapters/mock.js";
import type { ProbeErrorCode } from "../src/adapters/types.js";
import type { Expr, Target } from "../src/ast.js";
import type { CompiledFlow, CompiledNode, CompiledQuestion } from "../src/check.js";
import { isRecord } from "../src/data.js";
import type { Span } from "../src/diagnostics.js";
import { inputReads, visitExpr } from "../src/expr.js";
import { normalize, passesThresholds } from "../src/normalize.js";
import type { Checkpoint, ExecutionTrace, ResumeInput, TraceStep } from "../src/runtime.js";
import { describeExpr } from "../src/trace.js";
import { containsMedia, isMediaKind, members, parseDataUrl, validateMedia, type MediaKind, type MediaValue, type ResolvedField, type Type } from "../src/types.js";

type Decision = Extract<CompiledNode, { kind: "guard" | "judge" | "escalate" | "probe" | "wait" }>;
type ProbeNode = Extract<CompiledNode, { kind: "probe" }>;
type WaitNode = Extract<CompiledNode, { kind: "wait" }>;
type Step = Extract<TraceStep, { kind: "guard" | "judge" | "escalate" | "probe" | "wait" }>;
type Probs = Record<string, number>;

interface Dest { label: string; exit: boolean }
interface Branch { edge: string; test?: Expr; kind: "when" | "else" | "match" | "then" | "special"; exprCode: string; dest: Dest; span?: Span; refs: Set<string> }
interface Group { node: Decision; rows: Branch[]; specials: Branch[] }

export interface Host {
  readonly flow: CompiledFlow;
  readonly input: Record<string, unknown>;
  readonly trace?: ExecutionTrace;
  readonly checkpoint?: Checkpoint;
  readonly resumed?: boolean;
  answer(node: string, q: CompiledQuestion): MockAnswer;
  probeEntry(node: ProbeNode): MockProbeEntry;
  setInput(name: string, value: unknown): void;
  setAnswer(node: string, question: string, answer: MockAnswer): void;
  setProbe(node: string, entry: MockProbeEntry): void;
  resume(input: ResumeInput): void;
  restart(): void;
  eventPreset(eventName: string, payloadType?: Type): unknown;
  dice(): void;
  highlightLines(span?: { line: number; endLine?: number }): void;
  jumpToLine(line: number, col?: number): void;
  fieldSpan(name: string): { line: number; endLine?: number } | undefined;
  showTip(anchor: HTMLElement, content: HTMLElement | string): void;
  hideTip(): void;
}

// ── Small DOM helpers ───────────────────────────────────────────────────────

const SVGNS = "http://www.w3.org/2000/svg";
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...kids);
  return node;
}
const icon = (paths: string, size = 16, cls = "") => {
  const s = document.createElementNS(SVGNS, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("width", String(size));
  s.setAttribute("height", String(size));
  s.setAttribute("aria-hidden", "true");
  if (cls) s.setAttribute("class", cls);
  s.innerHTML = paths;
  return s;
};
export const DICE = `<rect x="2.25" y="2.25" width="11.5" height="11.5" rx="3" fill="none" stroke="currentColor" stroke-width="1.3"/>` +
  `<circle cx="5.6" cy="5.6" r="1.05" fill="currentColor"/><circle cx="10.4" cy="5.6" r="1.05" fill="currentColor"/>` +
  `<circle cx="8" cy="8" r="1.05" fill="currentColor"/><circle cx="5.6" cy="10.4" r="1.05" fill="currentColor"/>` +
  `<circle cx="10.4" cy="10.4" r="1.05" fill="currentColor"/>`;
const CHECK_SVG = `<path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`;
// Keep in sync with the jv-pulse / jv-ring keyframes in styles.css.
const PULSE_STEP = 420, PULSE_TRAVEL = 560;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round2 = (v: number) => Math.round(v * 100) / 100;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function tipContent(title: string, body: string, meta?: string): HTMLElement {
  const box = el("div", "ftip-box");
  if (title) box.append(el("div", "ftip-title", title));
  if (body) box.append(el("div", "ftip-body", body));
  if (meta) box.append(el("div", "ftip-meta", meta));
  return box;
}

// ── Flow shape ──────────────────────────────────────────────────────────────

function exitLabel(expr: Expr): string {
  if (expr.kind === "literal" && typeof expr.value === "string")
    return expr.value.trim() ? expr.value : JSON.stringify(expr.value);
  if (expr.kind === "record" && expr.fields.length) {
    if (expr.fields.every(f => f.value.kind === "literal"))
      return expr.fields.map(f => String((f.value as Extract<Expr, { kind: "literal" }>).value)).join(" · ");
    const tags = expr.fields.flatMap(f =>
      f.value.kind === "literal" && typeof f.value.value === "string" && f.value.value.trim() !== ""
        ? [f.value.value] : []);
    if (tags.length) return tags.join(" · ");
  }
  return describeExpr(expr);
}

function exprRefs(expr?: Expr): Set<string> {
  const out = new Set<string>();
  if (!expr) return out;
  visitExpr(expr, e => {
    if (e.kind === "name" && e.name !== "input") out.add(e.name);
    if (e.kind === "field" && e.base.kind === "name" && e.base.name === "input") out.add(`input.${e.name}`);
  });
  return out;
}

function shape(flow: CompiledFlow) {
  const resolve = (target: Target, seen = new Set<string>()): Dest => {
    if (target.kind === "return") return { label: exitLabel(target.expr), exit: true };
    const node = flow.nodes[target.name];
    if (node?.kind === "leaf" && !seen.has(target.name)) return resolve(node.target, new Set([...seen, target.name]));
    return { label: target.name, exit: false };
  };
  const arms = (list: readonly { test?: Expr; target: Target; span?: Span }[]): Branch[] => list.map((arm, i) => ({
    edge: arm.test ? `when ${i + 1}` : "else",
    test: arm.test,
    kind: arm.test ? "when" : "else",
    exprCode: arm.test ? describeExpr(arm.test) : "",
    dest: resolve(arm.target),
    span: arm.span,
    refs: exprRefs(arm.test),
  }));
  const groups: Group[] = [];
  const queue = [flow.start];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const node = flow.nodes[name];
    if (!node) return;
    if (node.kind === "leaf") { if (node.target.kind === "goto") queue.push(node.target.name); return; }
    let rows: Branch[] = [], specials: Branch[] = [];
    if (node.kind === "guard") rows = arms(node.arms);
    else if (node.kind === "probe") {
      rows = [{
        edge: "then", kind: "then",
        exprCode: node.bind !== node.name ? `${node.source} as ${node.bind}` : node.source,
        dest: resolve(node.then), span: node.then.span, refs: new Set(),
      }];
      specials = [{
        edge: "on error", kind: "special",
        exprCode: node.errorBind ? `on error as ${node.errorBind}` : "on error",
        dest: resolve(node.error), span: node.error.span, refs: new Set(),
      }];
    } else if (node.kind === "wait") {
      rows = [
        ...(node.timer ? [{ edge: "on timer", kind: "special" as const, exprCode: "timer", dest: resolve(node.timer.target), span: node.timer.span, refs: new Set<string>() }] : []),
        ...node.events.map(ev => ({
          edge: `on event ${JSON.stringify(ev.name)}`, kind: "special" as const,
          exprCode: `event ${JSON.stringify(ev.name)}`, dest: resolve(ev.target), span: ev.span, refs: new Set<string>(),
        })),
        ...(node.onDeadline ? [{ edge: "on deadline", kind: "special" as const, exprCode: "deadline", dest: resolve(node.onDeadline.target), span: node.onDeadline.span, refs: new Set<string>() }] : []),
        ...(node.limit ? [{ edge: "on limit", kind: "special" as const, exprCode: "limit", dest: resolve(node.limit.target), span: node.limit.span, refs: new Set<string>() }] : []),
        { edge: "on cancel", kind: "special" as const, exprCode: "cancel", dest: resolve(node.cancel.target), span: node.cancel.span, refs: new Set<string>() },
      ];
    } else if (node.kind === "escalate") {
      rows = [{ edge: "then", kind: "then", exprCode: "", dest: resolve(node.then), span: node.then.span, refs: new Set() }];
      specials = [{ edge: "on error", kind: "special", exprCode: "on error", dest: resolve(node.error), span: node.error.span, refs: new Set() }];
    } else {
      const routing = node.routing;
      rows = routing.kind === "match"
        ? routing.branches.map(b => ({
          edge: b.name, kind: "match" as const, exprCode: b.name, dest: resolve(b.value), span: b.span,
          refs: new Set([routing.question.name]),
        }))
        : arms(routing.arms);
      if (node.uncertain && routing.kind === "route" && routing.uncertainAfter !== undefined)
        rows.splice(routing.uncertainAfter, 0, { edge: "on uncertain", kind: "special", exprCode: "on uncertain", dest: resolve(node.uncertain), span: node.uncertain.span, refs: new Set() });
      else if (node.uncertain) specials.push({ edge: "on uncertain", kind: "special", exprCode: "on uncertain", dest: resolve(node.uncertain), span: node.uncertain.span, refs: new Set() });
      if (node.error) specials.push({ edge: "on error", kind: "special", exprCode: "on error", dest: resolve(node.error), span: node.error.span, refs: new Set() });
    }
    groups.push({ node, rows, specials });
    for (const b of [...rows, ...specials]) if (!b.dest.exit) queue.push(b.dest.label);
  };
  while (queue.length) visit(queue.shift()!);
  for (const name of Object.keys(flow.nodes)) visit(name);

  const fields: ResolvedField[] = flow.input.kind === "record" ? flow.input.fields : [];
  const top = (path: string) => path.split(".")[1] ?? "";
  const sent = new Set<string>();
  for (const g of groups) if (g.node.kind === "judge" || g.node.kind === "escalate")
    for (const { value } of g.node.state) inputReads(value, path => { sent.add(top(path)); });
  const order: string[] = [];
  const readsLocal = new Set<Group>();
  const addLocal = (path: string, g?: Group) => {
    const name = top(path);
    if (!name || sent.has(name)) return;
    if (g && (g.node.kind === "judge" || g.node.kind === "escalate")) readsLocal.add(g);
    if (!order.includes(name)) order.push(name);
  };
  for (const g of groups) {
    for (const r of g.rows) if (r.test) inputReads(r.test, path => addLocal(path, g));
    if (g.node.kind === "probe") for (const p of g.node.params) inputReads(p.value, path => addLocal(path));
    if (g.node.kind === "wait") {
      if (g.node.afterSeconds) inputReads(g.node.afterSeconds.value, path => addLocal(path));
      if (g.node.deadline) inputReads(g.node.deadline.value, path => addLocal(path));
    }
  }
  const byName = new Map(fields.map(f => [f.name, f]));
  const facts = [...order, ...fields.map(f => f.name).filter(n => !order.includes(n))]
    .filter(n => !sent.has(n) && byName.has(n)).map(n => byName.get(n)!);
  const prose = fields.filter(f => sent.has(f.name));
  return { groups, facts, prose, readsLocal };
}

// ── Rule code ───────────────────────────────────────────────────────────────

const TOKEN = /"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|<=|>=|==|!=|\?\?|\s+|\S/g;
const KEYWORDS = new Set([
  "let", "first", "any", "when", "and", "or", "not", "else", "in", "then",
  "on", "uncertain", "error", "timer", "event", "deadline", "limit", "cancel", "as", "with", "store",
]);

function ruleHtml(code: string): string {
  type Tok = { t: string; kind: string };
  const toks: Tok[] = (code.match(TOKEN) ?? []).map(t => {
    if (/^\s+$/.test(t)) return { t: " ", kind: "sp" };
    if (t.startsWith('"') || /^\d/.test(t) || t === "true" || t === "false" || t === "null") return { t, kind: "lit" };
    if (KEYWORDS.has(t)) return { t, kind: "kw" };
    if (/^[A-Za-z_]/.test(t)) return { t: t.replace(/^input\./, ""), kind: "id" };
    if (/^[<=>!?]+$/.test(t)) return { t, kind: "op" };
    return { t, kind: "pu" };
  });
  return toks.map((tok, i) => {
    if (tok.kind === "sp") {
      // Keep comparisons ("urgency >= 1") and "not x" together so long expressions wrap
      // between clauses, never mid-token.
      const prev = toks[i - 1], next = toks[i + 1];
      const glue = prev?.kind === "op" || next?.kind === "op" || prev?.t === "not";
      return glue ? "\u00a0" : " ";
    }
    return `<span class="${tok.kind}">${esc(tok.t)}</span>`;
  }).join("");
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

// ── Probability helpers ─────────────────────────────────────────────────────

export const optionKeys = (q: CompiledQuestion) => q.spec.type === "choice" ? Object.keys(q.spec.criteria)
  : q.spec.type === "score" ? q.spec.criteria.map((_, i) => String(i)) : [];
export const winnerOf = (probs: Probs) => Object.entries(probs).reduce((a, b) => b[1] > a[1] ? b : a)[0];

export function withShare(probs: Probs, key: string, p: number): Probs {
  const others = Object.keys(probs).filter(k => k !== key);
  const rest = others.reduce((sum, k) => sum + probs[k], 0);
  return Object.fromEntries(Object.keys(probs).map(k => [k, k === key ? p
    : rest > 1e-9 ? probs[k] * (1 - p) / rest : (1 - p) / others.length]));
}

function passPoint(q: CompiledQuestion, probs: Probs, key: string): number | undefined {
  if (q.minConfidence === undefined && q.minMargin === undefined) return undefined;
  for (let i = 0; i <= 200; i++) {
    const p = i / 200;
    const next = withShare(probs, key, p);
    const seen = normalize({ type: q.spec.type, probabilities: next }, q.spec);
    if ("answer" in seen && String(seen.answer.label) === key
      && passesThresholds(seen.answer, q.minConfidence, q.minMargin)) return i === 0 ? undefined : p;
  }
  return undefined;
}

// ── Slider: crisp draggable probability bar ─────────────────────────────────

function slider(label: string, onValue: (p: number) => void, compact = false) {
  const fill = el("i", "fill"), thumb = el("i", "thumb"), band = el("i", "band");
  const ticks = el("span", "ticks");
  const rail = el("span", "rail", band, fill, ticks, thumb);
  const track = el("div", compact ? "track compact" : "track", rail);
  track.tabIndex = 0;
  track.setAttribute("role", "slider");
  track.setAttribute("aria-label", label);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "1");
  let value = 0;
  const from = (x: number) => {
    const r = rail.getBoundingClientRect();
    return round2(clamp((x - r.left) / Math.max(1, r.width), 0, 1));
  };
  track.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    e.preventDefault();
    track.focus({ preventScroll: true });
    track.setPointerCapture(e.pointerId);
    track.classList.add("drag");
    onValue(from(e.clientX));
  });
  track.addEventListener("pointermove", e => { if (track.hasPointerCapture(e.pointerId)) onValue(from(e.clientX)); });
  const end = (e: PointerEvent) => {
    if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId);
    track.classList.remove("drag");
  };
  track.addEventListener("pointerup", end);
  track.addEventListener("pointercancel", end);
  track.addEventListener("keydown", e => {
    const step = e.shiftKey ? 0.1 : 0.01;
    const next = e.key === "ArrowRight" || e.key === "ArrowUp" ? value + step
      : e.key === "ArrowLeft" || e.key === "ArrowDown" ? value - step
        : e.key === "Home" ? 0 : e.key === "End" ? 1 : undefined;
    if (next === undefined) return;
    e.preventDefault();
    onValue(round2(clamp(next, 0, 1)));
  });
  return {
    el: track,
    set(p: number, marks: number[]) {
      value = p;
      fill.style.width = `${Math.max(p > 0 ? 1.5 : 0, p * 100)}%`;
      thumb.style.left = `${p * 100}%`;
      track.setAttribute("aria-valuenow", p.toFixed(2));
      const key = marks.map(m => m.toFixed(3)).join();
      if (ticks.dataset.key !== key) {
        ticks.dataset.key = key;
        ticks.replaceChildren(...marks.map(m => { const t = el("i"); t.style.left = `${m * 100}%`; return t; }));
      }
      const [a, b] = marks.length === 2 ? marks : marks.length === 1 ? [0, marks[0]] : [0, 0];
      band.style.left = `${a * 100}%`;
      band.style.width = `${(b - a) * 100}%`;
      ticks.classList.toggle("under", marks.some(m => p >= m));
    },
  };
}

// ── Local controls: clean, standard inline inputs ───────────────────────────

let measurer: HTMLSpanElement | undefined;
function fitWidth(input: HTMLInputElement, text: string) {
  if (!input.isConnected) { input.style.width = `${text.length * 8.4 + 14}px`; return; }
  if (!measurer) {
    measurer = document.createElement("span");
    measurer.setAttribute("aria-hidden", "true");
    measurer.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;";
    document.body.append(measurer);
  }
  const style = getComputedStyle(input);
  measurer.style.font = style.font;
  measurer.style.letterSpacing = style.letterSpacing;
  measurer.textContent = text;
  input.style.width = `${Math.ceil(measurer.getBoundingClientRect().width + 14)}px`;
}

interface Control { el: HTMLElement; wide?: boolean; update(value: unknown): void }

// ── Media inputs: a local file picker with a thumbnail or file pill ─────────

const MEDIA_ACCEPT: Record<MediaKind, string> = { image: "image/*", audio: "audio/*", video: "video/*", pdf: "application/pdf,.pdf" };
const MEDIA_GLYPH: Record<MediaKind, string> = {
  image: `<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>` +
    `<circle cx="6" cy="6.6" r="1.1" fill="currentColor"/><path d="M3 11.5 6.6 8.6l2.2 1.8 1.7-1.3 2.6 2.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>`,
  audio: `<path d="M3 6.5v3M5.5 4.5v7M8 2.75v10.5M10.5 5v6M13 7v2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>`,
  video: `<rect x="1.75" y="3.75" width="9" height="8.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>` +
    `<path d="m10.75 7 3.5-2v6l-3.5-2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>`,
  pdf: `<path d="M4 1.75h5l3 3v9.5H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>` +
    `<path d="M9 1.75v3h3M6 8.5h4M6 11h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>`,
};
const PLUS = `<path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`;
const CROSS = `<path d="M5 5l6 6M11 5l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`;
// Picked media lives only in the page for this session (never in local storage), so keep files small.
const MAX_MEDIA_BYTES = 3 * 1024 * 1024;

function mediaKindOf(type: Type): { kind: MediaKind; many: boolean } | undefined {
  const rest = members(type).filter(p => p.kind !== "null");
  if (rest.length !== 1) return undefined;
  const [only] = rest;
  if (isMediaKind(only.kind)) return { kind: only.kind, many: false };
  const items = only.kind === "array" ? members(only.item) : [];
  return items.length === 1 && isMediaKind(items[0].kind) ? { kind: items[0].kind, many: true } : undefined;
}

function readMedia(kind: MediaKind, file: File): Promise<MediaValue | undefined> {
  if (file.size > MAX_MEDIA_BYTES) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onerror = () => resolve(undefined);
    reader.onload = () => {
      const url = String(reader.result ?? "");
      const data = url.slice(url.indexOf(",") + 1);
      const value = { data, mimeType: file.type || (kind === "pdf" ? "application/pdf" : ""), filename: file.name };
      resolve(validateMedia(kind, value).ok ? value : undefined);
    };
    reader.readAsDataURL(file);
  });
}

function mediaBytes(data: string): number {
  return Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}
const humanSize = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;

function mediaPill(kind: MediaKind, value: MediaValue, remove?: () => void): HTMLElement {
  const inline = "data" in value ? { mimeType: value.mimeType, data: value.data } : parseDataUrl(value.url) ?? undefined;
  const thumb = kind === "image" && inline
    ? Object.assign(el("img", "media-thumb"), { src: `data:${inline.mimeType};base64,${inline.data}`, alt: "", decoding: "async" })
    : el("span", "media-glyph", icon(MEDIA_GLYPH[kind], 14));
  let label: string = kind, meta = "";
  if ("data" in value) { label = value.filename ?? kind; meta = humanSize(mediaBytes(value.data)); }
  else if (inline) meta = humanSize(mediaBytes(inline.data));
  else {
    try {
      const url = new URL(value.url);
      label = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? url.host) || url.host;
      meta = url.host;
    } catch { label = value.url; }
  }
  const pill = el("span", `media-pill k-${kind}`, thumb, el("span", "media-name", label), ...(meta ? [el("span", "media-meta", meta)] : []));
  pill.title = "data" in value || inline ? `${label} · ${inline?.mimeType ?? ""}` : value.url;
  if (remove) {
    const x = el("button", "chip-x", icon(CROSS, 10));
    x.type = "button";
    x.setAttribute("aria-label", `Remove ${label}`);
    x.addEventListener("click", remove);
    pill.append(x);
  }
  return pill;
}

function mediaControl(name: string, kind: MediaKind, nullable: boolean, many: boolean, set: (value: unknown) => void): Control {
  const box = el("span", "media");
  const file = el("input", "media-file");
  file.type = "file";
  file.accept = MEDIA_ACCEPT[kind];
  file.multiple = many;
  file.tabIndex = -1;
  file.setAttribute("aria-hidden", "true");
  const pick = el("button", "media-pick", icon(PLUS, 11), el("span", ""));
  pick.type = "button";
  pick.addEventListener("click", () => file.click());
  let current: unknown;
  file.addEventListener("change", async () => {
    const picked = await Promise.all(Array.from(file.files ?? [], f => readMedia(kind, f)));
    file.value = "";
    const good = picked.filter((v): v is MediaValue => v !== undefined);
    box.classList.toggle("bad", good.length < picked.length);
    if (!good.length) return;
    set(many ? [...(Array.isArray(current) ? current : []), ...good] : good[0]);
  });
  const draw = () => {
    const items = many ? (Array.isArray(current) ? current : []) : current == null ? [] : [current];
    const pills = items.map((item, i) => validateMedia(kind, item).ok
      ? mediaPill(kind, item as MediaValue, many ? () => set(items.filter((_, j) => j !== i))
        : nullable ? () => set(null) : undefined)
      : el("span", "media-pill bad", el("span", "media-name", `invalid ${kind}`)));
    pick.setAttribute("aria-label", `${items.length && !many ? "Replace" : "Choose"} ${name}`);
    pick.lastElementChild!.textContent = many ? (items.length ? "Add" : `Add ${kind}s`) : items.length ? "Replace" : `Choose ${kind}`;
    const empty = !items.length && !many ? [el("span", "media-empty", "none")] : [];
    box.replaceChildren(...pills, ...empty, pick, file);
  };
  return { el: box, wide: true, update(v) {
    if (v === current && box.childElementCount) return;
    current = v;
    draw();
  } };
}

// Structural edits create fresh records. Field edits keep controls mounted so
// the selection, open disclosures, and keyboard focus survive each simulation.
export function initialValue(type: Type): unknown {
  if (members(type).some(m => m.kind === "null")) return null;
  if (type.kind === "union") return initialValue(type.members[0]);
  if (type.kind === "record") return Object.fromEntries(type.fields.map(f => [f.name,
    f.default === undefined ? initialValue(f.type) : f.default]));
  if (type.kind === "array") return [];
  if (type.kind === "literal") return type.value;
  return type.kind === "number" ? 0 : type.kind === "boolean" ? false : type.kind === "string" ? "" : null;
}
const initial = initialValue;

function action(label: string, text: string, run: () => void) {
  const button = el("button", "tree-action", text);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.addEventListener("click", run);
  return button;
}

type Setter = (value: unknown) => void;
function recordControl(name: string, type: Extract<Type, { kind: "record" }>, set: Setter): Control {
  const box = el("div", "record-fields");
  box.addEventListener("focusin", event => {
    if (event.target instanceof HTMLElement && event.target.closest(".record-fields") === box)
      event.target.scrollIntoView({ block: "nearest" });
  });
  let current: Record<string, unknown>;
  const children = type.fields.map(f => {
    const child = control(name + "." + f.name, f.type, value => {
      current = { ...current, [f.name]: value };
      set(current);
    });
    const caption = el("span", "tree-key", f.name);
    caption.title = typeName(f.type);
    box.append(el("div", child.wide ? "tree-field wide" : "tree-field", caption, child.el));
    return { f, child };
  });
  return { el: box, wide: true, update(value) {
    current = isRecord(value) ? value : initial(type) as Record<string, unknown>;
    for (const { f, child } of children) child.update(current[f.name] === undefined ? f.default : current[f.name]);
  } };
}

function listControl(name: string, item: Type, set: Setter): Control {
  let rows: unknown[] = [];
  const body = el("div", "tree-items");
  const count = el("span", "tree-count");
  const add = action("Add to " + name, "+ Add row", () => {
    commit([...rows, initial(item)]);
    const row = controls.at(-1)!;
    row.panel.hidden = false;
    row.toggle.setAttribute("aria-expanded", "true");
    row.toggle.focus();
  });
  const box = el("div", "tree-list", el("div", "tree-head", count, add), body);
  const controls: ReturnType<typeof makeRow>[] = [];
  function commit(next: unknown[], resetFrom = controls.length) {
    // An index can acquire a different row on move or removal. Don't carry
    // a hidden optional value (or a pending file read) over to its new owner.
    while (controls.length > resetFrom) controls.pop()!.row.remove();
    update(next);
    set(next);
  }
  function makeRow(index: number) {
    const path = name + "[" + index + "]";
    const child = control(path, item, value => {
      if (controls[index]?.child !== child) return;
      const next = rows.slice();
      next[index] = value;
      commit(next);
    });
    const panel = el("div", "tree-panel", child.el);
    const toggle = action("Toggle " + path, "", () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
    });
    const summary = el("span", "tree-summary");
    toggle.classList.add("tree-toggle");
    toggle.append(el("span", "tree-index", String(index + 1)), summary);
    panel.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    const remove = action("Remove " + path, "×", () => {
      commit(rows.filter((_, i) => i !== index), index);
      (controls[index]?.toggle ?? add).focus();
    });
    remove.classList.add("tree-remove");
    const head = el("div", "tree-head", toggle);
    if (index) head.append(action("Move " + path + " up", "↑", () => {
      const next = rows.slice();
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      commit(next, index - 1);
      controls[index - 1].toggle.focus();
    }));
    head.append(remove);
    const row = el("div", "tree-row", head, panel);
    body.append(row);
    return { row, panel, toggle, summary, child };
  }
  function update(value: unknown) {
    rows = Array.isArray(value) ? value : [];
    count.textContent = rows.length + (rows.length === 1 ? " row" : " rows");
    while (controls.length > rows.length) controls.pop()!.row.remove();
    rows.forEach((v, i) => {
      const c = controls[i] ?? (controls[i] = makeRow(i));
      const label = isRecord(v) ? Object.values(v).filter(p => typeof p === "string" || typeof p === "number")
        .filter(p => p !== "").slice(0, 2).join(" · ") : String(v ?? "null");
      c.summary.textContent = label || typeName(item);
      c.child.update(v);
    });
  }
  return { el: box, wide: true, update };
}

function optionalControl(name: string, type: Type, set: Setter): Control {
  let saved = initial(type), present = false;
  const child = control(name, type, value => { if (present) { saved = value; set(value); } });
  const toggle = action("Include " + name, "", () => {
    const next = present ? null : saved;
    update(next);
    set(next);
  });
  toggle.setAttribute("role", "switch");
  toggle.classList.add("tree-presence");
  const panel = el("div", "tree-optional", child.el);
  const box = el("div", "tree-option", toggle, panel);
  function update(value: unknown) {
    present = value != null;
    toggle.textContent = present ? "Included" : "Null";
    toggle.setAttribute("aria-checked", String(present));
    panel.hidden = !present;
    if (present) { saved = value; child.update(value); }
  }
  return { el: box, wide: true, update };
}

function control(name: string, type: Type, set: Setter): Control {
  const parts = members(type);
  const nullable = parts.some(p => p.kind === "null");
  const rest = parts.filter(p => p.kind !== "null");
  const only = rest.length === 1 ? rest[0] : undefined;
  const focused = (node: Element) => document.activeElement === node;

  const media = mediaKindOf(type);
  if (media) return mediaControl(name, media.kind, nullable, media.many, set);
  if (nullable && only && (only.kind === "array" || only.kind === "record" || only.kind === "boolean" || only.kind === "string"))
    return optionalControl(name, only, set);
  if (only?.kind === "record") return recordControl(name, only, set);
  if (rest.length && rest.every(p => p.kind === "literal")) {
    const select = el("select", "lsel");
    select.setAttribute("aria-label", name);
    if (nullable) select.add(new Option("null", ""));
    for (const p of rest) {
      const v = (p as { value: unknown }).value;
      select.add(new Option(String(v), JSON.stringify(v)));
    }
    select.addEventListener("change", () => set(select.value === "" ? null : JSON.parse(select.value)));
    const wrap = el("span", "lsel-wrap", select, icon(`<path d="M5 6.5 8 9.5 11 6.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`, 12));
    return { el: wrap, update(v) { select.value = v === null || v === undefined ? "" : JSON.stringify(v); } };
  }
  if (only?.kind === "boolean") {
    const button = el("button", "tog", el("i"), el("span"));
    button.type = "button";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-label", name);
    let on = false;
    button.addEventListener("click", () => set(!on));
    return { el: button, update(v) {
      on = v === true;
      button.setAttribute("aria-checked", String(on));
      button.lastElementChild!.textContent = String(on);
    } };
  }
  if (only?.kind === "number") {
    const input = el("input", "lnum");
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", name);
    if (nullable) input.placeholder = "null";
    const size = () => fitWidth(input, input.value || (nullable ? "null" : "0"));
    const commit = () => {
      const raw = input.value.trim();
      if (raw === "") { input.classList.toggle("bad", !nullable); if (nullable) set(null); size(); return; }
      const n = Number(raw);
      input.classList.toggle("bad", !Number.isFinite(n));
      if (Number.isFinite(n)) set(n);
      size();
    };
    input.addEventListener("input", commit);
    input.addEventListener("keydown", e => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const current = Number(input.value) || 0;
      const step = (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
      input.value = String(round2(current + step));
      commit();
    });
    input.addEventListener("blur", () => { if (input.classList.contains("bad")) { input.classList.remove("bad"); input.dispatchEvent(new Event("jv-sync")); } });
    let last: unknown;
    input.addEventListener("jv-sync", () => { input.value = typeof last === "number" ? String(last) : ""; size(); });
    return { el: input, update(v) {
      last = v;
      if (focused(input)) return;
      input.value = typeof v === "number" ? String(v) : "";
      size();
    } };
  }
  if (only?.kind === "string") {
    const input = name.includes(".") || name.includes("[") ? el("textarea", "ltxt tree-text") : el("input", "ltxt");
    if (input instanceof HTMLTextAreaElement) input.rows = 1;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", name);
    input.placeholder = "—";
    input.addEventListener("input", () => set(input.value));
    return { el: input, wide: true, update(v) {
      if (focused(input)) return;
      input.value = typeof v === "string" ? v : "";
    } };
  }
  if (only?.kind === "array" && members(only.item).every(p => p.kind === "string")) {
    let items: string[] = [];
    const add = el("input", "chip-add");
    add.placeholder = "+ add";
    add.autocomplete = "off";
    add.spellcheck = false;
    add.setAttribute("aria-label", `Add to ${name}`);
    const box = el("span", "chips");
    const commit = () => {
      const fresh = add.value.split(",").map(s => s.trim()).filter(Boolean);
      add.value = "";
      if (fresh.length) set([...items, ...fresh]);
    };
    add.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); }
      else if (e.key === "Backspace" && !add.value && items.length) set(items.slice(0, -1));
    });
    add.addEventListener("blur", commit);
    const draw = () => box.replaceChildren(...items.map((item, i) => {
      const x = el("button", "chip-x", icon(`<path d="M5 5l6 6M11 5l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`, 10));
      x.type = "button";
      x.setAttribute("aria-label", `Remove ${item}`);
      x.addEventListener("click", () => set(items.filter((_, j) => j !== i)));
      return el("span", "chip", el("span", "", item), x);
    }), add);
    return { el: box, wide: true, update(v) {
      const next = Array.isArray(v) ? v.map(String) : [];
      if (JSON.stringify(next) === JSON.stringify(items) && box.childElementCount) return;
      const refocus = focused(add);
      items = next;
      draw();
      if (refocus) add.focus();
    } };
  }
  if (only?.kind === "array") return listControl(name, only.item, set);
  const input = el("input", "ltxt mono");
  input.spellcheck = false;
  input.setAttribute("aria-label", name);
  input.addEventListener("input", () => {
    try { set(JSON.parse(input.value)); input.classList.remove("bad"); } catch { input.classList.add("bad"); }
  });
  return { el: input, wide: true, update(v) { if (!focused(input)) input.value = JSON.stringify(v ?? null); } };
}

// ── The board ───────────────────────────────────────────────────────────────

export type Layout = "wide" | "mid" | "tall";
interface Ctx { steps: Map<string, Step>; traced: boolean; last?: string; fired: Map<Group, { row: number; special: number }> }
type Updater = (ctx: Ctx) => void;
interface Stage { key: "input" | "guard" | "model" | "rules"; label: string; cards: HTMLElement[]; groups: Group[] }

function firedOf(g: Group, step: Step | undefined): { row: number; special: number } {
  const none = { row: -1, special: -1 };
  if (!step) return none;
  if (step.kind === "guard") return { row: step.matchedArm === "else" ? g.rows.findIndex(r => !r.test) : step.matchedArm, special: -1 };
  if (step.kind === "wait") {
    if (step.suspended || !step.matchedBranch) return none;
    return { row: g.rows.findIndex(r => r.edge === step.matchedBranch), special: -1 };
  }
  const branch = step.matchedBranch;
  const special = g.specials.findIndex(s => s.edge === branch);
  if (special >= 0) return { row: -1, special };
  return { row: g.rows.findIndex(r => r.edge === branch), special: -1 };
}

export function createBoard(root: HTMLElement) {
  let host: Host;
  let ups: Updater[] = [];
  let ctx: Ctx = { steps: new Map(), traced: false, fired: new Map() };
  let layout: Layout = "wide";
  let stageCount = 3;
  let dense = false;
  const links = document.createElementNS(SVGNS, "svg");
  links.setAttribute("class", "links");
  links.setAttribute("aria-hidden", "true");
  let refs: {
    prose?: HTMLElement; local?: HTMLElement;
    cards: Map<Decision, HTMLElement>; rules: Map<Decision, HTMLElement>;
    rows: Map<Decision, HTMLElement[]>; specials: Map<Decision, HTMLElement[]>;
    qEls: Map<string, HTMLElement>;
    ruleRefs: { el: HTMLElement; refs: Set<string> }[];
    groups: Group[]; readsLocal: Set<Group>;
  } = { cards: new Map(), rules: new Map(), rows: new Map(), specials: new Map(), qEls: new Map(), ruleRefs: [], groups: [], readsLocal: new Set() };
  const lastFired = new Map<string, string>();
  // Set by build() and replay(): the next update re-plays the fired row's entrance even if the route is unchanged.
  let replayNext = true;
  // Set ONLY by replay() (i.e. clicking Run): plays the signal-flow sweep once, then settles still.
  let signalNext = false;
  let signalTimer: number | undefined;

  function setCrossHighlight(names?: Set<string>) {
    refs.qEls.forEach((node, key) => node.classList.toggle("ref-hot", Boolean(names && names.has(key))));
    refs.ruleRefs.forEach(({ el: rowEl, refs: rset }) => {
      let match = false;
      if (names) for (const n of names) if (rset.has(n)) { match = true; break; }
      rowEl.classList.toggle("ref-hot", match);
    });
  }

  function wireCodeLink(elNode: HTMLElement, span?: { line: number; endLine?: number }, crossNames?: Set<string>) {
    elNode.addEventListener("mouseenter", () => {
      if (span) host.highlightLines(span);
      if (crossNames?.size) setCrossHighlight(crossNames);
    });
    elNode.addEventListener("mouseleave", () => {
      host.highlightLines(undefined);
      if (crossNames?.size) setCrossHighlight(undefined);
    });
    if (span) {
      elNode.addEventListener("click", e => {
        const target = e.target as HTMLElement;
        if (target.closest("input, textarea, select, button, .track")) return;
        host.jumpToLine(span.line, 1);
      });
    }
  }

  function wireTip(anchor: HTMLElement, getContent: () => HTMLElement | string | undefined) {
    anchor.addEventListener("mouseenter", () => {
      const c = getContent();
      if (c) host.showTip(anchor, c);
    });
    anchor.addEventListener("mouseleave", () => host.hideTip());
    anchor.addEventListener("focus", () => {
      const c = getContent();
      if (c) host.showTip(anchor, c);
    });
    anchor.addEventListener("blur", () => host.hideTip());
  }

  function header(tag: string, meta?: string | HTMLElement, ...extra: Node[]) {
    const kids: (Node | string)[] = [el("span", "tag", tag)];
    if (meta !== undefined && meta !== "") {
      kids.push(typeof meta === "string" ? el("span", "meta", meta) : meta);
    }
    kids.push(...extra);
    return el("header", "ch", ...kids);
  }

  // 01 INPUT: what the model reads, editable directly without quotes or noisy prefixes.
  function proseCard(fields: ResolvedField[]): HTMLElement {
    const card = el("article", "card prose");
    const dice = el("button", "dice", icon(DICE, 15));
    dice.type = "button";
    dice.setAttribute("aria-label", "Try another realistic case");
    dice.addEventListener("click", () => {
      dice.classList.remove("roll");
      void dice.offsetWidth;
      dice.classList.add("roll");
      host.dice();
    });
    const sections: HTMLElement[] = [];
    fields.forEach((f, i) => {
      const parts = members(f.type).filter(p => p.kind !== "null");
      const isText = parts.length === 1 && parts[0].kind === "string";
      const metaLabel = isText ? "" : typeName(f.type);
      let body: HTMLElement;
      if (isText) {
        const back = el("div", "q-back");
        back.setAttribute("aria-hidden", "true");
        const area = el("textarea", "q-edit");
        area.rows = 1;
        area.spellcheck = true;
        area.placeholder = "What the model reads…";
        area.setAttribute("aria-label", f.name);
        const mirror = () => { back.textContent = area.value + (area.value.endsWith("\n") ? "\u200b" : "") || " "; };
        area.addEventListener("input", () => { mirror(); host.setInput(f.name, area.value); });
        body = el("div", "quote", back, area);
        ups.push(() => {
          const v = host.input[f.name];
          const text = typeof v === "string" ? v : "";
          if (document.activeElement !== area && area.value !== text) { area.value = text; mirror(); }
          if (!back.childNodes.length) mirror();
        });
      } else {
        const c = control(f.name, f.type, v => host.setInput(f.name, v));
        body = el("div", "q-inline", c.el);
        ups.push(() => c.update(host.input[f.name]));
      }
      const span = host.fieldSpan(f.name);
      const head = i === 0
        ? header(f.name, metaLabel, dice)
        : el("div", "sub", el("span", "tag", f.name), ...(metaLabel ? [el("span", "meta", metaLabel)] : []));
      if (span) {
        head.classList.add("linkable");
        wireCodeLink(head, span, new Set([`input.${f.name}`]));
      }
      sections.push(head, el("div", "q-body", body));
    });
    if (!fields.length) sections.push(header("input", "", dice), el("div", "q-body empty", "Nothing reaches the model."));
    card.append(...sections);
    ups.push(() => {
      const chars = fields.reduce((a, f) => a + (containsMedia(f.type) ? 40 : String(host.input[f.name] ?? "").length), 0);
      card.dataset.size = chars <= 110 ? "xl" : chars <= 240 ? "l" : "m";
    });
    return card;
  }

  // LOCAL: facts that bypass the model, clean uniform rows.
  function localCard(fields: ResolvedField[]): HTMLElement {
    const card = el("article", "card local");
    const head = el("header", "lh", el("span", "badge", "LOCAL"));
    const rows = fields.map(f => {
      const c = control(f.name, f.type, v => host.setInput(f.name, v));
      ups.push(() => c.update(host.input[f.name]));
      const key = el("span", "k", f.name);
      const span = host.fieldSpan(f.name);
      const row = el("div", "fact" + (c.wide ? " wide" : ""), key, el("span", "v", c.el));
      if (span) {
        row.classList.add("linkable");
        wireCodeLink(row, span, new Set([`input.${f.name}`]));
      }
      return row;
    });
    card.append(head, el("div", "facts", ...rows));
    return card;
  }

  // 02 MODEL: clean stacked Decision Loop bars with inline question types and thresholds.
  function modelCard(g: Group): HTMLElement {
    const card = el("article", "card model");
    const meta = el("span", "meta");
    if (g.node.kind === "escalate") {
      const node = g.node;
      card.append(header(`escalate ${node.name}`, meta), el("p", "ask", node.ask.value));
      ups.push(c => {
        const step = c.steps.get(node.name);
        const text = !c.traced ? "" : step && step.kind === "escalate" ? (step.errorCode ? `error · ${step.errorCode}` : "") : "skipped";
        meta.textContent = text;
        meta.hidden = !text;
        card.classList.toggle("dim", c.traced && !step);
      });
      return card;
    }
    const node = g.node as Extract<Decision, { kind: "judge" }>;
    const list = el("div", "qs");
    for (const q of node.questions) list.append(question(node.name, q, g));
    card.append(header(`judge ${node.name}`, meta), list);
    ups.push(c => {
      const step = c.steps.get(node.name);
      const err = step?.kind === "judge" ? step.failure?.code : undefined;
      const text = err ? `error · ${err}` : !c.traced ? ""
        : !step || (step.kind === "judge" && !step.attempted) ? "skipped"
          : step.kind === "judge" && step.replayed ? "replayed" : "";
      meta.textContent = text;
      meta.hidden = !text;
      meta.classList.toggle("err", Boolean(err));
      card.classList.toggle("dim", c.traced && !step);
    });
    return card;
  }

  function gateNote(q: CompiledQuestion): HTMLElement | undefined {
    const parts: string[] = [];
    if (q.minConfidence !== undefined) parts.push(`conf ≥ ${q.minConfidence}`);
    if (q.minMargin !== undefined) parts.push(`margin ≥ ${q.minMargin}`);
    if (!parts.length) return undefined;
    const note = el("span", "q-gate", parts.join(" · "));
    wireTip(note, () => "Below this → on uncertain");
    return note;
  }

  function question(nodeName: string, q: CompiledQuestion, g: Group): HTMLElement {
    const levels = q.spec.type === "score" ? q.spec.criteria.length : 0;
    const typeLabel = q.spec.type === "bool" ? "bool" : q.spec.type === "score" ? `score 0–${levels - 1}`
      : `choice of ${Object.keys(q.spec.criteria).length}`;
    const nameEl = el("span", "q-name", q.name);
    const value = el("output", "q-val");
    const kindEl = el("span", "q-kind", typeLabel);
    const gate = gateNote(q);
    const meta = el("div", "q-meta", kindEl, ...(gate ? [el("span", "q-dot", "·"), gate] : []));
    const row = el("div", "q");
    row.classList.add("linkable");
    refs.qEls.set(q.name, row);
    wireCodeLink(row, q.span, new Set([q.name]));

    wireTip(nameEl, () => q.spec.instructions);
    const top = el("div", "q-top", nameEl, value);

    const hotOf = (c: Ctx) => {
      const f = c.fired.get(g);
      const test = f && f.row >= 0 ? g.rows[f.row]?.test : undefined;
      let hot = false;
      if (test) visitExpr(test, e => { if (e.kind === "name" && e.name === q.name) hot = true; });
      if (g.node.kind === "judge" && g.node.routing.kind === "match" && f && f.row >= 0 && g.node.routing.question.name === q.name) hot = true;
      return hot;
    };
    const confidentOf = (c: Ctx) => {
      const step = c.steps.get(nodeName);
      const a = step?.kind === "judge" ? step.answers[q.name] : undefined;
      return a ? a.confident : true;
    };

    if (q.spec.type === "bool") {
      const t = Math.max(q.minConfidence ?? 0, q.minMargin ?? 0);
      const marks = t > 0 ? [...new Set([(1 - t) / 2, (1 + t) / 2])] : [];
      const bar = slider(`${q.name}: probability of yes`, p => host.setAnswer(nodeName, q.name, { type: "bool", p }));
      const boolCriteria = q.spec.criteria;
      if (boolCriteria) wireTip(bar.el, () => tipContent("", `Yes: ${boolCriteria.true}`, `No: ${boolCriteria.false}`));
      row.classList.add("bool");
      row.append(top, meta, bar.el);
      ups.push(c => {
        const a = host.answer(nodeName, q);
        const p = a.type === "bool" ? a.p : 0;
        bar.set(p, marks);
        const conf = confidentOf(c);
        value.textContent = p.toFixed(2);
        row.classList.toggle("hot", hotOf(c));
        row.classList.toggle("low", c.traced && !conf);
      });
      return row;
    }

    // choice & score: stacked Decision Loop rows — each option has its own draggable bar + value.
    const keys = optionKeys(q);
    const criteria = q.spec.type === "score" ? q.spec.criteria : Object.values(q.spec.criteria);
    const probsNow = () => {
      const a = host.answer(nodeName, q);
      return a.type === "choice" || a.type === "score" ? a.probabilities : Object.fromEntries(keys.map(k => [k, 1 / keys.length]));
    };
    const isScore = q.spec.type === "score";
    const optRows = keys.map((k, i) => {
      const crit = String(criteria[i] ?? "");
      const lbl = isScore
        ? el("span", "opt-k lvl", el("b", "", k), el("span", "opt-c", crit))
        : el("span", "opt-k", k);
      const val = el("span", "opt-p");
      const bar = slider(`${q.name} = ${k}`, p => {
        host.setAnswer(nodeName, q.name, { type: q.spec.type as "choice" | "score", probabilities: withShare(probsNow(), k, p) });
      }, true);
      const orow = el("div", "opt-row", lbl, bar.el, val);
      if (!isScore && crit) wireTip(lbl, () => crit);
      lbl.addEventListener("click", () => {
        const probs = probsNow();
        const win = winnerOf(probs);
        if (k !== win) {
          host.setAnswer(nodeName, q.name, { type: q.spec.type as "choice" | "score",
            probabilities: { ...probs, [k]: probs[win], [win]: probs[k] } });
        }
      });
      return { k, orow, bar, val };
    });
    const list = el("div", isScore ? "opt-list levels" : "opt-list", ...optRows.map(o => o.orow));
    if (!isScore) list.style.setProperty("--lw", `${Math.min(16, Math.max(...keys.map(k => k.length)))}ch`);
    row.classList.add("multi");
    row.append(top, meta, list);
    const unit = el("span", "q-unit", "expected");
    const num = el("span", "", "");
    if (isScore) value.append(unit, num);
    ups.push(c => {
      const probs = probsNow();
      const win = winnerOf(probs);
      const expected = keys.reduce((a, k) => a + Number(k) * (probs[k] ?? 0), 0);
      if (isScore) num.textContent = expected.toFixed(2);
      else value.textContent = win;
      const passWin = passPoint(q, probs, win);
      for (const { k, orow, bar, val } of optRows) {
        const p = probs[k] ?? 0;
        const isWin = k === win;
        bar.set(p, isWin && passWin !== undefined ? [passWin] : []);
        val.textContent = p.toFixed(2);
        orow.classList.toggle("win", isWin);
      }
      row.classList.toggle("hot", hotOf(c));
      row.classList.toggle("low", c.traced && !confidentOf(c));
    });
    return row;
  }

  // 03 RULES: clean, standard & premium Decision Loop rows.
  function rulesCard(g: Group, single: boolean): HTMLElement {
    const node = g.node;
    const routing = node.kind === "judge" ? node.routing : undefined;
    const tag = node.kind === "guard" ? `guard ${node.name}` : node.kind === "escalate" ? `then ${node.name}`
      : routing?.kind === "match" ? `match ${routing.question.name}` : single ? "route" : `route ${node.name}`;
    const meta = node.kind === "escalate" ? "" : routing?.kind === "match" ? "one branch per option" : "first match wins";
    const card = el("article", "card rules");
    const list = el("ol", "rows");
    const rows = g.rows.map((r, i) => {
      const badgeLabel = r.kind === "when" ? "WHEN" : r.kind === "else" ? "ELSE" : r.kind === "then" ? "THEN" : r.kind === "special" ? "ON" : "CASE";
      const badge = el("span", `r-kw ${r.kind}`, badgeLabel);
      const expr = el("code", "r-expr");
      if (r.exprCode) expr.innerHTML = ruleHtml(r.kind === "special" ? "uncertain" : r.exprCode);
      else expr.innerHTML = `<span class="kw">${r.kind === "else" ? "otherwise" : "always"}</span>`;
      const stateIcon = el("span", "r-state", icon(CHECK_SVG, 12, "r-chk"));
      const to = el("span", "to", el("span", "arr", "→"), el("span", "dest", r.dest.label));
      // The destination floats at the top right: short rules stay on one line, long ones wrap beneath it.
      const li = el("li", "row linkable", badge, el("div", "r-body", el("span", "r-end", to, stateIcon), expr));
      li.dataset.idx = String(i + 1);
      wireCodeLink(li, r.span, r.refs);
      refs.ruleRefs.push({ el: li, refs: r.refs });
      list.append(li);
      return li;
    });
    card.append(header(tag, meta || undefined), list);
    const specials = g.specials.map(s => {
      const sp = el("li", "sp linkable", el("span", "sk", s.exprCode),
        el("span", "to", el("span", "arr", "→"), el("span", "dest", s.dest.label)),
        el("span", "r-state", icon(CHECK_SVG, 12, "r-chk")));
      wireCodeLink(sp, s.span);
      return sp;
    });
    if (specials.length) card.append(el("ol", "foot specials", ...specials));
    refs.rows.set(node, rows);
    refs.specials.set(node, specials);
    ups.push(c => {
      const step = c.steps.get(node.name);
      const f = c.fired.get(g) ?? { row: -1, special: -1 };
      const final = c.last === node.name;
      card.classList.toggle("dim", c.traced && !step);
      rows.forEach((li, i) => {
        const hot = i === f.row;
        const skipped = c.traced && f.row >= 0 && i > f.row;
        li.classList.toggle("hot", hot);
        li.classList.toggle("skipped", skipped);
        const to = li.querySelector<HTMLElement>(".to")!;
        to.classList.toggle("pill", hot);
        to.classList.toggle("final", hot && final && g.rows[i].dest.exit);
      });
      specials.forEach((sp, i) => {
        const hot = i === f.special;
        sp.classList.toggle("hot", hot);
        const to = sp.querySelector<HTMLElement>(".to")!;
        to.classList.toggle("pill", hot);
        to.classList.toggle("final", hot && final && g.specials[i].dest.exit);
      });
      const sig = f.row >= 0 ? `r${f.row}` : f.special >= 0 ? `s${f.special}` : "";
      if (sig && (replayNext || lastFired.get(node.name) !== sig)) {
        const target = f.row >= 0 ? rows[f.row] : specials[f.special];
        target.classList.remove("flash");
        void target.offsetWidth;
        target.classList.add("flash");
      }
      lastFired.set(node.name, sig);
    });
    return card;
  }

  const PROBE_MODES: { value: string; label: string; errorCode?: ProbeErrorCode; retryable?: boolean }[] = [
    { value: "ok", label: "Result (ok)" },
    { value: "timeout", label: "Error: timeout (retryable)", errorCode: "timeout", retryable: true },
    { value: "rate_limited", label: "Error: rate_limited (retryable)", errorCode: "rate_limited", retryable: true },
    { value: "source_error", label: "Error: source_error (retryable)", errorCode: "source_error", retryable: true },
    { value: "unsupported", label: "Error: unsupported (fatal)", errorCode: "unsupported", retryable: false },
    { value: "schema_violation", label: "Error: schema_violation (fatal)", errorCode: "schema_violation", retryable: false },
  ];

  function probeCard(g: Group): HTMLElement {
    const node = g.node as ProbeNode;
    const card = el("article", "card rules probe-card");
    const meta = el("span", "meta");
    const select = el("select", "lsel");
    select.setAttribute("aria-label", `${node.name} mock response`);
    for (const m of PROBE_MODES) select.add(new Option(m.label, m.value));
    let savedValue: unknown = initial(node.returns);
    const valueCtrl = control(node.name, node.returns, v => {
      savedValue = v;
      const cur = host.probeEntry(node);
      const usage = "usage" in cur ? cur.usage : undefined;
      host.setProbe(node.name, { value: v, ...(usage ? { usage } : {}) });
    });
    const details = el("details", "probe-details",
      el("summary", "probe-summary", "Response data"),
      el("div", "probe-editor", valueCtrl.el));
    details.addEventListener("toggle", () => relink());
    select.addEventListener("change", () => {
      const mode = PROBE_MODES.find(m => m.value === select.value);
      if (!mode || mode.value === "ok") {
        host.setProbe(node.name, { value: savedValue, usage: { cost: 0.002 } });
      } else {
        host.setProbe(node.name, { status: "error", code: mode.errorCode!, retryable: Boolean(mode.retryable) });
      }
    });
    const selWrap = el("span", "lsel-wrap", select,
      icon(`<path d="M5 6.5 8 9.5 11 6.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`, 12));
    const simBar = el("div", "probe-sim",
      el("div", "probe-sim-row", el("span", "probe-lbl", "Mock"), selWrap),
      details);

    const list = el("ol", "rows");
    const rows = g.rows.map((r, i) => {
      const badge = el("span", "r-kw then", "THEN");
      const expr = el("code", "r-expr");
      expr.innerHTML = ruleHtml(r.exprCode);
      const stateIcon = el("span", "r-state", icon(CHECK_SVG, 12, "r-chk"));
      const to = el("span", "to", el("span", "arr", "→"), el("span", "dest", r.dest.label));
      const li = el("li", "row linkable", badge, el("div", "r-body", el("span", "r-end", to, stateIcon), expr));
      li.dataset.idx = String(i + 1);
      wireCodeLink(li, r.span, r.refs);
      list.append(li);
      return li;
    });
    const specials = g.specials.map(s => {
      const sp = el("li", "sp linkable", el("span", "sk", s.exprCode),
        el("span", "to", el("span", "arr", "→"), el("span", "dest", s.dest.label)),
        el("span", "r-state", icon(CHECK_SVG, 12, "r-chk")));
      wireCodeLink(sp, s.span);
      return sp;
    });
    card.append(header(`probe ${node.name}`, meta), simBar, list, ...(specials.length ? [el("ol", "foot specials", ...specials)] : []));
    refs.rows.set(node, rows);
    refs.specials.set(node, specials);
    ups.push(c => {
      const entry = host.probeEntry(node);
      const errCode = typeof entry === "function" ? undefined : "code" in entry ? entry.code : "error" in entry ? entry.error : undefined;
      select.value = errCode ?? "ok";
      details.hidden = errCode !== undefined || typeof entry === "function";
      if (typeof entry !== "function" && "value" in entry) { savedValue = entry.value; valueCtrl.update(entry.value); }
      const step = c.steps.get(node.name);
      const f = c.fired.get(g) ?? { row: -1, special: -1 };
      const final = c.last === node.name;
      const err = step?.kind === "probe" ? step.errorCode : undefined;
      meta.textContent = err ? `error · ${err}` : !c.traced ? node.source : !step ? "skipped" : node.source;
      meta.classList.toggle("err", Boolean(err));
      card.classList.toggle("dim", c.traced && !step);
      rows.forEach((li, i) => {
        const hot = i === f.row;
        li.classList.toggle("hot", hot);
        const to = li.querySelector<HTMLElement>(".to")!;
        to.classList.toggle("pill", hot);
        to.classList.toggle("final", hot && final && g.rows[i].dest.exit);
      });
      specials.forEach((sp, i) => {
        const hot = i === f.special;
        sp.classList.toggle("hot", hot);
        const to = sp.querySelector<HTMLElement>(".to")!;
        to.classList.toggle("pill", hot);
        to.classList.toggle("final", hot && final && g.specials[i].dest.exit);
      });
    });
    return card;
  }

  function waitCard(g: Group): HTMLElement {
    const node = g.node as WaitNode;
    const card = el("article", "card rules wait-card");
    const meta = el("span", "meta");
    const storeStrip = el("div", "wait-store");
    const actions = el("div", "wait-actions");
    const ckptPre = el("pre", "ckpt-json");
    const ckptDetails = el("details", "ckpt-details",
      el("summary", "probe-summary", "Checkpoint JSON"),
      ckptPre);
    ckptDetails.addEventListener("toggle", () => relink());

    const list = el("ol", "rows");
    const rows = g.rows.map((r, i) => {
      const badge = el("span", "r-kw special", "ON");
      const expr = el("code", "r-expr");
      expr.innerHTML = ruleHtml(r.exprCode);
      const stateIcon = el("span", "r-state", icon(CHECK_SVG, 12, "r-chk"));
      const to = el("span", "to", el("span", "arr", "→"), el("span", "dest", r.dest.label));
      const li = el("li", "row linkable", badge, el("div", "r-body", el("span", "r-end", to, stateIcon), expr));
      li.dataset.idx = String(i + 1);
      wireCodeLink(li, r.span, r.refs);
      list.append(li);
      return li;
    });
    card.append(header(`wait ${node.name}`, meta), storeStrip, actions, list, ckptDetails);
    refs.rows.set(node, rows);
    refs.specials.set(node, []);

    const makeBtn = (label: string, kind: "primary" | "ghost", onClick: () => void) => {
      const b = el("button", `wait-btn ${kind}`, label);
      b.type = "button";
      b.addEventListener("click", onClick);
      return b;
    };

    ups.push(c => {
      const step = c.steps.get(node.name);
      const ckpt = host.checkpoint?.currentNode === node.name ? host.checkpoint : undefined;
      const f = c.fired.get(g) ?? { row: -1, special: -1 };
      const final = c.last === node.name && !ckpt;
      const suspended = Boolean(ckpt);
      card.classList.toggle("suspended", suspended);
      card.classList.toggle("dim", c.traced && !step && !suspended);
      meta.textContent = suspended
        ? `suspended · ${ckpt!.resumes}${host.flow.maxResumes !== undefined ? `/${host.flow.maxResumes}` : ""} resumes`
        : !c.traced ? "durable pause"
        : !step ? "skipped"
        : step.kind === "wait" && step.matchedBranch ? `resumed · ${step.matchedBranch.replace(/^on /, "")}` : "durable pause";
      meta.classList.toggle("live", suspended);

      // Show durable store values when suspended or flow declares store.
      const storeObj = ckpt?.store ?? (host.flow.store?.kind === "record"
        ? Object.fromEntries(host.flow.store.fields.map(fld => [fld.name, fld.default ?? null])) : undefined);
      if (storeObj && Object.keys(storeObj).length) {
        storeStrip.hidden = false;
        storeStrip.replaceChildren(
          el("span", "wait-store-lbl", "store"),
          ...Object.entries(storeObj).map(([k, v]) =>
            el("span", "store-pill", el("span", "sk", `${k}: `), el("span", "sv", JSON.stringify(v)))),
        );
      } else {
        storeStrip.hidden = true;
      }

      if (suspended) {
        actions.hidden = false;
        const btns: HTMLElement[] = [];
        if (node.timer) btns.push(makeBtn("Timer", "primary", () => host.resume({ kind: "timer" })));
        for (const ev of node.events) {
          btns.push(makeBtn(`Event "${ev.name}"`, "primary", () => host.resume({
            kind: "event",
            name: ev.name,
            ...(ev.payloadType ? { payload: host.eventPreset(ev.name, ev.payloadType) } : {}),
          })));
        }
        if (node.onDeadline) btns.push(makeBtn("Deadline", "ghost", () => host.resume({ kind: "deadline" })));
        btns.push(makeBtn("Cancel", "ghost", () => host.resume({ kind: "cancel" })));
        if (ckpt!.resumes > 0) btns.push(makeBtn("Reset", "ghost", () => host.restart()));
        actions.replaceChildren(...btns);
        ckptDetails.hidden = false;
        ckptPre.textContent = JSON.stringify(ckpt, null, 2);
      } else if (host.resumed) {
        actions.hidden = false;
        actions.replaceChildren(makeBtn("Restart from start", "ghost", () => host.restart()));
        ckptDetails.hidden = true;
      } else {
        actions.hidden = true;
        ckptDetails.hidden = true;
      }

      rows.forEach((li, i) => {
        const hot = i === f.row;
        li.classList.toggle("hot", hot);
        li.classList.toggle("skipped", false);
        const to = li.querySelector<HTMLElement>(".to")!;
        to.classList.toggle("pill", hot);
        to.classList.toggle("final", hot && final && g.rows[i].dest.exit);
      });
    });
    return card;
  }

  function build(next: Host) {
    host = next;
    ups = [];
    const flow = host.flow;
    const { groups, facts, prose, readsLocal } = shape(flow);
    refs = { cards: new Map(), rules: new Map(), rows: new Map(), specials: new Map(), qEls: new Map(), ruleRefs: [], groups, readsLocal };
    const pre = groups.filter(g => g.node.kind === "probe" || g.node.kind === "guard");
    const calls = groups.filter(g => g.node.kind === "judge" || g.node.kind === "escalate");
    const waits = groups.filter(g => g.node.kind === "wait");
    const stages: Stage[] = [];
    const inputCards: HTMLElement[] = [];
    if (prose.length || !facts.length) { refs.prose = proseCard(prose); inputCards.push(refs.prose); }
    else refs.prose = undefined;
    if (facts.length) { refs.local = localCard(facts); inputCards.push(refs.local); } else refs.local = undefined;
    for (const binding of flow.bindings ?? []) {
      const label = el("code", "selector-code");
      label.innerHTML = ruleHtml("let " + binding.name + " = " + describeExpr(binding.value));
      const card = el("article", "card selector linkable", label);
      wireCodeLink(card, binding.span);
      inputCards.push(card);
    }
    stages.push({ key: "input", label: "INPUT", cards: inputCards, groups: [] });
    const single = calls.length + pre.length <= 1 || (calls.length === 1 && !pre.length);
    const makePreCard = (g: Group, isSingle: boolean) => {
      const c = g.node.kind === "probe" ? probeCard(g) : rulesCard(g, isSingle);
      refs.cards.set(g.node, c);
      refs.rules.set(g.node, c);
      return c;
    };
    const makeWaitCard = (g: Group) => {
      const c = waitCard(g);
      refs.cards.set(g.node, c);
      refs.rules.set(g.node, c);
      return c;
    };
    if (pre.length && calls.length) {
      const label = pre.some(g => g.node.kind === "probe") ? "PROBE & GUARD" : "GUARD";
      stages.push({ key: "guard", label, groups: pre, cards: pre.map(g => makePreCard(g, single)) });
    }
    if (calls.length) {
      stages.push({ key: "model", label: "MODEL", groups: calls, cards: calls.map(g => { const c = modelCard(g); refs.cards.set(g.node, c); return c; }) });
      const ruleGroups = [...calls, ...waits];
      stages.push({
        key: "rules",
        label: waits.length ? "RULES & WAIT" : "RULES",
        groups: ruleGroups,
        cards: [
          ...calls.map(g => { const c = rulesCard(g, calls.length === 1 && !waits.length); refs.rules.set(g.node, c); return c; }),
          ...waits.map(g => makeWaitCard(g)),
        ],
      });
    } else {
      const all = [...pre, ...waits];
      stages.push({
        key: "rules",
        label: waits.length ? "RULES & WAIT" : "RULES",
        groups: all,
        cards: [
          ...pre.map(g => makePreCard(g, pre.length === 1 && !waits.length)),
          ...waits.map(g => makeWaitCard(g)),
        ],
      });
    }
    stageCount = stages.length;
    // Long rule expressions need a wider rules card than a three-column row can give them.
    dense = groups.some(g => g.rows.some(r => r.exprCode.length > 72));
    const cols = el("div", "cols");
    stages.forEach((s, i) => {
      if (i) {
        const v = el("div", "vlink");
        v.innerHTML = `<svg width="12" height="34" viewBox="0 0 12 34" aria-hidden="true"><circle cx="6" cy="4" r="3"/><path d="M6 7V25"/><path class="hd" d="M6 31 1.5 22 6 24.5 10.5 22Z"/></svg>`;
        const reached = s.groups;
        ups.push(c => v.classList.toggle("on", c.traced && (reached.length === 0 || reached.some(g => c.steps.has(g.node.name)))));
        cols.append(v);
      }
      const eyebrow = el("div", "eyebrow", el("span", "num", String(i + 1).padStart(2, "0")), s.label);
      const col = el("section", `col col-${s.key}`, eyebrow, el("div", "cards", ...s.cards));
      wireDrag(col, eyebrow, s.key);
      for (const card of s.cards) {
        const h = card.querySelector<HTMLElement>(":scope > header.ch");
        if (h) wireDrag(col, h, s.key);
      }
      cols.append(col);
    });
    if (refs.local) {
      const lh = refs.local.querySelector<HTMLElement>(":scope > header.lh");
      if (lh) wireDrag(refs.local, lh, "local");
    }
    root.replaceChildren(links, cols);
    root.dataset.stages = String(stageCount);
    root.classList.toggle("has-bypass", Boolean(refs.local && calls.some(g => readsLocal.has(g))));
    applyOffsets(false);
    replayNext = true;
    update(host);
    return stageCount;
  }

  // ── Free box dragging (01 / 02 / 03 / 04 + LOCAL) ───────────────────────
  const offsets = new Map<string, { x: number; y: number }>();
  const draggables = new Map<string, HTMLElement>();
  let topZ = 2;

  function syncMoved() {
    let any = false;
    offsets.forEach(o => { if (Math.abs(o.x) > 0.5 || Math.abs(o.y) > 0.5) any = true; });
    root.classList.toggle("has-moved", any);
    root.dispatchEvent(new CustomEvent("jevy-moved", { detail: { moved: any } }));
  }

  function applyOffsets(animate: boolean) {
    draggables.forEach((node, key) => {
      const o = offsets.get(key) ?? { x: 0, y: 0 };
      node.classList.toggle("resetting", animate);
      node.style.transform = o.x || o.y ? `translate3d(${o.x}px, ${o.y}px, 0)` : "";
      if (!o.x && !o.y) node.style.zIndex = "";
    });
    syncMoved();
    if (animate) {
      const start = performance.now();
      const tick = () => {
        drawLinks();
        if (performance.now() - start < 320) requestAnimationFrame(tick);
        else draggables.forEach(n => n.classList.remove("resetting"));
      };
      requestAnimationFrame(tick);
    } else {
      relink();
    }
  }

  function resetPositions(animate = true) {
    offsets.clear();
    applyOffsets(animate);
  }

  function wireDrag(target: HTMLElement, handle: HTMLElement, key: string) {
    draggables.set(key, target);
    handle.classList.add("drag-handle");
    handle.addEventListener("dblclick", e => {
      if ((e.target as HTMLElement).closest("button, input, select, textarea")) return;
      if (offsets.size) { e.preventDefault(); resetPositions(true); }
    });
    handle.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button, input, select, textarea")) return;
      const sx = e.clientX, sy = e.clientY;
      const start = offsets.get(key) ?? { x: 0, y: 0 };
      let moved = false;
      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) {
          moved = true;
          handle.setPointerCapture(e.pointerId);
          target.classList.remove("resetting");
          target.classList.add("dragging");
          document.body.classList.add("dragging-box");
          target.style.zIndex = String(++topZ);
          host.hideTip();
        }
        const next = { x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
        offsets.set(key, next);
        target.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
        syncMoved();
        relink();
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (moved) {
          if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
          target.classList.remove("dragging");
          document.body.classList.remove("dragging-box");
          // Suppress the click immediately following a drag.
          const swallow = (ce: MouseEvent) => { ce.stopPropagation(); ce.preventDefault(); };
          handle.addEventListener("click", swallow, { capture: true, once: true });
          setTimeout(() => handle.removeEventListener("click", swallow, { capture: true }), 50);
          relink();
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  function update(next: Host) {
    host = next;
    const trace = host.trace;
    const steps = new Map<string, Step>();
    let last: string | undefined;
    for (const s of trace?.steps ?? []) if (s.kind !== "return") { steps.set(s.nodeId, s); last = s.nodeId; }
    const fired = new Map<Group, { row: number; special: number }>();
    for (const g of refs.groups) fired.set(g, firedOf(g, steps.get(g.node.name)));
    ctx = { steps, traced: Boolean(trace), last, fired };
    for (const u of ups) u(ctx);
    replayNext = false;
    relink();
  }

  // ── Connectors (follow freely dragged boxes in any direction) ───────────
  let frame = 0;
  function relink() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(drawLinks);
  }
  function drawLinks() {
    const moved = root.classList.contains("has-moved");
    if (layout === "tall" && !moved) {
      links.innerHTML = "";
      links.removeAttribute("width");
      links.removeAttribute("height");
      markArrivals(new Map(), 0);
      return;
    }
    const base = root.getBoundingClientRect();
    links.setAttribute("width", String(root.scrollWidth));
    links.setAttribute("height", String(root.scrollHeight));
    const box = (node: Element) => {
      const r = node.getBoundingClientRect();
      return { l: r.left - base.left, r: r.right - base.left, t: r.top - base.top, b: r.bottom - base.top, w: r.width, h: r.height };
    };
    const ON = "var(--path)", OFF = "var(--link-off)", SLATE = "var(--slate)";
    const out: string[] = [];
    const n = (v: number) => Math.round(v * 10) / 10;
    // Signal flow: each active connector carries a luminous pulse, staggered input → model → rules → exit.
    let seg = 0;
    const arrivals = new Map<Element, number>();
    const reached = (node: Element | undefined, before: number) => {
      if (!node || seg === before) return;
      arrivals.set(node, Math.max(arrivals.get(node) ?? 0, (seg - 1) * PULSE_STEP + PULSE_TRAVEL * 0.8));
    };
    const pulse = (d: string, len: number) => {
      const dash = Math.min(22, Math.max(6, len * 0.55));
      const vars = `--len:${n(len)};--dash:${n(dash)};animation-delay:${seg++ * PULSE_STEP}ms`;
      const arr = `${n(dash)} ${n(len + dash + 12)}`;
      out.push(`<path class="pulse glow" d="${d}" stroke-dasharray="${arr}" style="${vars}"/>` +
        `<path class="pulse core" d="${d}" stroke-dasharray="${arr}" style="${vars}"/>`);
    };
    const dot = (x: number, y: number, c: string) => `<circle cx="${n(x)}" cy="${n(y)}" r="3" fill="${c}" stroke="var(--canvas)" stroke-width="2"/>`;
    const head = (x: number, y: number, rot: number, c: string) =>
      `<path d="M0 0 L-9 -4.5 L-6.5 0 L-9 4.5 Z" fill="${c}" stroke="${c}" stroke-width="0.75" stroke-linejoin="round" transform="translate(${n(x)} ${n(y)}) rotate(${rot})"/>`;
    const elbowH = (x1: number, y1: number, x2: number, y2: number, on: boolean) => {
      const c = on ? ON : OFF;
      const dir = x2 >= x1 ? 1 : -1;
      const mx = (x1 + x2) / 2, rr = Math.min(8, Math.abs(y2 - y1) / 2, Math.abs(x2 - x1) / 2), s = Math.sign(y2 - y1);
      const d = Math.abs(y2 - y1) < 1 ? `M${n(x1)} ${n(y1)} H${n(x2 - dir * 5)}`
        : `M${n(x1)} ${n(y1)} H${n(mx - dir * rr)} Q${n(mx)} ${n(y1)} ${n(mx)} ${n(y1 + s * rr)} V${n(y2 - s * rr)} Q${n(mx)} ${n(y2)} ${n(mx + dir * rr)} ${n(y2)} H${n(x2 - dir * 5)}`;
      out.push(`<path d="${d}" stroke="${c}" stroke-width="1.75" stroke-linecap="round" fill="none"/>` + dot(x1, y1, c) + head(x2, y2, dir > 0 ? 0 : 180, c));
      if (on) pulse(d, Math.abs(x2 - x1) + Math.abs(y2 - y1));
    };
    const elbowV = (x1: number, y1: number, x2: number, y2: number, on: boolean) => {
      const c = on ? ON : OFF;
      const dir = y2 >= y1 ? 1 : -1;
      const my = (y1 + y2) / 2, rr = Math.min(8, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2), s = Math.sign(x2 - x1);
      const d = Math.abs(x2 - x1) < 1 ? `M${n(x1)} ${n(y1)} V${n(y2 - dir * 5)}`
        : `M${n(x1)} ${n(y1)} V${n(my - dir * rr)} Q${n(x1)} ${n(my)} ${n(x1 + s * rr)} ${n(my)} H${n(x2 - s * rr)} Q${n(x2)} ${n(my)} ${n(x2)} ${n(my + dir * rr)} V${n(y2 - dir * 5)}`;
      out.push(`<path d="${d}" stroke="${c}" stroke-width="1.75" stroke-linecap="round" fill="none"/>` + dot(x1, y1, c) + head(x2, y2, dir > 0 ? 90 : -90, c));
      if (on) pulse(d, Math.abs(x2 - x1) + Math.abs(y2 - y1));
    };
    const mid = (node: Element) => { const b = box(node); return b.t + b.h / 2; };
    const within = (y: number, b: { t: number; b: number }) => clamp(y, b.t + 28, b.b - 28);
    const connect = (s: ReturnType<typeof box>, t: ReturnType<typeof box>, on: boolean, yPref?: number, yTargetPref?: number) => {
      if (t.l > s.r + 4) {
        const y2 = within(yTargetPref ?? yPref ?? (s.t + s.h / 2), t);
        const y1 = within(yPref ?? y2, s);
        elbowH(s.r, y1, t.l - 3, y2, on);
      } else if (moved && s.l > t.r + 4) {
        const y2 = within(yTargetPref ?? yPref ?? (s.t + s.h / 2), t);
        const y1 = within(yPref ?? y2, s);
        elbowH(s.l, y1, t.r + 3, y2, on);
      } else if (moved && t.t > s.b + 4) {
        elbowV(s.l + s.w / 2, s.b, t.l + t.w / 2, t.t - 3, on);
      } else if (moved && s.t > t.b + 4) {
        elbowV(s.l + s.w / 2, s.t, t.l + t.w / 2, t.b + 3, on);
      } else if (on) {
        seg++; // Stacked columns hand off through the .vlink arrow; keep the signal's rhythm anyway.
      }
    };

    const { groups } = refs;
    const traced = ctx.traced;
    const first = groups[0];
    const source = refs.prose ?? refs.local;
    const firstCard = first && refs.cards.get(first.node);
    if (source && firstCard) {
      const s = box(source), t = box(firstCard);
      const headY = source === refs.prose ? s.t + Math.min(s.h / 2, 46 + (s.h - 46) / 2) : s.t + s.h / 2;
      connect(s, t, traced, headY);
      if (seg) { arrivals.set(source, 0); reached(firstCard, 0); }
    }
    for (const g of groups) {
      const f = ctx.fired.get(g);
      if (g.node.kind === "guard" || g.node.kind === "probe") {
        const rows = refs.rows.get(g.node) ?? [];
        const specials = refs.specials.get(g.node) ?? [];
        const from = refs.cards.get(g.node);
        const linkBranch = (r: Branch, rowEl: HTMLElement | undefined, active: boolean) => {
          if (r.dest.exit || !rowEl) return;
          const target = groups.find(x => x.node.name === r.dest.label);
          const card = target && refs.cards.get(target.node);
          if (!card || !from || card === from) return;
          const s = box(from), t = box(card);
          const y = mid(rowEl);
          const before = seg;
          connect(s, t, active, y, within(y, t));
          reached(card, before);
        };
        g.rows.forEach((r, i) => linkBranch(r, rows[i], traced && f?.row === i));
        g.specials.forEach((r, i) => linkBranch(r, specials[i], traced && f?.special === i));
        continue;
      }
      if (g.node.kind === "wait") continue;
      const card = refs.cards.get(g.node), rules = refs.rules.get(g.node);
      if (!card || !rules || card === rules) continue;
      const s = box(card), t = box(rules);
      const rows = refs.rows.get(g.node) ?? [], specials = refs.specials.get(g.node) ?? [];
      const hot = f && f.row >= 0 ? rows[f.row] : f && f.special >= 0 ? specials[f.special] : undefined;
      const y = hot ? mid(hot) : within(s.t + 46 + (s.h - 46) / 2, t);
      const step = ctx.steps.get(g.node.name);
      const called = traced && step !== undefined && (step.kind === "judge" || step.kind === "escalate") && step.attempted;
      const before = seg;
      connect(s, t, called, within(y, s), y);
      reached(rules, before);
    }
    const reader = groups.find(g => g.node.kind !== "guard" && refs.readsLocal.has(g));
    const rules = reader && refs.rules.get(reader.node);
    if (refs.local && rules && (layout === "wide" || moved)) {
      const l = box(refs.local), t = box(rules);
      const cols = [...root.querySelectorAll(".col")].map(c => box(c).b);
      const bottom = Math.max(...cols, l.b, t.b);
      const x1 = l.l + l.w / 2, x2 = t.l + Math.min(96, t.w / 3), y = bottom + 34, tip = t.b + 6;
      const dir = x2 >= x1 ? 1 : -1;
      const rr = Math.min(10, Math.abs(x2 - x1) / 2);
      const path = Math.abs(x2 - x1) < 2
        ? `M${n(x1)} ${n(l.b + 4)} V${n(tip + 5)}`
        : `M${n(x1)} ${n(l.b + 4)} V${n(y - rr)} Q${n(x1)} ${n(y)} ${n(x1 + dir * rr)} ${n(y)} H${n(x2 - dir * rr)} Q${n(x2)} ${n(y)} ${n(x2)} ${n(y - rr)} V${n(tip + 5)}`;
      out.push(`<path d="${path}" fill="none" stroke="${SLATE}" stroke-width="1.75" stroke-dasharray="5 5"${traced ? ` class="march"` : ""}/>`);
      out.push(dot(x1, l.b, SLATE) + head(x2, tip, -90, SLATE));
      const model = root.querySelector(".col-model");
      const lx = moved ? (x1 + x2) / 2 : (model ? box(model).l + box(model).w / 2 : (x1 + x2) / 2), lw = 152;
      out.push(`<rect x="${n(lx - lw / 2)}" y="${n(y - 11)}" width="${lw}" height="22" rx="11" fill="var(--canvas)" stroke="var(--hair-2)"/>` +
        `<text x="${n(lx)}" y="${n(y + 3.8)}" text-anchor="middle" class="bypass">bypasses the model</text>`);
    }
    links.innerHTML = out.join("");
    markArrivals(arrivals, seg);
  }

  // Each card the signal reaches lights up once when Run executes; otherwise the board stays completely calm.
  function markArrivals(arrivals: Map<Element, number>, segments: number) {
    let last = 0;
    root.querySelectorAll<HTMLElement>(".card").forEach(card => {
      const at = arrivals.get(card);
      if (at === undefined) { delete card.dataset.sig; card.style.removeProperty("--arrive"); return; }
      card.dataset.sig = at === 0 ? "emit" : "recv";
      card.style.setProperty("--arrive", `${Math.round(at)}ms`);
      last = Math.max(last, at);
    });
    root.style.setProperty("--exit-delay", `${Math.round(last + 300)}ms`);
    if (signalNext) {
      signalNext = false;
      clearTimeout(signalTimer);
      root.classList.remove("signal-run");
      if (segments > 0) {
        void root.offsetWidth;
        root.classList.add("signal-run");
        signalTimer = window.setTimeout(() => { root.classList.remove("signal-run"); }, Math.round(last + 2600));
      }
    }
  }

  return {
    build,
    update,
    relink,
    resetPositions,
    /** Re-play the signal-flow sweep and fired row entrance once (called when Run finishes). */
    replay() { replayNext = true; signalNext = true; },
    get stages() { return stageCount; },
    get dense() { return dense; },
    setLayout(next: Layout) {
      layout = next;
      root.dataset.layout = next;
      relink();
    },
  };
}
