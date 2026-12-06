import type { Entry, Field, Scalar, TypeExpr } from "./ast.js";
import type { Span } from "./diagnostics.js";
import { finite, isRecord, own } from "./data.js";

export type Type =
  | { kind: "string" | "number" | "boolean" | "null" | "invalid" | "never" }
  | { kind: "literal"; value: Exclude<Scalar, null> }
  | { kind: "array"; item: Type }
  | { kind: "union"; members: Type[] }
  | { kind: "record"; fields: ResolvedField[] };

export interface ResolvedField { name: string; type: Type; default?: Scalar }
export type Report = (code: string, message: string, span: Span) => void;
export const BOOLEAN: Type = { kind: "boolean" };
export const NUMBER: Type = { kind: "number" };
export const STRING: Type = { kind: "string" };
export const NULL: Type = { kind: "null" };
export const INVALID: Type = { kind: "invalid" };

export const literalType = (value: Scalar): Type => value === null ? NULL : { kind: "literal", value };
export const members = (type: Type): Type[] => type.kind === "union" ? type.members : type.kind === "never" ? [] : [type];
export function union(types: Type[]): Type {
  const flat = types.flatMap(members);
  const unique = flat.filter((type, i) => !flat.slice(0, i).some(other =>
    type === other || (type.kind === other.kind && (
      type.kind === "literal" ? other.kind === "literal" && type.value === other.value
        : type.kind !== "record" && type.kind !== "array"))));
  return unique.length > 1 ? { kind: "union", members: unique } : unique[0] ?? { kind: "never" };
}
export const nullable = (type: Type): Type => union([type, NULL]);
export const withoutNull = (type: Type): Type => union(members(type).filter(item => item.kind !== "null"));
export const hasNull = (type: Type): boolean => members(type).some(item => item.kind === "null");

export function uniqueNames(items: readonly { name: string; span: Span }[], report: Report, code = "JY004"): void {
  const seen = new Set<string>();
  for (const { name, span } of items) {
    if (seen.has(name)) report(code, `Duplicate name "${name}"`, span);
    seen.add(name);
  }
}

export function typeResolver(aliases: Entry<TypeExpr>[], report: Report) {
  uniqueNames(aliases, report);
  const definitions = new Map(aliases.map(alias => [alias.name, alias.value]));
  const resolved = new Map<string, Type>();
  const visiting = new Set<string>();

  function alias(name: string, span: Span): Type {
    if (resolved.has(name)) return resolved.get(name)!;
    const definition = definitions.get(name);
    if (!definition || visiting.has(name)) {
      report("JY005", definition ? `Type alias cycle through "${name}"` : `Unknown type "${name}"`, span);
      return INVALID;
    }
    visiting.add(name);
    const type = resolve(definition);
    visiting.delete(name);
    resolved.set(name, type);
    return type;
  }

  function resolve(expr: TypeExpr): Type {
    switch (expr.kind) {
      case "alias": return alias(expr.name, expr.span);
      case "record": return record(expr.fields);
      case "array": return { kind: "array", item: resolve(expr.item) };
      case "optional": return nullable(resolve(expr.item));
      case "union": return union(expr.members.map(resolve));
      case "literal": return literalType(expr.value);
      default: return { kind: expr.kind };
    }
  }

  function record(fields: Field[]): Type & { kind: "record" } {
    uniqueNames(fields, report);
    return { kind: "record", fields: fields.map(({ name, type: expr, default: value, span }) => {
      const type = resolve(expr);
      if (value !== undefined && (!isSubtype(literalType(value), type)
        || (typeof value === "number" && !finite(value)))) {
        report("JY204", `Default for "${name}" does not conform to its field type`, span);
      }
      return { name, type, default: value };
    }) };
  }

  for (const { name, span } of aliases) alias(name, span);
  return { resolve, record };
}

export function fieldType(type: Type, name: string): Type | undefined {
  if (type.kind === "invalid") return INVALID;
  const fields = members(type).map(member => member.kind === "record"
    ? member.fields.find(field => field.name === name)?.type : undefined);
  return fields.length && fields.every((field): field is Type => field !== undefined) ? union(fields) : undefined;
}

/** Exact record subtyping, with optional construction defaults for DSL returns. */
export function isSubtype(from: Type, to: Type, defaults = false): boolean {
  if (from.kind === "invalid" || to.kind === "invalid" || from.kind === "never") return true;
  if (from.kind === "union") return from.members.every(member => isSubtype(member, to, defaults));
  if (to.kind === "union") return to.members.some(member => isSubtype(from, member, defaults));
  if (from.kind === "literal") {
    return to.kind === "literal" ? from.value === to.value : typeof from.value === to.kind;
  }
  if (from.kind === "array" && to.kind === "array") return isSubtype(from.item, to.item, defaults);
  if (from.kind === "record" && to.kind === "record") {
    return from.fields.every(field => to.fields.some(expected => expected.name === field.name))
      && to.fields.every(field => {
        const source = from.fields.find(item => item.name === field.name);
        return source ? isSubtype(source.type, field.type, defaults) : defaults && field.default !== undefined;
      });
  }
  return from.kind === to.kind;
}

export function stripNulls(type: Type): Type {
  const clean = hasNull(type) && type.kind === "union" ? withoutNull(type) : type;
  if (clean.kind === "array") return { ...clean, item: stripNulls(clean.item) };
  if (clean.kind === "record") return { ...clean, fields: clean.fields.map(field => ({ ...field, type: stripNulls(field.type) })) };
  if (clean.kind === "union") return union(clean.members.map(stripNulls));
  return clean;
}

export function emitSchema(type: Type): object {
  switch (type.kind) {
    case "record": return {
      type: "object",
      properties: Object.fromEntries(type.fields.map(field => [field.name, emitSchema(field.type)])),
      required: type.fields.map(field => field.name),
      additionalProperties: false,
    };
    case "array": return { type: "array", items: emitSchema(type.item) };
    case "literal": return { type: typeof type.value, enum: [type.value] };
    case "union":
      if (hasNull(type)) return { anyOf: [emitSchema(withoutNull(type)), { type: "null" }] };
      if (type.members.every(member => member.kind === "literal" && typeof member.value === "string"))
        return { type: "string", enum: type.members.flatMap(member => member.kind === "literal" ? [member.value] : []) };
      return { anyOf: type.members.map(emitSchema) };
    case "invalid": case "never": throw new Error("Cannot emit an unresolved schema");
    default: return { type: type.kind };
  }
}

/** Strict structured-output APIs require an object at the schema root, so a non-record
 * escalation answer travels inside a one-field `{ value }` envelope. Records travel as-is. */
export function escalationWire(answer: Type): Type {
  return answer.kind === "record" ? answer : { kind: "record", fields: [{ name: "value", type: answer }] };
}

/** Validates decoded escalation JSON against the wire shape and unwraps the envelope. */
export function decodeEscalation(answer: Type, decoded: unknown): Validated {
  const result = validate(escalationWire(answer), decoded, "strict");
  if (!result.ok || answer.kind === "record") return result;
  return { ok: true, value: (result.value as Record<string, unknown>).value };
}

export interface Issue { path: string; message: string }
type Mode = "input" | "output" | "strict";
type Validated = { ok: true; value: unknown } | { ok: false; issues: Issue[] };

export function validate(type: Type, value: unknown, mode: Mode, path = "$"): Validated {
  const success = (value: unknown): Validated => ({ ok: true, value });
  const fail = (message: string): Validated => ({ ok: false, issues: [{ path, message }] });

  switch (type.kind) {
    case "record": {
      if (!isRecord(value)) return fail("Expected a record");
      const issues: Issue[] = [];
      const entries: [string, unknown][] = [];
      if (mode !== "input") {
        for (const name of Object.keys(value)) {
          if (!type.fields.some(field => field.name === name)) issues.push({ path: `${path}.${name}`, message: "Unexpected field" });
        }
      }
      for (const field of type.fields) {
        const fieldPath = `${path}.${field.name}`;
        const present = own(value, field.name) && value[field.name] !== undefined;
        const missingValue = mode === "strict" ? undefined
          : field.default !== undefined ? field.default : mode === "input" && hasNull(field.type) ? null : undefined;
        if (!present && missingValue === undefined) {
          issues.push({ path: fieldPath, message: "Missing required field" });
          continue;
        }
        const result = validate(field.type, present ? value[field.name] : missingValue, mode, fieldPath);
        if (result.ok) entries.push([field.name, result.value]);
        else issues.push(...result.issues);
      }
      return issues.length ? { ok: false, issues } : success(Object.fromEntries(entries));
    }
    case "array": {
      if (!Array.isArray(value)) return fail("Expected an array");
      const items: unknown[] = [];
      const issues: Issue[] = [];
      for (let i = 0; i < value.length; i++) {
        const result = validate(type.item, value[i], mode, `${path}[${i}]`);
        if (result.ok) items.push(result.value);
        else issues.push(...result.issues);
      }
      return issues.length ? { ok: false, issues } : success(items);
    }
    case "union": {
      for (const member of type.members) {
        const result = validate(member, value, mode, path);
        if (result.ok) return result;
      }
      return fail("Does not match any member of the union");
    }
    case "literal": return value === type.value ? success(value) : fail(`Expected ${JSON.stringify(type.value)}`);
    case "number": return finite(value) ? success(value) : fail("Expected a finite number");
    case "null": return value === null ? success(value) : fail("Expected null");
    case "boolean": case "string": return typeof value === type.kind ? success(value) : fail(`Expected ${type.kind}`);
    default: return fail("Invalid type");
  }
}
