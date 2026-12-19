// The playground: edit a flow on the left, play with its diagram on the right. Every value on the diagram is
// a control and re-routes locally on each change; Cmd+Enter runs live with your provider key saved locally.
import {
  compileFlow, formatDiagnostic, formatTrace, geminiAdapter, mockAdapter, mockProbeAdapter, openAIAdapter, openRouterAdapter,
  renderFlowSvg, resumeFlow, startFlow, type Checkpoint, type CompiledFlow, type CompiledNode, type CompiledQuestion,
  type Diagnostic, type ExecutionTrace, type JudgmentAdapter, type MockAnswer, type MockProbeEntry, type MockScript,
  type ResumeInput,
} from "../src/index.js";
import { isMediaKind, mediaAccepts, MEDIA_KINDS, mimeEssence, parseDataUrl, validate, type Type } from "../src/types.js";
import { createBoard, initialValue, optionKeys, type Host } from "./board.js";
import { highlightLines } from "./highlight.js";
import { EVENT_PRESETS, FIXTURE_LABELS, MORE_SCENARIOS, RANDOM_POOLS } from "./scenarios.js";

export interface Example {
  id: string; title: string; file: string; source: string; input: Record<string, unknown>; script: MockScript;
  custom?: boolean;
}

type Answers = Record<string, Record<string, MockAnswer>>;
type Probes = Record<string, MockProbeEntry>;
type ProbeNode = Extract<CompiledNode, { kind: "probe" }>;
interface Scenario { label: string; input: Record<string, unknown>; judge: Answers; probe?: Probes }
interface State {
  base: Example;
  deck: Scenario[];
  order: number[];
  cursor: number;
  source: string;
  flow?: CompiledFlow;
  diagnostics: Diagnostic[];
  input: Record<string, unknown>;
  judge: Answers;
  probe: Probes;
  live?: ExecutionTrace;
  liveCheckpoint?: Checkpoint;
  liveError?: string;
}

interface StoredWorkspace {
  activeId?: string;
  custom: { id: string; title: string; source: string; input: Record<string, unknown>; judge: Answers; probe?: Probes }[];
  edits: Record<string, { source: string; input: Record<string, unknown>; judge: Answers; probe?: Probes }>;
}

const MODELS = [
  { provider: "openrouter", label: "OpenRouter", model: "typesafe/jev-1.14", name: "Jev 1.14" },
  { provider: "openrouter", label: "OpenRouter", model: "openai/gpt-6-luna-decisions", name: "Luna" },
  { provider: "openrouter", label: "OpenRouter", model: "google/gemini-decision-1", name: "Gemini Decision 1" },
  { provider: "openai", label: "OpenAI", model: "gpt-6-luna", name: "gpt-6-luna" },
  { provider: "gemini", label: "Gemini", model: "gemini-decision-1", name: "gemini-decision-1" },
] as const;

const BLANK_FLOW = `flow Untitled 0.2.0 {
  max_calls: 1
}

input {
  message: string
}

output: "escalate" | "auto_reply" | "review"
start -> classify

judge classify {
  state: [input.message]
  needs_human: bool {
    ask: "Does this message need a person to step in?"
    min_confidence: 0.6
  }

  on uncertain -> return "review"
  on error -> return "review"
  route {
    when needs_human -> return "escalate"
    else -> return "auto_reply"
  }
}
`;

const STORAGE_KEY = "jevy-workspace-v1";
const KEY_PREFIX = "jevy-api-key:";
const PROVIDER_KEY = "jevy-provider-v1";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ms = (value: number) => value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`;
const money = (usd: number) => "$" + (usd === 0 ? "0" : String(Number(usd.toPrecision(2))));

function loadStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch { return fallback; }
}
function saveStorage(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function loadApiKey(provider: string): string {
  try { return localStorage.getItem(KEY_PREFIX + provider) ?? ""; } catch { return ""; }
}
function saveApiKey(provider: string, key: string) {
  try {
    if (key) localStorage.setItem(KEY_PREFIX + provider, key);
    else localStorage.removeItem(KEY_PREFIX + provider);
  } catch {}
}

// ── Picked files stay in this session ────────────────────────────────────
// Inline media (`{ data, mimeType }` or a `data:` URL) that the page itself ships, in fixtures and
// scenarios, may persist. Bytes from the file picker never reach localStorage: a reload drops them.
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const inlinePayload = (value: Record<string, unknown>): string | undefined =>
  typeof value.data === "string" && typeof value.mimeType === "string" ? value.data
    : typeof value.url === "string" && /^data:/i.test(value.url) ? value.url : undefined;
function isMediaMimePayload(value: Record<string, unknown>): boolean {
  const raw = typeof value.mimeType === "string" ? value.mimeType
    : typeof value.url === "string" ? parseDataUrl(value.url)?.mimeType : undefined;
  const essence = raw === undefined ? undefined : mimeEssence(raw);
  return essence !== undefined && MEDIA_KINDS.some(kind => mediaAccepts(kind, essence));
}

function collectInline(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) value.forEach(item => collectInline(item, into));
  else if (isObject(value)) {
    const payload = inlinePayload(value);
    if (payload !== undefined) into.add(payload);
    else Object.values(value).forEach(child => collectInline(child, into));
  }
  return into;
}

/** A copy of `value` without picked inline media bytes other than `shipped` ones, guided by the
 * compiled input type so ordinary `{ data, mimeType }` records persist untouched. Dropped list items
 * disappear; dropped fields are omitted, so an optional media input reloads as empty. */
function withoutPickedMedia(value: unknown, shipped: ReadonlySet<string>, type?: Type): unknown {
  if (type) {
    if (isMediaKind(type.kind)) {
      if (isObject(value)) {
        const payload = inlinePayload(value);
        if (payload !== undefined) return shipped.has(payload) ? value : undefined;
      }
      return value;
    }
    if (type.kind === "array" && Array.isArray(value))
      return value.map(item => withoutPickedMedia(item, shipped, type.item)).filter(item => item !== undefined);
    if (type.kind === "record" && isObject(value)) {
      const fields = new Map(type.fields.map(field => [field.name, field.type]));
      return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
        const kept = withoutPickedMedia(child, shipped, fields.get(key));
        return kept === undefined ? [] : [[key, kept]];
      }));
    }
    if (type.kind === "union") {
      const member = type.members.find(m => validate(m, value, "input").ok);
      if (member) return withoutPickedMedia(value, shipped, member);
      if (isObject(value) && type.members.some(m => isMediaKind(m.kind))) {
        const payload = inlinePayload(value);
        if (payload !== undefined) return shipped.has(payload) ? value : undefined;
      }
      return value;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => withoutPickedMedia(item, shipped)).filter(item => item !== undefined);
  if (!isObject(value)) return value;
  const payload = inlinePayload(value);
  if (payload !== undefined && isMediaMimePayload(value)) return shipped.has(payload) ? value : undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
    const kept = withoutPickedMedia(child, shipped);
    return kept === undefined ? [] : [[key, kept]];
  }));
}

function flowTitleFromSource(src: string, fallback: string): string {
  const m = src.match(/^\s*flow\s+([A-Za-z_]\w*)/m);
  if (!m) return fallback;
  return m[1].replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

function findFieldSpan(source: string, name: string): { line: number; endLine?: number } | undefined {
  const lines = source.split("\n");
  let inInput = false;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!inInput && /^\s*input\s*\{/.test(l)) { inInput = true; depth = 1; continue; }
    if (inInput) {
      for (const ch of l) { if (ch === "{") depth++; else if (ch === "}") depth--; }
      if (new RegExp(`^\\s*${name}\\s*:`).test(l)) return { line: i + 1, endLine: i + 1 };
      if (depth <= 0) break;
    }
  }
  return undefined;
}

function shuffle(length: number, keepFirst?: number): number[] {
  const out = Array.from({ length }, (_, i) => i);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  if (keepFirst !== undefined && out.length > 1 && out[0] === keepFirst) [out[0], out[1]] = [out[1], out[0]];
  return out;
}

function normalizeProbes(raw?: Record<string, MockProbeEntry | MockProbeEntry[]>): Probes {
  const out: Probes = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) out[k] = Array.isArray(v) ? v[0] : v;
  return out;
}

function fresh(base: Example, saved?: { source: string; input: Record<string, unknown>; judge: Answers; probe?: Probes }): State {
  const baseProbes = normalizeProbes(base.script.probe);
  const patch = (s: { label: string; input: Record<string, unknown>; judge: Answers; probe?: Probes }): Scenario =>
    ({ label: s.label, input: { ...base.input, ...s.input }, judge: s.judge, probe: s.probe ? { ...baseProbes, ...s.probe } : baseProbes });
  const deck: Scenario[] = [
    { label: FIXTURE_LABELS[base.id] ?? "Example", input: base.input, judge: (base.script.judge ?? {}) as Answers, probe: baseProbes },
    ...(MORE_SCENARIOS[base.id] ?? []).map(patch),
    ...(RANDOM_POOLS[base.id] ?? []).map(patch),
  ];
  const state: State = {
    base, deck, order: shuffle(deck.length, 0), cursor: 0,
    source: saved?.source ?? base.source,
    diagnostics: [],
    input: clone(saved?.input ?? deck[0].input),
    judge: clone(saved?.judge ?? deck[0].judge),
    probe: clone(saved?.probe ?? deck[0].probe ?? {}),
  };
  compile(state);
  return state;
}

function compile(state: State): boolean {
  const result = compileFlow(state.source);
  if (!result.ok) { state.diagnostics = result.diagnostics; return false; }
  state.flow = result.flow;
  state.diagnostics = result.warnings;
  return true;
}

const hasErrors = (s: State) => s.diagnostics.some(d => d.severity === "error");

function answerFor(state: State, node: string, q: CompiledQuestion): MockAnswer {
  const stored = state.judge[node]?.[q.name];
  const keys = optionKeys(q);
  if (stored && stored.type === q.spec.type
    && (stored.type === "bool" || ("probabilities" in stored && keys.every(k => k in stored.probabilities)
      && Object.keys(stored.probabilities).length === keys.length))) return stored;
  const fallback: MockAnswer = q.spec.type === "bool" ? { type: "bool", p: 0.05 }
    : { type: q.spec.type, probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.9 : 0.1 / (keys.length - 1)])) };
  (state.judge[node] ??= {})[q.name] = fallback;
  return fallback;
}

function probeEntryFor(state: State, node: ProbeNode): MockProbeEntry {
  const stored = state.probe[node.name];
  if (stored) return stored;
  const fallback: MockProbeEntry = { value: initialValue(node.returns), usage: { cost: 0.002 } };
  state.probe[node.name] = fallback;
  return fallback;
}

function localAdapters(state: State, flow: CompiledFlow) {
  const judge: Answers = {};
  const probeMap: Probes = {};
  for (const node of Object.values(flow.nodes)) {
    if (node.kind === "judge")
      judge[node.name] = Object.fromEntries(node.questions.map(q => [q.name, answerFor(state, node.name, q)]));
    else if (node.kind === "probe")
      probeMap[node.name] = probeEntryFor(state, node);
  }
  const mock = mockAdapter({ judge, usage: { inputTokens: 0, outputTokens: 0, cost: 0 } });
  const adapter: JudgmentAdapter = {
    provider: "local", defaultModel: flow.pricedModels ? undefined : "local",
    async judge(req) { return { ...await mock.judge(req), provider: "local", model: req.model ?? "local" }; },
  };
  const probe = mockProbeAdapter(probeMap);
  return { adapter, probe };
}

type SimResult = { trace?: ExecutionTrace; checkpoint?: Checkpoint; resumed?: boolean; error?: string };

async function preview(state: State): Promise<SimResult> {
  const flow = state.flow!;
  const { adapter, probe } = localAdapters(state, flow);
  try {
    const out = await startFlow(flow, state.input, { adapter, probe, runId: "playground", now: "2027-01-01T00:00:00Z" });
    return out.status === "suspended"
      ? { trace: out.trace, checkpoint: out.checkpoint }
      : { trace: out.trace };
  } catch (error) { return { error: (error as Error).message }; }
}

function adoptAnswers(state: State, trace: ExecutionTrace) {
  for (const step of trace.steps) {
    if (step.kind !== "judge" || !step.attempted) continue;
    for (const [name, a] of Object.entries(step.answers)) {
      if (!("p" in a)) continue;
      const slot = (state.judge[step.nodeId] ??= {});
      if (a.probabilities) {
        const prev = slot[name];
        slot[name] = { type: prev?.type === "score" || a.level !== undefined ? "score" : "choice", probabilities: { ...a.probabilities } };
      } else slot[name] = { type: "bool", p: Math.round(a.p * 100) / 100 };
    }
  }
}

export function mount(builtInExamples: Example[]) {
  const savedWs = loadStorage<StoredWorkspace>(STORAGE_KEY, { custom: [], edits: {} });
  const customExamples: Example[] = (savedWs.custom ?? []).map(c => ({
    id: c.id, title: c.title, file: `${c.id}.jevy`, source: c.source,
    input: c.input, script: { judge: c.judge }, custom: true,
  }));
  const allExamples = () => [...builtInExamples, ...customExamples];
  const states = new Map<string, State>();
  const stateFor = (id: string) => {
    const hit = states.get(id);
    if (hit) return hit;
    const base = allExamples().find(e => e.id === id) ?? builtInExamples[0];
    const saved = base.custom ? undefined : savedWs.edits?.[base.id];
    const st = fresh(base, saved);
    states.set(base.id, st);
    return st;
  };

  const params = new URLSearchParams(location.search);
  const linked = builtInExamples.find(ex => ex.id === params.get("example"));
  const restored = allExamples().find(ex => ex.id === savedWs.activeId);
  let active = stateFor((linked ?? restored ?? builtInExamples[0]).id);
  const savedChoice = Number(loadStorage<number>(PROVIDER_KEY, 0));
  let choice = Number.isInteger(savedChoice) && savedChoice >= 0 && savedChoice < MODELS.length ? savedChoice : 0;
  let apiKey = loadApiKey(MODELS[choice].provider);
  let sim: SimResult | undefined;
  let seq = 0;
  let running: AbortController | undefined;
  let refSpan: { line: number; endLine?: number } | undefined;
  let revealTimer: number | undefined;

  const boardEl = $("board"), view = $("view");
  const code = $("code"), hl = $("hl"), sourceEl = $<HTMLTextAreaElement>("source");
  const exampleSel = $<HTMLSelectElement>("example"), providerSel = $<HTMLSelectElement>("provider");
  const keyWrap = $("key-wrap"), keyInput = $<HTMLInputElement>("apikey"), keyTip = $("key-tip");
  const keyPaste = $<HTMLButtonElement>("key-paste"), keyClear = $<HTMLButtonElement>("key-clear");
  const runBtn = $<HTMLButtonElement>("run"), runKbd = $("run-kbd");
  const traceBtn = $<HTMLButtonElement>("trace-toggle"), tracePop = $("trace-pop");
  const statusEl = $<HTMLButtonElement>("status");
  const ftip = $("ftip");
  const board = createBoard(boardEl);
  const resetLayoutBtn = $<HTMLButtonElement>("reset-layout");
  boardEl.addEventListener("jevy-moved", e => {
    resetLayoutBtn.hidden = !(e as CustomEvent<{ moved: boolean }>).detail.moved;
  });
  resetLayoutBtn.addEventListener("click", () => board.resetPositions(true));

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  runBtn.dataset.os = isMac ? "mac" : "other";

  // ── Persist workspace locally ───────────────────────────────────────────
  let saveTimer: number | undefined;
  const shipped = collectInline([builtInExamples.map(ex => ex.input), MORE_SCENARIOS, RANDOM_POOLS], new Set<string>());
  const sessionOnly = (input: Record<string, unknown>, type?: Type) =>
    withoutPickedMedia(input, shipped, type) as Record<string, unknown>;
  function persistWorkspace() {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      const edits: StoredWorkspace["edits"] = { ...savedWs.edits };
      const custom: StoredWorkspace["custom"] = customExamples.map(ex => {
        const st = states.get(ex.id);
        const src = st?.source ?? ex.source;
        const title = flowTitleFromSource(src, ex.title);
        ex.title = title;
        const inputType = st?.flow?.input ?? (() => { const r = compileFlow(src); return r.ok ? r.flow.input : undefined; })();
        return {
          id: ex.id, title, source: src, input: sessionOnly(st?.input ?? ex.input, inputType),
          judge: st?.judge ?? (ex.script.judge as Answers ?? {}),
          ...(st?.probe && Object.keys(st.probe).length ? { probe: st.probe } : {}),
        };
      });
      for (const ex of builtInExamples) {
        const st = states.get(ex.id);
        if (!st) continue;
        const edited = st.source !== ex.source || JSON.stringify(st.input) !== JSON.stringify(ex.input)
          || JSON.stringify(st.probe) !== JSON.stringify(normalizeProbes(ex.script.probe));
        if (edited) edits[ex.id] = {
          source: st.source, input: sessionOnly(st.input, st.flow?.input), judge: st.judge,
          ...(Object.keys(st.probe).length ? { probe: st.probe } : {}),
        };
        else delete edits[ex.id];
      }
      savedWs.edits = edits;
      savedWs.custom = custom;
      savedWs.activeId = active.base.id;
      saveStorage(STORAGE_KEY, savedWs);
    }, 250);
  }

  // ── Shared Things-style floating popover ────────────────────────────────
  function showTip(anchor: HTMLElement, content: HTMLElement | string) {
    if (typeof content === "string") ftip.textContent = content;
    else ftip.replaceChildren(content);
    ftip.hidden = false;
    ftip.classList.remove("below");
    const r = anchor.getBoundingClientRect();
    const tw = ftip.offsetWidth, th = ftip.offsetHeight;
    const gap = 8;
    let top = r.top - th - gap;
    if (top < 10) { top = r.bottom + gap; ftip.classList.add("below"); }
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
    ftip.style.top = `${Math.round(top)}px`;
    ftip.style.left = `${Math.round(left)}px`;
  }
  function hideTip() { ftip.hidden = true; }

  const trace = () => active.live ?? sim?.trace;
  const activeCheckpoint = () => active.live ? active.liveCheckpoint : sim?.checkpoint;
  async function doResume(input: ResumeInput) {
    const state = active;
    const ckpt = activeCheckpoint();
    if (!state.flow || !ckpt || hasErrors(state)) return;
    const n = ++seq;
    const { adapter, probe } = localAdapters(state, state.flow);
    const nextDay = new Date(Date.parse(ckpt.suspendedAt || "2027-01-01T00:00:00Z") + 86400_000).toISOString();
    try {
      const out = await resumeFlow(state.flow, ckpt, input, { adapter, probe, now: nextDay });
      if (n !== seq || state !== active) return;
      state.live = undefined;
      state.liveCheckpoint = undefined;
      state.liveError = undefined;
      sim = out.status === "suspended"
        ? { trace: out.trace, checkpoint: out.checkpoint, resumed: true }
        : { trace: out.trace, resumed: true };
      board.replay();
      board.update(host());
      renderRun();
      renderStatus();
    } catch (error) {
      if (n !== seq || state !== active) return;
      sim = { trace: sim?.trace, checkpoint: ckpt, resumed: true, error: (error as Error).message };
      renderStatus();
    }
  }

  const host = (): Host => ({
    flow: active.flow!,
    input: active.input,
    trace: hasErrors(active) ? undefined : trace(),
    checkpoint: hasErrors(active) ? undefined : activeCheckpoint(),
    resumed: Boolean(sim?.resumed),
    answer: (node, q) => answerFor(active, node, q),
    probeEntry: node => probeEntryFor(active, node),
    setInput(name, value) {
      if (value === undefined) delete active.input[name];
      else active.input[name] = value;
      persistWorkspace();
      touched();
    },
    setAnswer(node, question, answer) {
      (active.judge[node] ??= {})[question] = answer;
      persistWorkspace();
      touched();
    },
    setProbe(node, entry) {
      active.probe[node] = entry;
      persistWorkspace();
      touched();
    },
    resume(input) { void doResume(input); },
    restart() { touched(); },
    eventPreset(eventName, payloadType) {
      const preset = EVENT_PRESETS[active.base.id]?.[eventName];
      if (preset !== undefined) return clone(preset);
      return payloadType ? initialValue(payloadType) : undefined;
    },
    dice: randomize,
    highlightLines(span) {
      refSpan = span;
      applyRefHighlight();
      // Bring an off-screen line into view after a short dwell, so sweeping the pointer across
      // the diagram doesn't make the editor jitter.
      clearTimeout(revealTimer);
      if (span) revealTimer = window.setTimeout(() => revealLine(span.line, span.endLine ?? span.line), 140);
    },
    jumpToLine(line, col = 1) {
      goToLine(line, col);
      refSpan = { line, endLine: line };
      applyRefHighlight();
    },
    fieldSpan(name) { return findFieldSpan(active.source, name); },
    showTip,
    hideTip,
  });

  // ── Bar: provider, key (locally persisted + hover paste), Run (⌘↵) ─────
  MODELS.forEach((m, i) => providerSel.add(new Option(`${m.label} · ${m.name}`, String(i))));
  const syncKeyUI = () => {
    keyInput.value = apiKey;
    keyWrap.classList.toggle("has-key", Boolean(apiKey));
    keyClear.hidden = !apiKey;
  };
  const renderProvider = () => {
    const m = MODELS[choice];
    $("pv-name").textContent = m.label;
    $("pv-model").textContent = m.name;
    providerSel.value = String(choice);
  };
  providerSel.addEventListener("change", () => {
    const next = Number(providerSel.value);
    choice = next;
    saveStorage(PROVIDER_KEY, choice);
    apiKey = loadApiKey(MODELS[choice].provider);
    syncKeyUI();
    renderProvider();
    unsync();
  });
  keyInput.addEventListener("input", () => {
    apiKey = keyInput.value.trim();
    saveApiKey(MODELS[choice].provider, apiKey);
    keyWrap.classList.toggle("has-key", Boolean(apiKey));
    keyClear.hidden = !apiKey;
    if (apiKey) keyTip.hidden = true;
  });
  keyInput.addEventListener("keydown", e => { if (e.key === "Enter") void run(); });
  keyPaste.addEventListener("click", async e => {
    e.preventDefault();
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        apiKey = text;
        saveApiKey(MODELS[choice].provider, apiKey);
        syncKeyUI();
        keyTip.hidden = true;
        return;
      }
    } catch {}
    keyInput.focus();
  });
  keyClear.addEventListener("click", e => {
    e.preventDefault();
    apiKey = "";
    saveApiKey(MODELS[choice].provider, "");
    syncKeyUI();
    keyInput.focus();
  });
  runBtn.addEventListener("click", () => void run());

  // Global Cmd+Enter / Ctrl+Enter shortcut to run live from anywhere.
  document.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void run();
    }
  });

  let tipTimer: number | undefined;
  const nudgeKey = () => {
    keyInput.focus();
    keyWrap.classList.remove("nudge");
    void keyWrap.offsetWidth;
    keyWrap.classList.add("nudge");
    keyTip.hidden = false;
    clearTimeout(tipTimer);
    tipTimer = window.setTimeout(() => { keyTip.hidden = true; }, 2600);
  };

  function renderRun() {
    const state = running ? "running" : active.live ? "synced" : "dirty";
    runBtn.dataset.state = state;
    runBtn.disabled = !active.flow || hasErrors(active);
    const shortcut = isMac ? "⌘↵" : "Ctrl+Enter";
    runBtn.title = state === "synced" ? `In sync with last run (${shortcut} to re-run)`
      : state === "running" ? `Asking ${MODELS[choice].name}…`
      : `Run on ${MODELS[choice].label} · ${MODELS[choice].name} (${shortcut})`;
    boardEl.classList.toggle("pending", Boolean(running));
    boardEl.setAttribute("aria-busy", String(Boolean(running)));
  }

  async function run() {
    const state = active;
    if (!state.flow || hasErrors(state) || running) return;
    if (!apiKey) { nudgeKey(); return; }
    const controller = new AbortController();
    running = controller;
    state.liveError = undefined;
    renderRun();
    renderStatus();
    const { provider, model } = MODELS[choice];
    const options = { apiKey, model };
    const adapter = provider === "openrouter" ? openRouterAdapter(options)
      : provider === "openai" ? openAIAdapter(options) : geminiAdapter(options);
    const { probe } = localAdapters(state, state.flow);
    try {
      const result = await startFlow(state.flow, state.input, { adapter, probe, model, signal: controller.signal, runId: "playground" });
      if (!controller.signal.aborted) {
        state.live = result.trace;
        state.liveCheckpoint = result.status === "suspended" ? result.checkpoint : undefined;
        adoptAnswers(state, result.trace);
        persistWorkspace();
        board.replay();
      }
    } catch (error) {
      if (!controller.signal.aborted) state.liveError = (error as Error).message;
    } finally {
      if (running === controller) running = undefined;
      if (state === active) { renderRun(); await refresh(); }
    }
  }

  function unsync() {
    running?.abort();
    running = undefined;
    active.live = undefined;
    active.liveCheckpoint = undefined;
    active.liveError = undefined;
    renderRun();
  }

  let frame = 0;
  function touched() {
    unsync();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => void refresh());
  }

  async function refresh() {
    const n = ++seq;
    const state = active;
    if (state.flow && !hasErrors(state)) {
      const result = await preview(state);
      if (n !== seq || state !== active) return;
      sim = result;
    } else sim = undefined;
    boardEl.classList.toggle("stale", hasErrors(state));
    if (state.flow) board.update(host());
    renderStatus();
  }

  // ── Quiet status with Things-style progressive disclosure popover ───────
  function buildStatusTooltip(): HTMLElement | undefined {
    const t = trace();
    if (!t || hasErrors(active)) return undefined;
    const box = document.createElement("div");
    box.className = "ftip-box ftip-kv";
    const row = (k: string, v: string) => {
      const r = document.createElement("div");
      r.className = "kv-row";
      r.append(Object.assign(document.createElement("span"), { className: "kv-k", textContent: k }),
        Object.assign(document.createElement("span"), { className: "kv-v", textContent: v }));
      return r;
    };
    if (active.live) {
      const steps = t.steps.filter(s => s.kind === "judge" || s.kind === "escalate");
      const model = steps.map(s => s.responseModel ?? s.model).find(Boolean) ?? MODELS[choice].model;
      const inTok = steps.reduce((s, x) => s + (x.usage?.inputTokens ?? 0), 0);
      const outTok = steps.reduce((s, x) => s + (x.usage?.outputTokens ?? 0), 0);
      const costStr = t.totalCostUsd === null ? "unknown" : money(t.totalCostUsd);
      const per1k = t.totalCostUsd !== null ? `${money(t.totalCostUsd * 1000)} / 1k runs` : "—";
      box.append(
        row("Model", model),
        row("Latency", ms(t.totalLatencyMs)),
        row("Cost", costStr),
        ...(t.totalCostUsd !== null ? [row("Per 1k runs", per1k.replace(" / 1k runs", ""))] : []),
        ...(inTok || outTok ? [row("Tokens", `${inTok} in · ${outTok} out`)] : []),
        row("Calls", `${t.judgeCalls} judge${t.escalateCalls ? ` · ${t.escalateCalls} escalate` : ""}`),
      );
    } else {
      const m = MODELS[choice];
      const est = active.flow?.staticAnalysis;
      box.append(
        row("Evaluated", "Locally, no model call"),
        row("Time", ms(t.totalLatencyMs)),
        ...(est ? [row("Live cost", `up to ${money(est.worstCaseCostUsd)} / run`)] : []),
        row("Run live", `${m.name}  ${isMac ? "⌘↵" : "Ctrl ↵"}`),
      );
    }
    return box;
  }

  statusEl.addEventListener("mouseenter", () => {
    const tip = buildStatusTooltip();
    if (tip) showTip(statusEl, tip);
  });
  statusEl.addEventListener("mouseleave", hideTip);
  statusEl.addEventListener("click", e => { e.stopPropagation(); openTrace(tracePop.hidden); });

  function renderStatus() {
    statusEl.className = "status";
    const t = trace();
    if (running) { statusEl.textContent = `asking ${MODELS[choice].name}…`; return; }
    if (hasErrors(active)) { statusEl.textContent = ""; return; }
    if (active.liveError) { statusEl.textContent = active.liveError; statusEl.classList.add("err"); return; }
    if (sim?.error && !active.live) { statusEl.textContent = sim.error; statusEl.classList.add("err"); return; }
    if (!t) { statusEl.textContent = ""; return; }
    const ckpt = activeCheckpoint();
    const formatReceipt = (tr: ExecutionTrace) => ckpt
      ? `${formatTrace(tr)}\n\n── Checkpoint ──\n${JSON.stringify(ckpt, null, 2)}`
      : formatTrace(tr);
    if (active.live) {
      const steps = t.steps.filter(s => s.kind === "judge" || s.kind === "escalate");
      const estimated = steps.some(s => s.usage?.costEstimated);
      const model = steps.map(s => s.responseModel ?? s.model).find(Boolean) ?? MODELS[choice].model;
      const failure = steps.map(s => s.kind === "judge" ? s.failure?.code : s.kind === "escalate" ? s.errorCode : undefined).find(Boolean);
      statusEl.textContent = [
        ...(ckpt ? [`suspended · ${ckpt.currentNode}`] : []),
        ms(t.totalLatencyMs),
        t.totalCostUsd === null ? "cost unknown" : money(t.totalCostUsd) + (estimated ? " est." : ""),
        model.split("/").pop()!, ...(failure ? [`error: ${failure}`] : []),
      ].join(" · ");
      statusEl.classList.add("live");
      if (failure) statusEl.classList.add("err");
    } else if (ckpt) {
      statusEl.textContent = `suspended · ${ckpt.currentNode} · ${ckpt.resumes} resumes`;
      statusEl.classList.add("live");
    } else {
      statusEl.textContent = `${ms(t.totalLatencyMs)} · $0`;
    }
    $("trace").textContent = formatReceipt(t);
  }

  const openTrace = (open: boolean) => {
    tracePop.hidden = !open;
    traceBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      hideTip();
      const t = trace();
      const ckpt = activeCheckpoint();
      $("trace").textContent = t
        ? (ckpt ? `${formatTrace(t)}\n\n── Checkpoint ──\n${JSON.stringify(ckpt, null, 2)}` : formatTrace(t))
        : "Nothing has run yet.";
    }
  };
  traceBtn.addEventListener("click", e => { e.stopPropagation(); openTrace(tracePop.hidden); });
  document.addEventListener("click", e => {
    if (!tracePop.hidden && !tracePop.contains(e.target as Node) && !traceBtn.contains(e.target as Node) && !statusEl.contains(e.target as Node)) openTrace(false);
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !tracePop.hidden) { openTrace(false); traceBtn.focus(); } });

  $("export").addEventListener("click", () => {
    if (!active.flow) return;
    const svg = renderFlowSvg(active.flow, { input: active.input, trace: trace(), layout: "wide" });
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: active.base.file.replace(/\.jevy$/, ".svg") });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  // ── Layout ──────────────────────────────────────────────────────────────
  const fit = () => {
    const width = view.clientWidth;
    if (!width) return;
    const roomy = board.stages >= 4 || board.dense;
    const next = roomy ? (width >= 1180 ? "wide" : width >= 740 ? "mid" : "tall") : width >= 740 ? "wide" : "tall";
    if (boardEl.dataset.layout !== next) board.setLayout(next);
    else board.relink();
  };
  new ResizeObserver(fit).observe(view);
  new ResizeObserver(() => board.relink()).observe(boardEl);

  const rebuild = () => { board.build(host()); fit(); };

  // ── Flow picker: built-in examples + custom locally persisted flows + New blank ─
  const NEW_BLANK = "__new_blank";
  const RESET = "__reset";
  const DELETE_CUSTOM = "__delete_custom";

  const renderPicker = () => {
    exampleSel.replaceChildren();
    const gBuilt = document.createElement("optgroup");
    gBuilt.label = "Examples";
    builtInExamples.forEach(e => gBuilt.append(new Option(e.title, e.id)));
    exampleSel.append(gBuilt);

    if (customExamples.length) {
      const gSaved = document.createElement("optgroup");
      gSaved.label = "Saved locally";
      customExamples.forEach(e => gSaved.append(new Option(e.title, e.id)));
      exampleSel.append(gSaved);
    }

    const gAct = document.createElement("optgroup");
    gAct.label = "Actions";
    gAct.append(new Option("+ New blank flow", NEW_BLANK));
    if (active.base.custom) {
      gAct.append(new Option(`Delete ${active.base.title}`, DELETE_CUSTOM));
    } else if (active.source !== active.base.source) {
      gAct.append(new Option(`Reset ${active.base.title}`, RESET));
    }
    exampleSel.append(gAct);

    exampleSel.value = active.base.id;
    $("example-label").textContent = active.base.title;
  };

  exampleSel.addEventListener("change", () => {
    const val = exampleSel.value;
    if (val === NEW_BLANK) {
      const id = `custom-${Date.now().toString(36)}`;
      const title = customExamples.length ? `Untitled ${customExamples.length + 1}` : "Untitled";
      const ex: Example = {
        id, title, file: `${id}.jevy`, source: BLANK_FLOW.replace("Untitled", title.replace(/\s+/g, "")),
        input: { message: "We've been waiting three days for an invoice fix." },
        script: { judge: { classify: { needs_human: { type: "bool", p: 0.88 } } } },
        custom: true,
      };
      customExamples.push(ex);
      const st = fresh(ex);
      states.set(id, st);
      unsync();
      active = st;
      persistWorkspace();
    } else if (val === RESET) {
      const next = fresh(active.base);
      states.set(active.base.id, next);
      delete savedWs.edits[active.base.id];
      unsync();
      active = next;
      persistWorkspace();
    } else if (val === DELETE_CUSTOM && active.base.custom) {
      const idx = customExamples.findIndex(e => e.id === active.base.id);
      if (idx >= 0) customExamples.splice(idx, 1);
      states.delete(active.base.id);
      unsync();
      active = stateFor(builtInExamples[0].id);
      persistWorkspace();
    } else {
      unsync();
      active = stateFor(val);
      persistWorkspace();
    }
    setSource(active.source);
    board.resetPositions(false);
    renderAll();
  });

  // ── Editor: transparent textarea over highlighted <pre> ─────────────────
  function applyRefHighlight() {
    const kids = hl.children;
    for (let i = 0; i < kids.length; i++) {
      const lineNo = i + 1;
      const on = Boolean(refSpan && lineNo >= refSpan.line && lineNo <= (refSpan.endLine ?? refSpan.line));
      kids[i].classList.toggle("hl-ref", on);
    }
  }

  function paintCode() {
    const bad = new Map<number, "err" | "warn">();
    if (sourceEl.value === active.source) for (const d of active.diagnostics) {
      const end = Math.min(d.span.endLine ?? d.span.line, d.span.line + 6);
      for (let l = d.span.line; l <= end; l++) if (bad.get(l) !== "err") bad.set(l, d.severity === "error" ? "err" : "warn");
    }
    hl.innerHTML = highlightLines(sourceEl.value).map((html, i) => {
      const kind = bad.get(i + 1);
      return `<div class="ln${kind ? " " + kind : ""}" data-n="${i + 1}">${html}</div>`;
    }).join("");
    applyRefHighlight();
  }
  const revealLine = (line: number, endLine: number) => {
    const first = hl.children[line - 1] as HTMLElement | undefined;
    const last = (hl.children[endLine - 1] as HTMLElement | undefined) ?? first;
    if (!first || !last) return;
    const top = first.offsetTop, bottom = last.offsetTop + last.offsetHeight;
    const viewTop = code.scrollTop, viewBottom = viewTop + code.clientHeight - (code.classList.contains("with-banner") ? 80 : 0);
    if (top >= viewTop + 8 && bottom <= viewBottom - 8) return;
    code.scrollTo({ top: Math.max(0, top - code.clientHeight / 3), behavior: "smooth" });
  };
  const setSource = (src: string) => { sourceEl.value = src; paintCode(); code.scrollTo(0, 0); };
  const goToLine = (line: number, col = 1) => {
    const lines = sourceEl.value.split("\n");
    const at = lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0) + Math.max(0, col - 1);
    sourceEl.focus({ preventScroll: true });
    sourceEl.setSelectionRange(at, at);
    const row = hl.children[line - 1] as HTMLElement | undefined;
    if (row) code.scrollTo({ top: Math.max(0, row.offsetTop - code.clientHeight / 3), behavior: "smooth" });
  };

  let compileTimer: number | undefined;
  sourceEl.addEventListener("input", () => {
    const state = active;
    state.source = sourceEl.value;
    if (state.base.custom) state.base.title = flowTitleFromSource(state.source, state.base.title);
    paintCode();
    unsync();
    persistWorkspace();
    clearTimeout(compileTimer);
    compileTimer = window.setTimeout(() => {
      if (state !== active) return;
      const before = state.flow;
      const ok = compile(state);
      if (ok && state.flow !== before) rebuild();
      renderBanner();
      renderPicker();
      paintCode();
      renderRun();
      void refresh();
    }, 150);
  });
  sourceEl.addEventListener("keydown", e => {
    if (e.key !== "Tab" || e.shiftKey) return;
    e.preventDefault();
    sourceEl.setRangeText("  ", sourceEl.selectionStart, sourceEl.selectionEnd, "end");
    sourceEl.dispatchEvent(new Event("input"));
  });

  // ── Standard & premium diagnostic banner ────────────────────────────────
  const ALERT_ICO = `<svg class="b-ico" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 5v3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.2" r="0.85" fill="currentColor"/></svg>`;
  const JUMP_ICO = `<svg class="b-go" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5 11 11 5M6.5 5H11v4.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  function renderBanner() {
    const banner = $("banner");
    const list = active.diagnostics;
    const errors = list.filter(d => d.severity === "error");
    banner.hidden = !list.length;
    code.classList.toggle("with-banner", list.length > 0);
    if (!list.length) return banner.replaceChildren();
    banner.classList.toggle("warn", !errors.length);
    const shown = (errors.length ? errors : list).slice(0, 3);
    const more = list.length - shown.length;
    banner.replaceChildren(...shown.map(d => {
      const b = document.createElement("button");
      b.type = "button";
      b.title = formatDiagnostic(d, active.source);
      b.addEventListener("click", () => goToLine(d.span.line, d.span.col));
      b.innerHTML = ALERT_ICO;
      const where = Object.assign(document.createElement("span"), { className: "where", textContent: `${d.code} · ${d.span.line}:${d.span.col}` });
      const msg = Object.assign(document.createElement("span"), { className: "msg", textContent: d.message });
      b.append(where, msg);
      b.insertAdjacentHTML("beforeend", JUMP_ICO);
      return b;
    }), ...(more > 0 ? [Object.assign(document.createElement("span"), { className: "more", textContent: `+${more} more` })] : []));
  }

  // ── Dice ────────────────────────────────────────────────────────────────
  function randomize() {
    const state = active;
    state.cursor++;
    if (state.cursor >= state.order.length) {
      state.order = shuffle(state.deck.length, state.order.at(-1));
      state.cursor = 0;
    }
    const chosen = state.deck[state.order[state.cursor]];
    state.input = clone(chosen.input);
    state.judge = clone(chosen.judge);
    state.probe = clone(chosen.probe ?? {});
    for (const answers of Object.values(state.judge)) for (const a of Object.values(answers))
      if (a.type === "bool") a.p = Number(Math.min(0.99, Math.max(0.01, a.p + (Math.random() - 0.5) * 0.04)).toFixed(2));
    unsync();
    persistWorkspace();
    if (state.flow) rebuild();
    void refresh();
  }

  function renderAll() {
    sim = undefined;
    syncKeyUI();
    renderProvider();
    renderPicker();
    renderBanner();
    renderRun();
    if (active.flow) rebuild();
    void refresh();
  }

  // ── Resizable code panel (desktop) ──────────────────────────────────────
  const splitter = $("splitter");
  const splitEl = splitter.parentElement!;
  const clampCodeWidth = (w: number) => Math.round(Math.max(220, Math.min(window.innerWidth - 260, w)));
  const setCodeWidth = (w: number | null) => {
    if (w === null) splitEl.style.removeProperty("--code-w");
    else splitEl.style.setProperty("--code-w", `${clampCodeWidth(w)}px`);
  };
  splitter.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("drag");
    document.body.classList.add("resizing");
    const onMove = (ev: PointerEvent) => setCodeWidth(ev.clientX - 18);
    const onUp = () => {
      splitter.classList.remove("drag");
      document.body.classList.remove("resizing");
      splitter.removeEventListener("pointermove", onMove);
      splitter.removeEventListener("pointerup", onUp);
      splitter.removeEventListener("pointercancel", onUp);
    };
    splitter.addEventListener("pointermove", onMove);
    splitter.addEventListener("pointerup", onUp);
    splitter.addEventListener("pointercancel", onUp);
  });
  splitter.addEventListener("dblclick", () => setCodeWidth(null));
  splitter.addEventListener("keydown", e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const cur = (splitEl.querySelector(".code-pane") as HTMLElement).getBoundingClientRect().width;
    setCodeWidth(cur + (e.key === "ArrowRight" ? 28 : -28));
  });

  // ── Show / hide the code pane (HUD toggle, ⌘\ / Ctrl+\, ?code=0; ?chrome=0 hides the bar and HUD) ──
  const off = (v: string | null) => v !== null && /^(0|false|off|no)$/i.test(v);
  const clean = params.get("clean") !== null && !off(params.get("clean"));
  if (clean || off(params.get("chrome"))) document.documentElement.classList.add("chrome-off");
  const codePane = $("code-pane"), codeToggle = $<HTMLButtonElement>("code-toggle");
  const setCodeVisible = (show: boolean) => {
    splitEl.classList.toggle("code-off", !show);
    codePane.inert = !show;
    splitter.inert = !show;
    codeToggle.setAttribute("aria-pressed", String(show));
    codeToggle.title = `${show ? "Hide" : "Show"} code (${isMac ? "⌘" : "Ctrl+"}\\)`;
  };
  codeToggle.addEventListener("click", () => setCodeVisible(splitEl.classList.contains("code-off")));
  document.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "\\") {
      e.preventDefault();
      setCodeVisible(splitEl.classList.contains("code-off"));
    }
  });
  // Start collapsed without animating, then let later toggles glide.
  splitEl.classList.add("instant");
  setCodeVisible(!(clean || off(params.get("code"))));
  requestAnimationFrame(() => requestAnimationFrame(() => splitEl.classList.remove("instant")));

  // ── Theme toggle ────────────────────────────────────────────────────────
  const applyTheme = (t: "light" | "dark", persist: boolean) => {
    document.documentElement.dataset.theme = t;
    const meta = document.getElementById("theme-color") as HTMLMetaElement | null;
    if (meta) meta.content = t === "dark" ? "#0E0E11" : "#F7F6F3";
    if (persist) try { localStorage.setItem("jevy-theme", t); } catch {}
  };
  $("theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next, true);
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", e => {
    try { if (localStorage.getItem("jevy-theme")) return; } catch {}
    applyTheme(e.matches ? "dark" : "light", false);
  });

  setSource(active.source);
  renderAll();
}
