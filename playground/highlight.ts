// Zero-dependency .jevy highlighter for the editor backdrop. Colour only, never weight or style,
// so every glyph keeps the textarea's monospace advance and the caret never drifts.

const KEYWORDS = new Set([
  "flow", "let", "first", "any", "type", "input", "store", "output", "start",
  "guard", "judge", "escalate", "probe", "wait", "leaf", "route", "match",
  "when", "else", "return", "on", "uncertain", "error", "timer", "event",
  "deadline", "limit", "cancel", "then", "with", "as", "and", "or", "not", "in",
  "state", "source", "params", "returns", "after_seconds", "options", "levels",
]);
const TYPES = new Set(["string", "number", "boolean", "bool", "choice", "score"]);
const LITERALS = new Set(["true", "false", "null"]);

const TOKEN = new RegExp([
  /(\/\/[^\n]*)/.source,                          // 1 comment
  /("""[\s\S]*?(?:"""|$)|"(?:[^"\\\n]|\\.)*"?)/.source, // 2 string, block or line, closed or not
  /(\d+\.\d+\.\d+|\d+(?:\.\d+)?)/.source,         // 3 version or number
  /([A-Za-z_]\w*)/.source,                        // 4 identifier
  /(->|=>|<=|>=|==|!=|[<>=+\-*/%!{}()[\],:.|?;])/.source, // 5 operator or punctuation
].join("|"), "g");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** HTML for the highlighted source. Plain text between tokens passes through escaped. */
export function highlight(source: string): string {
  let out = "", last = 0;
  for (const m of source.matchAll(TOKEN)) {
    const [all, comment, str, num, ident, op] = m;
    out += esc(source.slice(last, m.index));
    last = m.index + all.length;
    const cls = comment ? "c" : str ? "s" : num ? "n"
      : ident ? (KEYWORDS.has(ident) ? "k" : TYPES.has(ident) ? "t" : LITERALS.has(ident) ? "n" : "")
      : op === "->" || op === "=>" ? "a" : "p";
    out += cls ? `<span class="${cls}">${esc(all)}</span>` : esc(all);
  }
  return out + esc(source.slice(last));
}

/** Highlighted HTML split into logical lines. A token that spans lines (a block string) is closed at each
 * line end and reopened on the next, so every line is self-contained markup. */
export function highlightLines(source: string): string[] {
  const html = highlight(source);
  const lines: string[] = [];
  let open = "", line = "";
  for (let i = 0; i < html.length; i++) {
    const ch = html[i];
    if (ch === "<") {
      const end = html.indexOf(">", i);
      const tag = html.slice(i, end + 1);
      open = tag.startsWith("</") ? "" : tag;
      line += tag;
      i = end;
    } else if (ch === "\n") {
      lines.push(line + (open ? "</span>" : ""));
      line = open;
    } else line += ch;
  }
  lines.push(line);
  return lines;
}
