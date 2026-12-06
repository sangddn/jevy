#!/usr/bin/env node
// Builds docs/diagrams/jevy-hero.svg (self-contained, fonts embedded) and, unless
// --svg-only is passed, renders docs/diagrams/jevy-hero.png at 2x with headless Chrome.
// One idea: the model scores, ordered jevy rules decide. Set CHROME to override the browser path.
// Pass --qa to print text-overflow and overlap checks.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);
const at = path => new URL(path, root).pathname;
const font = name => readFileSync(at(`docs/diagrams/fonts/${name}`)).toString("base64");

const W = 1200, H = 675;
const C = {
  canvas: "#F7F6F3", card: "#FFFFFF", hair: "rgba(17,17,24,0.09)", hairSoft: "rgba(17,17,24,0.06)",
  ink: "#18181B", ink2: "#3F3F46", muted: "#71717A", faint: "#A1A1AA",
  track: "#ECECE8", bar: "#B8BCC6", accent: "#D6286E", wash: "rgba(17,17,24,0.045)",
  model: "#3B5BDB", modelSoft: "rgba(59,91,219,0.075)", path: "#27272A", fired: "#27272A",
  local: "#F1F0EC", localLine: "rgba(17,17,24,0.22)", slate: "#6B6E7A", num: "#4338CA",
};
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// text(x, y, content, opts): content is a string or an array of [string, opts] spans.
function text(x, y, content, o = {}) {
  const attrs = [
    `x="${x}"`, `y="${y}"`,
    `font-family="${o.mono ? "JMono" : "JInter"}"`,
    `font-size="${o.size ?? 16}"`,
    `font-weight="${o.weight ?? 400}"`,
    `fill="${o.fill ?? C.ink}"`,
    o.anchor ? `text-anchor="${o.anchor}"` : "",
    o.ls ? `letter-spacing="${o.ls}"` : "",
  ].filter(Boolean).join(" ");
  const body = typeof content === "string" ? esc(content) : content.map(([s, so = {}]) => {
    const a = [
      so.fill ? `fill="${so.fill}"` : "", so.weight ? `font-weight="${so.weight}"` : "",
      so.mono !== undefined ? `font-family="${so.mono ? "JMono" : "JInter"}"` : "",
      so.size ? `font-size="${so.size}"` : "",
    ].filter(Boolean).join(" ");
    return a ? `<tspan ${a}>${esc(s)}</tspan>` : esc(s);
  }).join("");
  return `<text ${attrs}>${body}</text>`;
}
const rect = (x, y, w, h, o = {}) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${o.rx ?? 0}" fill="${o.fill ?? "none"}"` +
  (o.stroke ? ` stroke="${o.stroke}" stroke-width="${o.sw ?? 1}"` : "") +
  (o.dash ? ` stroke-dasharray="${o.dash}"` : "") + (o.filter ? ` filter="url(#${o.filter})"` : "") + "/>";
const line = (x1, y1, x2, y2, o = {}) =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${o.stroke ?? C.hair}" stroke-width="${o.sw ?? 1}"/>`;
const dot = (x, y, color) => `<circle cx="${x}" cy="${y}" r="3" fill="${color}" stroke="${C.canvas}" stroke-width="2"/>`;
// Sleek notched arrowhead with its tip at (x, y); the shaft should stop 5px short of the tip.
const head = (x, y, dir, color) => {
  const rot = { right: 0, up: -90 }[dir];
  return `<path d="M0 0 L-9 -4.5 L-6.5 0 L-9 4.5 Z" fill="${color}" stroke="${color}" stroke-width="0.75" stroke-linejoin="round" transform="translate(${x} ${y}) rotate(${rot})"/>`;
};
const parts = [];
const add = s => parts.push(s);

// Swiss grid: three columns share one top edge (CT), one header rule (HR) and one bottom edge (CB).
const CT = 132, HR = CT + 46, CB = 516, RX = 12;
const IN = { x: 48, w: 248 }, MO = { x: 348, w: 268 }, RU = { x: 668, w: 484 };
const IN_B = 374, LOC_T = 390; // INPUT card bottom; local-facts card top (16px gutter)
const card = (p, y1, y2) =>
  rect(p.x, y1, p.w, y2 - y1, { rx: RX, fill: C.card, filter: "lift" }) +
  rect(p.x + 0.5, y1 + 0.5, p.w - 1, y2 - y1 - 1, { rx: RX - 0.5, stroke: C.hair });
const header = (p, tag, meta) => {
  add(text(p.x + 20, CT + 28, tag, { mono: true, size: 11.5, weight: 500, fill: C.muted }));
  if (meta) add(text(p.x + p.w - 20, CT + 28, meta, { mono: true, size: 11.5, weight: 400, fill: C.faint, anchor: "end" }));
  add(line(p.x + 1, HR + 0.5, p.x + p.w - 1, HR + 0.5, { stroke: C.hairSoft }));
};
const eyebrow = (p, n, s) => add(text(p.x + 1, 112, [[n, { mono: true, fill: C.faint, weight: 500, size: 11 }], ["  "], [s]],
  { size: 12, weight: 600, ls: "0.12em", fill: C.ink2 }));

// INPUT: the alert text goes to the model; process facts stay local.
{
  eyebrow(IN, "01", "INPUT");
  add(card(IN, CT, IN_B));
  header(IN, "input.alert", "string");
  const x = IN.x + 20, size = 18.5, step = 29, y0 = HR + 47;
  const hang = 0.3807 * size; // hanging punctuation: the opening quote sits in the margin
  // Gentle evidence mark under the phrase the model leans on for customers_hit (widths measured from Inter at 18.5px).
  add(rect(x - 4, y0 + 3 * step - 17, 168, 24, { rx: 4, fill: C.modelSoft }));
  add(rect(x - 4, y0 + 4 * step - 17, 108, 24, { rx: 4, fill: C.modelSoft }));
  ["“checkout-api p99", "4.8s, 5xx 12%", "since 03:09.", "EU card payments", "timing out.”"].forEach((s, i) =>
    add(text(i === 0 ? x - hang : x, y0 + i * step, s, { size, weight: 460, fill: C.ink })));
}
{
  // Local facts: never sent to the model.
  const p = IN, x = p.x + 20, r = p.x + p.w - 20;
  add(rect(p.x + 0.625, LOC_T + 0.625, p.w - 1.25, CB - LOC_T - 1.25, { rx: RX - 0.5, fill: C.local, stroke: C.localLine, sw: 1.25, dash: "4 3" }));
  add(rect(x, LOC_T + 19, 46, 18, { rx: 4, fill: "rgba(17,17,24,0.06)" }));
  add(text(x + 23, LOC_T + 31.5, "LOCAL", { size: 9.5, weight: 650, ls: "0.1em", fill: C.ink2, anchor: "middle" }));
  add(text(r, LOC_T + 31.5, "in-process", { mono: true, size: 11, fill: C.faint, anchor: "end" }));
  const kv = (y, k, v) => {
    add(text(x, y, k, { mono: true, size: 13.5, weight: 450, fill: C.muted }));
    add(text(r, y, v, { mono: true, size: 13.5, weight: 650, fill: C.ink, anchor: "end" }));
  };
  kv(LOC_T + 70, "deploy_age_min", "11");
  add(line(x, LOC_T + 84.5, r, LOC_T + 84.5, { stroke: "rgba(17,17,24,0.08)" }));
  kv(LOC_T + 105, "tier", "1");
}

// MODEL: one call, four probabilities, one confidence floor.
{
  eyebrow(MO, "02", "MODEL");
  add(card(MO, CT, CB));
  header(MO, "judge read_alert", "1 call");
  const x = MO.x + 20, r = MO.x + MO.w - 20, w = r - x, foot = CB - 40, pitch = (foot - HR) / 4;
  const tick = x + w * 0.6;
  [["customers_hit", 0.97], ["data_loss", 0.04], ["flapping", 0.03], ["security", 0.02]].forEach(([name, p], i) => {
    const top = HR + i * pitch, y = top + 34, ty = y + 13, hot = i === 0;
    add(text(x, y, name, { mono: true, size: 14, weight: hot ? 600 : 450, fill: hot ? C.ink : C.ink2 }));
    add(text(r, y, p.toFixed(2), { mono: true, size: 14, weight: hot ? 650 : 450, fill: hot ? C.model : C.muted, anchor: "end" }));
    add(rect(x, ty, w, 6, { rx: 3, fill: C.track }));
    add(rect(x, ty, Math.max(6, +(w * p).toFixed(1)), 6, { rx: 3, fill: hot ? C.model : C.bar }));
    add(line(tick, ty - 3, tick, ty + 9, { stroke: hot ? "rgba(255,255,255,0.85)" : "rgba(17,17,24,0.28)" }));
    if (hot) add(line(tick, ty - 3, tick, ty, { stroke: "rgba(17,17,24,0.28)" }) + line(tick, ty + 6, tick, ty + 9, { stroke: "rgba(17,17,24,0.28)" }));
  });
  add(line(MO.x + 1, foot + 0.5, MO.x + MO.w - 1, foot + 0.5, { stroke: C.hairSoft }));
  add(line(x + 0.5, foot + 14, x + 0.5, foot + 26, { stroke: "rgba(17,17,24,0.4)" }));
  add(text(x + 9, foot + 24.5, [["min_confidence ", { fill: C.muted }], ["0.6", { fill: C.ink2, weight: 550 }]], { mono: true, size: 11.5, weight: 450 }));
}

// JEVY: the ordered route; first match wins.
const HOT = {};
{
  eyebrow(RU, "03", "RULES");
  add(card(RU, CT, CB));
  header(RU, "route", "first match wins");
  const size = 15, cw = size * 0.6, xn = RU.x + 24, cx = xn + 26, r = RU.x + RU.w - 22, cont = cx + 5 * cw;
  const KW = new Set(["when", "and", "else"]);
  const code = (s, hot) => s.split(/(\s+)/).filter(Boolean).map(t =>
    /^\s+$/.test(t) ? [t] :
    KW.has(t) ? [t, { fill: hot ? "#5B6070" : C.faint, weight: 450 }] :
    /^\d+$/.test(t) ? [t, { fill: C.num, weight: hot ? 600 : 450 }] :
    /^[<=>!]+$/.test(t) ? [t, { fill: C.muted, weight: 450 }] :
    [t, { fill: hot ? C.ink : C.ink2, weight: hot ? 600 : 450 }]);
  const action = (y, s) => add(text(r, y, [["→ ", { fill: C.faint }], [s]], { mono: true, size, weight: 450, fill: "#52525B", anchor: "end" }));
  const rows = [
    { n: 1, h: 42, lines: ["when security"], to: "page_security" },
    { n: 2, h: 42, lines: ["when data_loss"], to: "page_oncall" },
    { n: 3, h: 70, lines: ["when customers_hit and", "deploy_age_min <= 30"], to: "roll_back", hot: true },
    { n: 4, h: 62, lines: ["when customers_hit and", "tier == 1"], to: "page_oncall" },
    { n: 5, h: 42, lines: ["when flapping"], to: "snooze" },
    { n: 6, h: 42, lines: ["else"], to: "ticket" },
  ];
  const total = rows.reduce((a, b) => a + b.h, 0);
  let top = HR + (CB - HR - total) / 2;
  const capMid = size * 0.73 / 2;
  rows.forEach((row, i) => {
    const mid = top + row.h / 2, lead = 23;
    const ys = row.lines.length === 1 ? [mid + capMid] : [mid - lead / 2 + capMid, mid + lead / 2 + capMid];
    if (row.hot) {
      Object.assign(HOT, { y: mid });
      // Neutral wash, square on the left where a straight 3px ink bar marks the rule that fired.
      const wx = RU.x + 8, wy = top + 2, ww = RU.w - 16, wh = row.h - 4, wr = 8;
      add(`<path d="M${wx} ${wy}H${wx + ww - wr}Q${wx + ww} ${wy} ${wx + ww} ${wy + wr}V${wy + wh - wr}Q${wx + ww} ${wy + wh} ${wx + ww - wr} ${wy + wh}H${wx}Z" fill="${C.wash}"/>`);
      add(rect(wx, wy, 3, wh, { fill: C.fired }));
    } else if (i > 0 && !rows[i - 1].hot) {
      add(line(xn, top + 0.5, r, top + 0.5, { stroke: C.hairSoft }));
    }
    add(text(xn, ys[0], String(row.n), { mono: true, size, weight: row.hot ? 650 : 450, fill: row.hot ? C.ink : C.faint }));
    row.lines.forEach((s, j) => add(text(j ? cont : cx, ys[j], code(s, row.hot), { mono: true, size })));
    if (row.hot) {
      const pw = 11 * 13 * 0.6 + 22, ph = 26;
      add(rect(r - pw, mid - ph / 2, pw, ph, { rx: 6, fill: C.accent }));
      add(text(r - pw / 2, mid + 13 * 0.73 / 2, "→ roll_back", { mono: true, size: 13, weight: 600, fill: "#FFFFFF", anchor: "middle" }));
    } else {
      action(row.lines.length === 1 ? ys[0] : mid + capMid, row.to);
    }
    top += row.h;
  });
}

// Connectors: the signal path in ink, the local bypass in slate.
{
  const sig = (x1, x2, y) =>
    `<path d="M${x1} ${y} H${x2 - 5}" stroke="${C.path}" stroke-width="1.75" stroke-linecap="round" fill="none"/>` +
    dot(x1, y, C.path) + head(x2, y, "right", C.path);
  add(sig(IN.x + IN.w, MO.x - 3, Math.round((HR + IN_B) / 2)));
  add(sig(MO.x + MO.w, RU.x - 3, HOT.y));

  const x1 = IN.x + IN.w / 2, x2 = RU.x + 120, y = 566, r = 10, tip = CB + 4;
  add(`<path d="M${x1} ${CB + 4} V${y - r} Q${x1} ${y} ${x1 + r} ${y} H${x2 - r} Q${x2} ${y} ${x2} ${y - r} V${tip + 5}" fill="none" stroke="${C.slate}" stroke-width="1.75" stroke-dasharray="5 5" stroke-linecap="butt"/>`);
  add(dot(x1, CB, C.slate));
  add(head(x2, tip, "up", C.slate));
  const lx = MO.x + MO.w / 2, lw = 152;
  add(rect(lx - lw / 2, y - 11, lw, 22, { rx: 11, fill: C.canvas, stroke: "rgba(17,17,24,0.12)" }));
  add(text(lx, y + 3.8, "bypasses the model", { mono: true, size: 11, weight: 450, fill: C.slate, anchor: "middle" }));
}

const desc = "One run of examples/pager-router.jevy. The alert text goes to the model: checkout-api p99 4.8s, " +
  "5xx 12% since 03:09, EU card payments timing out. The model returns probabilities: customers_hit 0.97, " +
  "data_loss 0.04, flapping 0.03, security 0.02, against a min_confidence of 0.6. deploy_age_min 11 and tier 1 " +
  "bypass the model and go straight to the jevy route, where the first match wins. Line 3, " +
  "when customers_hit and deploy_age_min <= 30, returns roll_back.";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">
<title id="t">jevy: the model reads, jevy decides</title>
<desc id="d">${esc(desc)}</desc>
<style>
@font-face{font-family:'JInter';font-weight:100 900;font-style:normal;src:url(data:font/woff;base64,${font("inter-subset.woff")}) format('woff')}
@font-face{font-family:'JMono';font-weight:100 800;font-style:normal;src:url(data:font/woff;base64,${font("mono-subset.woff")}) format('woff')}
text{font-kerning:normal;font-variant-ligatures:none;font-feature-settings:'liga' 0,'calt' 0,'tnum' 1;font-variant-numeric:tabular-nums}
</style>
<defs>
<pattern id="grid" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="8" cy="8" r="0.9" fill="#111118" fill-opacity="0.11"/></pattern>
<radialGradient id="fade" cx="50%" cy="48%" r="62%"><stop offset="0" stop-color="#fff" stop-opacity="0.55"/><stop offset="0.7" stop-color="#fff" stop-opacity="0.35"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
<mask id="gridMask"><rect width="${W}" height="${H}" fill="url(#fade)"/></mask>
<filter id="lift" x="-15%" y="-15%" width="130%" height="140%">
<feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#0F172A" flood-opacity="0.04"/>
<feDropShadow dx="0" dy="10" stdDeviation="11" flood-color="#0F172A" flood-opacity="0.055"/>
</filter>
</defs>
<rect width="${W}" height="${H}" fill="${C.canvas}"/>
<rect width="${W}" height="${H}" fill="url(#grid)" mask="url(#gridMask)"/>
${parts.join("\n")}
</svg>
`;

const svgPath = at("docs/diagrams/jevy-hero.svg");
writeFileSync(svgPath, svg);
console.log(`wrote ${svgPath}`);

if (!process.argv.includes("--svg-only")) {
  const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const dir = mkdtempSync(join(tmpdir(), "jevy-hero-"));
  try {
    const qa = `<script>
      const out = [], texts = [...document.querySelectorAll('text')].map(t => ({ t, b: t.getBBox() }));
      for (const { t, b } of texts) if (b.x < 30 || b.x + b.width > ${W - 30} || b.y < 0 || b.y + b.height > ${H - 6}) out.push('edge: ' + t.textContent);
      for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i].b, c = texts[j].b;
        if (a.x < c.x + c.width - 1 && c.x < a.x + a.width - 1 && a.y < c.y + c.height - 3 && c.y < a.y + a.height - 3)
          out.push('overlap: ' + texts[i].t.textContent + ' | ' + texts[j].t.textContent);
      }
      document.body.setAttribute('data-qa', JSON.stringify(out));
    </script>`;
    const page = join(dir, "hero.html");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:${C.canvas}}svg{display:block}</style>${svg}${qa}`);
    const png = at("docs/diagrams/jevy-hero.png");
    const flags = ["--headless=new", "--hide-scrollbars", "--disable-gpu", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=2000"];
    execFileSync(chrome, [...flags, `--window-size=${W},${H}`, "--force-device-scale-factor=2", `--screenshot=${png}`, `file://${page}`], { stdio: "ignore" });
    console.log(`wrote ${png}`);
    if (process.argv.includes("--qa")) {
      const dom = execFileSync(chrome, [...flags, "--dump-dom", `file://${page}`], { encoding: "utf8", maxBuffer: 64 << 20 });
      const m = dom.match(/data-qa="([^"]*)"/);
      const issues = m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")) : ["qa script did not run"];
      console.log(issues.length ? issues.join("\n") : "qa: no text overflow or overlaps");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
