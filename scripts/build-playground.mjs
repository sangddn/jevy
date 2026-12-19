#!/usr/bin/env node
// Builds playground/index.html: one self-contained page (inline JS + CSS) that
// works from file:// and from GitHub Pages. Sources live next to it in playground/.
import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

const catalog = [
  { id: "support", title: "Support Triage", file: "support-triage", fixture: "support" },
  { id: "inbox", title: "Inbox Triage", file: "inbox-triage", fixture: "inbox" },
  { id: "pager", title: "Pager Router", file: "pager-router", fixture: "pager" },
  { id: "pr", title: "PR Review Gate", file: "pr-review-gate", fixture: "pr" },
  { id: "completion", title: "Completion Gate", file: "completion-gate", fixture: "completion" },
  { id: "web-watch", title: "Web Watch", file: "web-watch", fixture: "web-watch" },
  { id: "claim", title: "Claim Review", file: "claim-review", fixture: "claim" },
];

const examples = await Promise.all(catalog.map(async ({ id, title, file, fixture }) => ({
  id, title, file: `${file}.jevy`,
  source: await read(`examples/${file}.jevy`),
  input: JSON.parse(await read(`test/fixtures/${fixture}-input.json`)),
  script: JSON.parse(await read(`test/fixtures/${fixture}-mock.json`)),
})));

const bundle = await build({
  entryPoints: [new URL("playground/entry.ts", root).pathname],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  define: { __JEVY_EXAMPLES__: JSON.stringify(examples) },
});

const js = bundle.outputFiles[0].text.replace(/<\/(script)/gi, "<\\/$1");
const css = (await read("playground/styles.css")).replace(/<\/(style)/gi, "<\\/$1");
const template = await read("playground/template.html");
if (!template.includes("/*__STYLE__*/") || !template.includes("/*__SCRIPT__*/"))
  throw new Error("playground/template.html is missing a placeholder");

const html = template
  .replace("/*__STYLE__*/", () => css)
  .replace("/*__SCRIPT__*/", () => js);
await writeFile(new URL("playground/index.html", root), html);
console.log(`playground/index.html  ${(html.length / 1024).toFixed(1)} KB`);
