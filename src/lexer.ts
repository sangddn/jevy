import { SyntaxDiagnostic, type Span } from "./diagnostics.js";

type Kind = "IDENT" | "STRING" | "BLOCK" | "NUMBER" | "VERSION" | "punct" | "EOF";
export interface Token { kind: Kind; text: string; span: Span }

function dedent(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] === "") lines.shift();
  if (lines.length > 1 && /^[ \t]*$/.test(lines.at(-1)!)) lines.pop();
  const nonblank = lines.filter(line => /[^ \t]/.test(line));
  const indent = nonblank.reduce((min, line) => Math.min(min, /^[ \t]*/.exec(line)![0].length), Infinity);
  return lines.map(line => line.slice(indent)).join("\n");
}

export function* lex(source: string): Generator<Token, void> {
  let offset = 0, line = 1, col = 1;
  const advance = () => {
    const c = source[offset++];
    if (c === "\r" || c === "\n") {
      if (c === "\r" && source[offset] === "\n") offset++;
      line++;
      col = 1;
    } else col++;
    return c;
  };
  while (offset < source.length) {
    const c = source[offset];
    if (/\s/.test(c)) { advance(); continue; }
    if (source.startsWith("//", offset)) {
      while (offset < source.length && !/[\r\n]/.test(source[offset])) advance();
      continue;
    }
    const start = offset, pos = { line, col };
    const token = (kind: Kind, text = source.slice(start, offset)): Token =>
      ({ kind, text, span: { ...pos, endLine: line, endCol: col } });
    const fail = (message: string): never => {
      throw new SyntaxDiagnostic({ code: "JY001", severity: "error", message, span: token("punct").span });
    };

    if (source.startsWith('"""', offset)) {
      advance(); advance(); advance();
      const content = offset;
      while (offset < source.length && !source.startsWith('"""', offset)) advance();
      if (offset === source.length) fail("Unterminated block string");
      const value = dedent(source.slice(content, offset));
      advance(); advance(); advance();
      yield token("BLOCK", value);
    } else if (c === '"') {
      advance();
      let value = "";
      while (offset < source.length && source[offset] !== '"') {
        if (/[\r\n]/.test(source[offset])) fail("Unterminated string");
        const next = advance();
        if (next !== "\\") { value += next; continue; }
        if (offset === source.length) fail("Unterminated string escape");
        const escape = advance();
        switch (escape) {
          case '"': case "\\": value += escape; break;
          case "n": value += "\n"; break;
          case "t": value += "\t"; break;
          case "u": {
            if (source[offset] !== "{") fail("Expected { after unicode escape");
            advance();
            const hexStart = offset;
            while (offset < source.length && /[a-f0-9]/i.test(source[offset])) advance();
            const cp = Number.parseInt(source.slice(hexStart, offset), 16);
            if (String(source[offset]) !== "}" || !Number.isFinite(cp) || cp > 0x10ffff)
              fail("Invalid unicode escape");
            advance();
            value += String.fromCodePoint(cp);
            break;
          }
          default: fail("Unknown string escape");
        }
      }
      if (offset === source.length) fail("Unterminated string");
      advance();
      yield token("STRING", value);
    } else if (/[a-z_]/i.test(c)) {
      advance();
      while (offset < source.length && (/[a-z_0-9]/i.test(source[offset])
        || (source[offset] === "-" && source[offset + 1] !== ">"))) advance();
      yield token("IDENT");
    } else if (/[0-9]/.test(c)) {
      const digits = () => {
        while (offset < source.length && /[0-9]/.test(source[offset])) advance();
      };
      digits();
      let dots = 0;
      while (source[offset] === "." && /[0-9]/.test(source[offset + 1] ?? "") && dots < 2) {
        advance(); digits(); dots++;
      }
      yield token(dots === 2 ? "VERSION" : "NUMBER");
    } else {
      const pair = source.slice(offset, offset + 2);
      if (["->", "=>", "==", "!=", "<=", ">=", "??"].includes(pair)) {
        advance(); advance();
      } else {
        advance();
        if (!"{}[]():,.|?=<>+-".includes(c)) fail(`Unexpected character ${JSON.stringify(c)}`);
      }
      yield token("punct");
    }
  }
  yield { kind: "EOF", text: "", span: { line, col, endLine: line, endCol: col } };
}
