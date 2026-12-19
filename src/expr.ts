import type { Expr } from "./ast.js";
import { canonical, get } from "./data.js";
import { BOOLEAN, INVALID, NUMBER, STRING, containsMedia, fieldType, isMediaKind, hasNull, isSubtype, literalType, members, nullable, union, uniqueNames, withoutNull, type Report, type StateShape, type Type } from "./types.js";

export function visitExpr(expr: Expr, visit: (expr: Expr) => boolean | void): void {
  if (visit(expr) === false) return;
  switch (expr.kind) {
    case "field": visitExpr(expr.base, visit); break;
    case "array": expr.items.forEach(item => visitExpr(item, visit)); break;
    case "record": expr.fields.forEach(field => visitExpr(field.value, visit)); break;
    case "scan": visitExpr(expr.source, visit); visitExpr(expr.predicate, visit); break;
    case "call": expr.args.forEach(arg => visitExpr(arg, visit)); break;
    case "not": visitExpr(expr.operand, visit); break;
    case "binary": visitExpr(expr.left, visit); visitExpr(expr.right, visit); break;
  }
}

export function pathOf(expr: Expr): string | undefined {
  if (expr.kind === "name") return expr.name;
  if (expr.kind !== "field") return undefined;
  const base = pathOf(expr.base);
  return base === undefined ? undefined : `${base}.${expr.name}`;
}

export function inputReads(expr: Expr, visit: (path: string, expr: Expr) => void): void {
  visitExpr(expr, node => {
    const path = pathOf(node);
    if (path === "input" || path?.startsWith("input.")) {
      visit(path, node);
      return false; // Do not count a read of input.record.public as a read of all of input.
    }
  });
}

export type Facts = ReadonlySet<string>;

export function intersect(a: Facts, b: Facts): Facts {
  return new Set([...a].filter(path => b.has(path)));
}

// Compute both outcomes together. Expanding each short-circuit path separately
// would revisit the left subtree exponentially for alternating and/or chains.
export function outcomes(test: Expr, known: Facts): [Facts, Facts] {
  if (test.kind === "not") {
    const [yes, no] = outcomes(test.operand, known);
    return [no, yes];
  }
  if (test.kind !== "binary") return [known, known];
  const { left, right, op } = test;
  if (op === "and" || op === "or") {
    const [yes, no] = outcomes(left, known);
    const [rYes, rNo] = outcomes(right, op === "and" ? yes : no);
    return op === "and" ? [rYes, intersect(no, rNo)] : [intersect(yes, rYes), rNo];
  }
  const path = left.kind === "literal" && left.value === null ? pathOf(right)
    : right.kind === "literal" && right.value === null ? pathOf(left) : undefined;
  if (!path || (op !== "==" && op !== "!=")) return [known, known];
  const present = new Set([...known, path]);
  return op === "!=" ? [present, known] : [known, present];
}

export interface QuestionType {
  label: Type;
  fields: Type;
  levels?: number;
}

export interface Scope {
  input: Type;
  store?: Type;
  bindings?: ReadonlyMap<string, Type>;
  locals?: ReadonlyMap<string, Type>;
  row?: { name: string; type: Type };
  answer?: Type;
  questions?: ReadonlyMap<string, QuestionType>;
}

const scalarInvalid = (type: Type) => members(type).some(m => m.kind === "invalid");
const overlaps = (a: Type, b: Type): boolean => a.kind === "never" || b.kind === "never"
  || members(a).some(x => members(b).some(y => isSubtype(x, y) || isSubtype(y, x)));
const widenScalar = (type: Type): Type => union(members(type).map(member =>
  member.kind === "literal" ? { kind: typeof member.value as "string" | "number" | "boolean" } : member));
const comparable = (a: Type, b: Type): boolean => overlaps(widenScalar(a), widenScalar(b));

export function infer(expr: Expr, scope: Scope, report: Report, known: ReadonlySet<string> = new Set()): Type {
  const here = (code: string, message: string) => (report(code, message, expr.span), INVALID);
  const need = (actual: Type, wanted: Type, at: Expr): boolean => {
    if (isSubtype(actual, wanted)) return true;
    const optional = hasNull(actual) && isSubtype(withoutNull(actual), wanted);
    report(optional ? "JY203" : "JY202",
      optional ? "Narrow the optional value or use ??" : `Expected ${wanted.kind}`, at.span);
    return false;
  };
  const refined = (type: Type) => known.has(pathOf(expr) ?? "") ? withoutNull(type) : type;
  const child = (node: Expr, facts = known) => infer(node, scope, report, facts);

  switch (expr.kind) {
    case "literal":
      return typeof expr.value === "number" && !Number.isFinite(expr.value)
        ? here("JY202", "Number is not finite") : literalType(expr.value);
    case "name": {
      const type = expr.name === "answer" ? scope.answer : expr.name === scope.row?.name
        ? scope.row.type : scope.locals?.get(expr.name) ?? scope.bindings?.get(expr.name) ?? scope.questions?.get(expr.name)?.label;
      return type ? refined(type) : here("JY201", `"${expr.name}" is out of scope`);
    }
    case "field": {
      const question = expr.base.kind === "name" ? scope.questions?.get(expr.base.name) : undefined;
      const base = question?.fields ?? (expr.base.kind === "name" && expr.base.name === "input"
        ? scope.input : expr.base.kind === "name" && expr.base.name === "store" && scope.store
          ? scope.store : child(expr.base));
      if (question && expr.name === "expected" && question.levels === undefined)
        return here("JY202", ".expected is only available on a score question");
      if (members(base).some(member => isMediaKind(member.kind))) return here("JY202", "Media values have no fields");
      if (hasNull(base)) return here("JY203", "Narrow the optional record before accessing its fields");
      const type = fieldType(base, expr.name);
      return type ? refined(type) : here("JY201", `Unknown field "${pathOf(expr) ?? expr.name}"`);
    }
    case "array": return { kind: "array", item: union(expr.items.map(item => child(item))) };
    case "record":
      uniqueNames(expr.fields, report);
      return { kind: "record", fields: expr.fields.map(field => ({ name: field.name, type: child(field.value) })) };
    case "not":
      need(child(expr.operand), BOOLEAN, expr.operand);
      return BOOLEAN;
    case "scan": {
      if (scope.row) return here("JY202", "Collection predicates cannot nest");
      const list = child(expr.source);
      if (hasNull(list)) return here("JY203", "Narrow the optional array before scanning it");
      if (!members(list).every(m => m.kind === "array"))
        return here("JY202", "Collection predicates require an array");
      const name = expr.variable.name;
      if (scope.questions?.has(name) || scope.bindings?.has(name) || scope.locals?.has(name)
        || (scope.store && name === "store"))
        return here("JY201", "Row variable shadows an existing name");
      const item = arrayItem(list);
      const predicate = infer(expr.predicate, { ...scope, row: { name, type: item } }, report, known);
      need(predicate, BOOLEAN, expr.predicate);
      return expr.name === "any" ? BOOLEAN : nullable(item);
    }
    case "call": {
      if (scope.row && expr.name === "any_in") return here("JY202", "Collection predicates cannot scan other arrays");
      const types = expr.args.map(arg => child(arg));
      const arity = ["lower", "len"].includes(expr.name) ? 1 : 2;
      if (types.length !== arity) return here("JY202", `${expr.name} expects ${arity} arguments`);
      if (expr.name === "len") {
        const type = types[0];
        const valid = (t: Type) => members(t).every(m => m.kind === "array" || isSubtype(m, STRING));
        if (!valid(type)) return here(hasNull(type) && valid(withoutNull(type)) ? "JY203" : "JY202",
          "len expects a non-null string or list");
        return NUMBER;
      }
      if (expr.name === "any_in") {
        const valid = (type: Type) => members(type).every(m => m.kind === "array" || m.kind === "invalid");
        const [left, right] = types.map((type, i) => {
          if (valid(type)) return true;
          report(hasNull(type) && valid(withoutNull(type)) ? "JY203" : "JY202",
            "any_in expects a non-null list", expr.args[i].span);
          return false;
        });
        if (left && right && !types.some(scalarInvalid) && types.some(containsMedia))
          return here("JY202", "any_in cannot compare media values");
        if (left && right && !types.some(scalarInvalid)
          && !comparable(arrayItem(types[0]), arrayItem(types[1]))) {
          return here("JY202", "any_in expects compatible lists");
        }
        return BOOLEAN;
      }
      types.forEach((type, i) => containsMedia(type)
        ? report("JY202", `${expr.name} does not accept media values`, expr.args[i].span)
        : need(type, STRING, expr.args[i]));
      return expr.name === "lower" ? STRING : BOOLEAN;
    }
    case "binary": {
      const { left, right, op } = expr;
      const a = child(left);
      const b = child(right, op === "and" ? outcomes(left, known)[0]
        : op === "or" ? outcomes(left, known)[1] : known);
      if (op === "??") return union([withoutNull(a), ...(hasNull(a) ? [b] : [])]);
      if (op === "+" || op === "-") {
        need(a, NUMBER, left); need(b, NUMBER, right);
        return NUMBER;
      }
      if (op === "and" || op === "or") {
        need(a, BOOLEAN, left); need(b, BOOLEAN, right);
        return BOOLEAN;
      }
      if (scalarInvalid(a) || scalarInvalid(b)) return INVALID;
      if (containsMedia(a) || containsMedia(b)) {
        const isNull = (e: Expr) => e.kind === "literal" && e.value === null;
        const eq = op === "==" || op === "!=";
        if (!eq || !(isNull(left) || isNull(right))) return here("JY202", eq ? "Media values can only be compared with null"
          : op === "in" || op === "not in" ? "Media values cannot be tested for membership" : "Media values cannot be ordered");
      }
      if (scope.row) {
        const deep = (t: Type) => members(t).some(m => m.kind === "array" || m.kind === "record");
        if (op === "in" || op === "not in") {
          if (right.kind !== "array" || deep(a)) return here("JY202", "Row membership requires a scalar and a literal list");
        } else if ((deep(a) || deep(b)) && a.kind !== "null" && b.kind !== "null") {
          return here("JY202", "Row comparisons require scalar values");
        }
      }
      if (op === "in" || op === "not in") {
        const nullSafe = withoutNull(b);
        if (!members(nullSafe).every(type => type.kind === "array") || nullSafe.kind === "never")
          return here("JY202", "Membership requires a compatible list");
        if (hasNull(b)) return here("JY203", "Narrow the optional list before testing membership");
        if (hasNull(a) && !hasNull(arrayItem(b)))
          return here("JY203", "Narrow the optional value before testing membership");
        const item = arrayItem(b);
        if (!members(item).every(member => comparable(a, member)) || !validDomainList(left, item, scope))
          return here("JY202", "Membership requires a compatible list");
        return BOOLEAN;
      }

      const eq = op === "==" || op === "!=";
      if (!eq && (hasNull(a) || hasNull(b))) return here("JY203", "Narrow optional values before ordering them");
      if (eq && (hasNull(a) || hasNull(b)) && left.kind !== "literal" && right.kind !== "literal")
        return here("JY203", "Narrow optional values before comparing them to another path");
      if (!validDomainLiteral(left, right, scope) || !validDomainLiteral(right, left, scope))
        return here("JY202", "Compared value is outside the question's domain");
      if (eq) {
        // Comparisons to null are total, including for paths already narrowed.
        if (a.kind !== "null" && b.kind !== "null" && !comparable(withoutNull(a), withoutNull(b)))
          return here("JY202", "Cannot compare values of incompatible types");
      } else if (!(isSubtype(a, NUMBER) && isSubtype(b, NUMBER))
        && !(isSubtype(a, STRING) && isSubtype(b, STRING))) {
        return here("JY202", "Ordering requires two numbers or two strings");
      }
      return BOOLEAN;
    }
  }
}

function arrayItem(type: Type): Type {
  return union(members(type).map(item => item.kind === "array" ? item.item : INVALID));
}

function validDomainLiteral(path: Expr, literal: Expr, scope: Scope): boolean {
  if (literal.kind !== "literal") return true;
  const key = pathOf(path);
  if (!key) return true;
  const q = scope.questions?.get(key);
  if (q?.levels !== undefined) return typeof literal.value === "number" && literal.value >= 0 && literal.value <= q.levels - 1;
  if (path.kind === "field" && path.name === "p" && path.base.kind === "name"
    && scope.questions?.has(path.base.name) && literal.value !== null)
    return typeof literal.value === "number" && literal.value >= 0 && literal.value <= 1;
  if (q && isSubtype(q.label, STRING)) return isSubtype(literalType(literal.value), q.label);
  return true;
}

function validDomainList(expr: Expr, item: Type, scope: Scope): boolean {
  return members(item).every(type => type.kind !== "literal"
    || validDomainLiteral(expr, { kind: "literal", value: type.value, span: expr.span }, scope));
}

// An unresolved read aborts an ordered arm, including negation and inline returns.
export class UncertainRead {
  constructor(readonly question: string) {}
}

export class ArithmeticOverflowError extends Error {
  constructor() { super("Arithmetic overflow"); }
}

export interface EvalScope {
  unresolved?: ReadonlySet<string>;
  input: unknown;
  store?: unknown;
  bindings?: ReadonlyMap<string, unknown>;
  locals?: ReadonlyMap<string, unknown>;
  row?: { name: string; value: unknown };
  answer?: unknown;
  questions?: Readonly<Record<string, { label: unknown }>>;
}

function same(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "object" && typeof b === "object" && canonical(a) === canonical(b));
}

export function evaluate(expr: Expr, scope: EvalScope): unknown {
  const value = (e: Expr) => evaluate(e, scope);
  switch (expr.kind) {
    case "literal": return expr.value;
    case "name":
      if (expr.name === scope.row?.name) return scope.row.value;
      if (scope.locals?.has(expr.name)) return scope.locals.get(expr.name);
      if (scope.bindings?.has(expr.name)) return scope.bindings.get(expr.name);
      if (scope.unresolved?.has(expr.name)) throw new UncertainRead(expr.name);
      return expr.name === "input" ? scope.input : expr.name === "store" ? scope.store
        : expr.name === "answer" ? scope.answer
        : scope.questions && Object.hasOwn(scope.questions, expr.name) ? scope.questions[expr.name].label : null;
    case "field": {
      const base = expr.base;
      if (base.kind === "name" && scope.unresolved?.has(base.name)
        && expr.name !== "confident" && expr.name !== "defaulted") throw new UncertainRead(base.name);
      const parent = base.kind === "name" && scope.questions && Object.hasOwn(scope.questions, base.name)
        ? scope.questions[base.name] : value(base);
      return get(parent, expr.name) ?? null;
    }
    case "record": return Object.fromEntries(expr.fields.map(field => [field.name, value(field.value)]));
    case "array": return expr.items.map(value);
    case "not": return value(expr.operand) === false;
    case "scan": {
      const items = value(expr.source) as unknown[];
      const row = { name: expr.variable.name, value: null as unknown };
      const local = { ...scope, row };
      for (const item of items) {
        row.value = item;
        if (evaluate(expr.predicate, local) === true) return expr.name === "any" ? true : item;
      }
      return expr.name === "any" ? false : null;
    }
    case "call": {
      const [a, b] = expr.args.map(value);
      switch (expr.name) {
        case "lower": return (a as string).toLowerCase();
        case "len": return (a as string | unknown[]).length;
        case "starts_with": return (a as string).startsWith(b as string);
        case "ends_with": return (a as string).endsWith(b as string);
        case "contains": return (a as string).includes(b as string);
        case "any_in": {
          const set = new Set((b as unknown[]).map(canonical));
          return (a as unknown[]).some(item => set.has(canonical(item)));
        }
      }
      break;
    }
    case "binary": {
      const a = value(expr.left);
      if (expr.op === "??") return a ?? value(expr.right);
      if (expr.op === "and") return a === true && value(expr.right) === true;
      if (expr.op === "or") return a === true || value(expr.right) === true;
      const b = value(expr.right);
      switch (expr.op) {
        case "==": return same(a, b);
        case "!=": return !same(a, b);
        case "in": return (b as unknown[]).some(item => same(a, item));
        case "not in": return !(b as unknown[]).some(item => same(a, item));
        case "+": {
          const out = (a as number) + (b as number);
          if (!Number.isFinite(out)) throw new ArithmeticOverflowError();
          return out;
        }
        case "-": {
          const out = (a as number) - (b as number);
          if (!Number.isFinite(out)) throw new ArithmeticOverflowError();
          return out;
        }
        case "<": return (a as number) < (b as number);
        case "<=": return (a as number) <= (b as number);
        case ">": return (a as number) > (b as number);
        case ">=": return (a as number) >= (b as number);
      }
    }
  }
  throw new Error("Invalid compiled expression");
}

/** The media shape of a state expression whose static type is `type`. Array/record literals and
 * `??` keep each branch's own shape instead of the joined union, so `[input.voice, input.scan]`
 * and `input.photo ?? input.invoice` preserve their selected media kind. */
export function stateShape(expr: Expr, type: Type, scope: Scope, known: Facts): StateShape {
  if (!containsMedia(type)) return type;
  const quiet: Report = () => {};
  const shape = (item: Expr) => stateShape(item, infer(item, scope, quiet, known), scope, known);
  if (expr.kind === "array") return { kind: "tuple", items: expr.items.map(shape) };
  if (expr.kind === "record") return { kind: "fields", fields: expr.fields.map(field => ({ name: field.name, shape: shape(field.value) })) };
  if (expr.kind === "binary" && expr.op === "??") return { kind: "coalesce", left: shape(expr.left), right: shape(expr.right) };
  if (expr.kind === "field" && expr.base.kind !== "name") {
    const base = shape(expr.base);
    if (base.kind === "tuple" || base.kind === "fields" || base.kind === "coalesce" || base.kind === "field" || base.kind === "union")
      return { kind: "field", base, name: expr.name };
  }
  return type;
}
