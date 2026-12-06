import type { Entry, Field, Scalar, TypeExpr } from "./ast.js";
import type { Span } from "./diagnostics.js";
import { finite, isRecord, own } from "./data.js";

export type MediaKind = "image" | "audio" | "video" | "pdf";
export const MEDIA_KINDS: readonly MediaKind[] = ["image", "audio", "video", "pdf"];
export const isMediaKind = (kind: string): kind is MediaKind => (MEDIA_KINDS as readonly string[]).includes(kind);

export type Type =
  | { kind: "string" | "number" | "boolean" | "null" | "invalid" | "never" | MediaKind }
  | { kind: "literal"; value: Exclude<Scalar, null> }
  | { kind: "array"; item: Type }
  | { kind: "union"; members: Type[] }
  | { kind: "record"; fields: ResolvedField[] };

export interface ResolvedField { name: string; type: Type; default?: Scalar }

/** Where media sits in a projected state entry. Usually the entry's static type; array, record,
 * null-coalescing (`??`), and field expressions over them keep each branch's own shape, so
 * `[input.voice, input.scan]` and `input.photo ?? input.invoice` preserve their selected media kind. */
export type StateShape = Type
  | { kind: "tuple"; items: StateShape[] }
  | { kind: "fields"; fields: { name: string; shape: StateShape }[] }
  | { kind: "coalesce"; left: StateShape; right: StateShape }
  | { kind: "field"; base: StateShape; name: string };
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
      if (value !== undefined && containsMedia(type)) {
        report("JY204", `Media field "${name}" cannot have a default`, span);
      } else if (value !== undefined && (!isSubtype(literalType(value), type)
        || (typeof value === "number" && !finite(value)))) {
        report("JY204", `Default for "${name}" does not conform to its field type`, span);
      }
      return { name, type, default: value };
    }) };
  }

  for (const { name, span } of aliases) alias(name, span);
  return { resolve, record };
}

/** Whether a media type appears anywhere inside `type` (arrays, records, unions). */
export function containsMedia(type: Type): boolean {
  switch (type.kind) {
    case "array": return containsMedia(type.item);
    case "union": return type.members.some(containsMedia);
    case "record": return type.fields.some(field => containsMedia(field.type));
    default: return isMediaKind(type.kind);
  }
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
      const kinds = type.members.map(member => member.kind).filter(isMediaKind);
      if (kinds.length > 1 && ambiguousMedia(value))
        return fail(`A MIME-less media url is ambiguous in ${kinds.join(" | ")}: add a mimeType or use a data: URL`);
      for (const member of type.members) {
        const result = validate(member, value, mode, path);
        if (result.ok) return result;
      }
      // An optional media value (`image?`) explains why its descriptor was rejected.
      const present = type.members.filter(member => member.kind !== "null");
      if (value !== null && present.length === 1 && isMediaKind(present[0].kind)) return validate(present[0], value, mode, path);
      return fail("Does not match any member of the union");
    }
    case "literal": return value === type.value ? success(value) : fail(`Expected ${JSON.stringify(type.value)}`);
    case "number": return finite(value) ? success(value) : fail("Expected a finite number");
    case "null": return value === null ? success(value) : fail("Expected null");
    case "boolean": case "string": return typeof value === type.kind ? success(value) : fail(`Expected ${type.kind}`);
    case "image": case "audio": case "video": case "pdf": {
      const media = validateMedia(type.kind, value);
      return media.ok ? success(media.value) : fail(media.message);
    }
    default: return fail("Invalid type");
  }
}

// ---------------------------------------------------------------------------------------------
// Media descriptors

/** A portable media value: a fetchable or `data:` URL, or inline base64 with its MIME type. */
export type MediaValue =
  | { url: string; mimeType?: string }
  | { data: string; mimeType: string; filename?: string };

const RESTRICTED_NAME = "[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*";
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e]|\\\\[\\t \\x21-\\x7e])*"';
/** `type/subtype` (RFC 6838 restricted names), then `; name=value` parameters whose values are
 * RFC 9110 tokens or quoted strings, with optional spaces or tabs around each `;`. */
const MIME = new RegExp(`^(${RESTRICTED_NAME}/${RESTRICTED_NAME})(?:[ \\t]*;[ \\t]*${TOKEN}=(?:${TOKEN}|${QUOTED}))*$`);
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The lowercased `type/subtype` of a well-formed MIME type, or undefined when any part,
 * parameters included, is malformed. */
export function mimeEssence(mime: string): string | undefined {
  return MIME.exec(mime)?.[1].toLowerCase();
}

/** Canonical, padded base64 of at least one byte: a length divisible by four, only the base64
 * alphabet, at most two trailing `=`, and zero bits in any unused tail of the last character. */
export function isBase64(text: string): boolean {
  if (!text.length || text.length % 4) return false;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const body = text.slice(0, text.length - pad);
  if (!/^[A-Za-z0-9+/]+$/.test(body)) return false;
  return !pad || (BASE64_ALPHABET.indexOf(body[body.length - 1]) & (pad === 2 ? 0x0f : 0x03)) === 0;
}

// Controls, spaces, and Unicode whitespace never appear in a fetchable URL.
const URL_FORBIDDEN = /[\u0000-\u0020\u007f-\u009f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const REG_NAME = /^[A-Za-z0-9\-._~%\u0080-\uffff]+$/;
const asciiLower = (text: string) => text.replace(/[A-Z]+/g, upper => upper.toLowerCase());

function isIpv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every(p => /^(?:0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
}

function isIpv6(text: string): boolean {
  const pieces = text.split("::");
  if (pieces.length > 2) return false;
  const parseSide = (side: string, allowV4: boolean): number | undefined => {
    if (!side) return 0;
    const groups = side.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (allowV4 && i === groups.length - 1 && g.includes(".")) {
        if (!isIpv4(g)) return undefined;
        count += 2;
      } else if (/^[0-9A-Fa-f]{1,4}$/.test(g)) count += 1;
      else return undefined;
    }
    return count;
  };
  if (pieces.length === 1) return parseSide(pieces[0], true) === 8;
  const left = parseSide(pieces[0], false);
  const right = parseSide(pieces[1], true);
  return left !== undefined && right !== undefined && left + right < 8;
}

const HOST_FORBIDDEN_BYTE = new Set([..."#%/:<>?@[\\]^|"].map(c => c.charCodeAt(0)));
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
function validHostEscapes(host: string): boolean {
  let i = 0;
  while (i < host.length) {
    if (host[i] !== "%") { i++; continue; }
    const run: number[] = [];
    while (i < host.length && host[i] === "%") {
      const hex = host.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return false;
      const byte = parseInt(hex, 16);
      if (byte <= 0x20 || byte === 0x7f || HOST_FORBIDDEN_BYTE.has(byte)) return false;
      run.push(byte);
      i += 3;
    }
    try { UTF8_STRICT.decode(Uint8Array.from(run)); } catch { return false; }
  }
  return true;
}

/** The scheme and host of a strict `http(s)://` URL, or undefined when the URL is malformed:
 * forbidden characters anywhere, an empty or invalid host, or a non-numeric/out-of-range port. */
export function httpUrl(url: string): { scheme: "http" | "https"; host: string } | undefined {
  const scheme = /^(https?):\/\//i.exec(url);
  if (!scheme || URL_FORBIDDEN.test(url)) return undefined;
  const rest = url.slice(scheme[0].length);
  const end = rest.search(/[/?#\\]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  let host: string, port: string;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    host = hostPort.slice(0, close + 1);
    port = hostPort.slice(close + 1);
    if (close < 0 || !isIpv6(host.slice(1, -1))) return undefined;
  } else {
    const colon = hostPort.indexOf(":");
    host = colon < 0 ? hostPort : hostPort.slice(0, colon);
    port = colon < 0 ? "" : hostPort.slice(colon);
    if (!REG_NAME.test(host) || host.startsWith(".") || host.includes("..")
      || !/[A-Za-z0-9\u0080-\uffff]/.test(host) || !validHostEscapes(host))
      return undefined;
  }
  if (port && (!/^:[0-9]+$/.test(port) || Number(port.slice(1)) > 65535)) return undefined;
  return { scheme: scheme[1].toLowerCase() as "http" | "https", host: asciiLower(host) };
}

/** Splits a `data:<mime>;base64,<payload>` URL. Undefined when `url` is not a data URL at all. */
export function parseDataUrl(url: string): { mimeType: string; data: string } | null | undefined {
  if (!/^data:/i.test(url)) return undefined;
  const rest = url.slice(5);
  const comma = rest.indexOf(",");
  if (comma < 0) return null;
  const header = rest.slice(0, comma), data = rest.slice(comma + 1);
  if (!/;base64$/i.test(header)) return null;
  return { mimeType: header.slice(0, -7), data };
}

/** A `{ url }` descriptor whose kind only the union's member order could decide. */
function ambiguousMedia(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const present = (key: string) => own(value, key) && value[key] !== undefined;
  return !present("mimeType") && !present("data") && typeof value.url === "string" && parseDataUrl(value.url) === undefined;
}

const MEDIA_MIME: Record<MediaKind, string> = { image: "image/*", audio: "audio/*", video: "video/*", pdf: "application/pdf" };
export function mediaAccepts(kind: MediaKind, essence: string): boolean {
  return kind === "pdf" ? essence === "application/pdf" : essence.startsWith(kind + "/");
}

/** Validates one media descriptor, returning a copy without unknown fields. */
export function validateMedia(kind: MediaKind, value: unknown):
  { ok: true; value: MediaValue } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!isRecord(value)) return fail(`Expected ${kind} media: { url } or { data, mimeType }`);
  const present = (key: string) => own(value, key) && value[key] !== undefined;
  const hasUrl = present("url"), hasData = present("data");
  if (hasUrl && hasData) return fail("Media takes url or data, not both");
  if (!hasUrl && !hasData) return fail(`Expected ${kind} media: { url } or { data, mimeType }`);

  let inferred: string | undefined;
  if (hasUrl) {
    const url = value.url;
    const parsed = typeof url === "string" ? parseDataUrl(url) : null;
    if (typeof url !== "string" || parsed === null || (parsed === undefined && !httpUrl(url))
      || (parsed && !isBase64(parsed.data))) {
      return fail("Media url must be http(s) or a base64 data URL");
    }
    if (parsed) {
      inferred = mimeEssence(parsed.mimeType);
      if (inferred === undefined) return fail("Invalid mimeType");
    }
  } else if (typeof value.data !== "string" || !isBase64(value.data)) {
    return fail("Media data must be non-empty base64");
  }

  let mimeType: string | undefined;
  if (present("mimeType")) {
    if (typeof value.mimeType !== "string" || mimeEssence(value.mimeType) === undefined) return fail("Invalid mimeType");
    mimeType = value.mimeType;
  } else if (hasData) return fail("Media data needs a mimeType");
  if (hasData && present("filename") && typeof value.filename !== "string") return fail("Media filename must be a string");

  const essence = mimeType === undefined ? inferred : mimeEssence(mimeType)!;
  if (inferred !== undefined && essence !== inferred) return fail("mimeType does not match the data URL");
  if (essence !== undefined && !mediaAccepts(kind, essence)) return fail(`Expected ${MEDIA_MIME[kind]} media, got ${essence}`);

  if (hasUrl) return { ok: true, value: { url: value.url as string, ...(mimeType === undefined ? {} : { mimeType }) } };
  return { ok: true, value: { data: value.data as string, mimeType: mimeType!,
    ...(present("filename") ? { filename: value.filename as string } : {}) } };
}
