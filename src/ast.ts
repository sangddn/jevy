import type { Span } from "./diagnostics.js";

export type Scalar = string | number | boolean | null;
export type Located = { span: Span };
export type Named = Located & { name: string };
export type Entry<T> = Named & { value: T };

export type TypeExpr = Located & (
  | { kind: "string" | "number" | "boolean" | "image" | "audio" | "video" | "pdf" }
  | { kind: "literal"; value: string }
  | { kind: "alias"; name: string }
  | { kind: "array" | "optional"; item: TypeExpr }
  | { kind: "union"; members: TypeExpr[] }
  | { kind: "record"; fields: Field[] }
);

export type Field = Named & { type: TypeExpr; default?: Scalar };
export type Expr = Located & (
  | { kind: "literal"; value: Scalar }
  | { kind: "name"; name: string }
  | { kind: "field"; base: Expr; name: string }
  | { kind: "array"; items: Expr[] }
  | { kind: "record"; fields: Entry<Expr>[] }
  | { kind: "scan"; name: "any" | "first"; source: Expr; variable: Named; predicate: Expr }
  | { kind: "call"; name: string; args: Expr[] }
  | { kind: "not"; operand: Expr }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
);

export type Target = Located & (
  | { kind: "goto"; name: string; updates?: Entry<Expr>[] }
  | { kind: "return"; expr: Expr }
);
export type Arm = Located & { test?: Expr; target: Target };
export type State = Entry<Expr>[];
export type Question = Named & {
  ask: Entry<string>;
  opts: Entry<Scalar>[];
} & (
  | { kind: "choice"; options: Entry<string>[] }
  | { kind: "score"; levels: Entry<string>[] }
  | { kind: "bool"; yes?: Entry<string>; no?: Entry<string> }
);
export type Routing = { kind: "route"; arms: Arm[]; uncertainAfter?: number } | { kind: "match"; question: Named; branches: Entry<Target>[] };
export type WaitEvent = Located & {
  name: string;
  bind?: Named;
  type?: TypeExpr;
  target: Target;
};
export type RawNode = Named & (
  | { kind: "guard"; arms: Arm[] }
  | { kind: "leaf"; target: Target }
  | { kind: "judge"; model?: Entry<string>; state: State; opts: Entry<number>[]; questions: Question[];
      uncertain?: Target; error?: Target; routing: Routing }
  | { kind: "escalate"; model?: Entry<string>; state: State; ask: Entry<string>; returns?: TypeExpr;
      maxOutputTokens?: Entry<number>; then?: Target; error: Target }
  | { kind: "probe"; source: Entry<string>; params: State; returns: TypeExpr; bind?: Named;
      errorBind?: Named; error: Target; then: Target }
  | { kind: "wait"; afterSeconds?: Entry<Expr>; deadline?: Entry<Expr>;
      timer?: Located & { target: Target }; events: WaitEvent[];
      onDeadline?: Located & { target: Target }; limit?: Located & { target: Target };
      cancel: Located & { target: Target } }
);
export type Program = Named & {
  version: string;
  header: Entry<string | number>[];
  types: Entry<TypeExpr>[];
  input: Field[];
  store?: Field[];
  /** A record block (`output { ... }`) parses as a record type expression. */
  output: TypeExpr;
  bindings?: Entry<Expr>[];
  start: Named;
  nodes: RawNode[];
};

export const RESERVED = new Set(["input", "answer", "return", "when", "else", "and", "or", "not", "in", "true", "false", "null"]);
export const BUILTINS = new Set(["starts_with", "ends_with", "contains", "lower", "len", "any_in"]);
