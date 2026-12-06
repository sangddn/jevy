export interface Span { line: number; col: number; endLine: number; endCol: number }

export interface Diagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  hint?: string;
  span: Span;
}

export class SyntaxDiagnostic extends Error {
  constructor(readonly diagnostic: Diagnostic) { super(diagnostic.message); }
}

export function formatDiagnostic(d: Diagnostic, source: string): string {
  const { line, col, endLine, endCol } = d.span;
  const row = source.split(/\r\n|\r|\n/)[line - 1] ?? "";
  const width = Math.max(1, (endLine === line ? endCol : row.length + 1) - col);
  const indent = row.slice(0, col - 1).replace(/[^\t]/g, " ");
  return `${line}:${col} ${d.severity} ${d.code}: ${d.message}\n${row}\n${indent}${"^".repeat(width)}${d.hint ? "\nHint: " + d.hint : ""}`;
}
