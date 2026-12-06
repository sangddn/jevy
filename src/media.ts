import type { Expr } from "./ast.js";
import { get, isRecord, own } from "./data.js";
import { evaluate, type EvalScope } from "./expr.js";
import { containsMedia, fieldType, httpUrl, isMediaKind, mimeEssence, parseDataUrl, validate, validateMedia, withoutNull, type MediaKind, type MediaValue, type StateShape } from "./types.js";

export type { MediaKind, MediaValue } from "./types.js";

/** Where a media value sits inside projected state: its kind and the key/index path from the state root. */
export interface MediaRef {
  kind: MediaKind;
  path: (string | number)[];
}

/** Deterministic reference token estimates, used by `max_state_tokens` instead of the payload size. */
export const MEDIA_TOKENS: Readonly<Record<MediaKind, number>> = { image: 256, audio: 512, video: 1024, pdf: 512 };

function shapeField(shape: StateShape, baseValue: unknown, name: string): StateShape {
  if (shape.kind === "fields") return shape.fields.find(f => f.name === name)?.shape ?? { kind: "never" };
  if (shape.kind === "tuple" || shape.kind === "coalesce" || shape.kind === "field") return { kind: "never" };
  const narrowed = shape.kind === "union" ? shape.members.find(m => validate(m, baseValue, "input").ok) : shape;
  return narrowed ? fieldType(withoutNull(narrowed), name) ?? { kind: "never" } : { kind: "never" };
}

/** Evaluates a state expression while narrowing `??` (and field reads over it or record unions) to the
 * runtime-selected member's shape, so `input.photo ?? input.invoice` and `(input.a ?? input.b).item`
 * keep the selected media kind and record shape. */
export function resolveState(expr: Expr, shape: StateShape, scope: EvalScope): { value: unknown; shape: StateShape } {
  if (shape.kind === "tuple" && expr.kind === "array") {
    const resolved = expr.items.map((item, i) => resolveState(item, shape.items[i], scope));
    return { value: resolved.map(r => r.value), shape: { kind: "tuple", items: resolved.map(r => r.shape) } };
  }
  if (shape.kind === "fields" && expr.kind === "record") {
    const resolved = expr.fields.map((field, i) => ({ name: field.name, ...resolveState(field.value, shape.fields[i].shape, scope) }));
    return {
      value: Object.fromEntries(resolved.map(r => [r.name, r.value])),
      shape: { kind: "fields", fields: resolved.map(r => ({ name: r.name, shape: r.shape })) },
    };
  }
  if (shape.kind === "coalesce" && expr.kind === "binary" && expr.op === "??") {
    const left = resolveState(expr.left, shape.left, scope);
    return left.value !== null && left.value !== undefined ? left : resolveState(expr.right, shape.right, scope);
  }
  if (shape.kind === "field" && expr.kind === "field") {
    const base = resolveState(expr.base, shape.base, scope);
    return { value: get(base.value, expr.name), shape: shapeField(base.shape, base.value, expr.name) };
  }
  return { value: evaluate(expr, scope), shape };
}

/** Finds media values in `value`, guided by its resolved shape. A union takes the first member the value
 * validates against, as input validation does; a MIME-less `{ url }` never reaches a union of several
 * media kinds, because input validation rejects it as ambiguous. */
export function findMedia(shape: StateShape, value: unknown, path: (string | number)[] = [], out: MediaRef[] = []): MediaRef[] {
  if (shape.kind === "tuple") {
    if (Array.isArray(value)) shape.items.forEach((item, i) => findMedia(item, value[i], [...path, i], out));
    return out;
  }
  if (shape.kind === "fields") {
    if (isRecord(value)) for (const field of shape.fields) {
      if (own(value, field.name)) findMedia(field.shape, value[field.name], [...path, field.name], out);
    }
    return out;
  }
  if (shape.kind === "coalesce" || shape.kind === "field") return out;
  const type = shape;
  if (!containsMedia(type)) return out;
  if (isMediaKind(type.kind)) {
    if (validateMedia(type.kind, value).ok) out.push({ kind: type.kind, path });
  } else if (type.kind === "array") {
    if (Array.isArray(value)) value.forEach((item, i) => findMedia(type.item, item, [...path, i], out));
  } else if (type.kind === "record") {
    if (isRecord(value)) for (const field of type.fields) {
      if (own(value, field.name)) findMedia(field.type, value[field.name], [...path, field.name], out);
    }
  } else if (type.kind === "union") {
    const member = type.members.find(member => validate(member, value, "input").ok);
    if (member) findMedia(member, value, path, out);
  }
  return out;
}

/** Reads the value at a media path. */
export function mediaAt(root: unknown, path: readonly (string | number)[]): MediaValue {
  let value = root;
  for (const key of path) value = (value as Record<string | number, unknown>)[key];
  return value as MediaValue;
}

/** Copies a state record, replacing each media value with `replace(ref, value, index)`. */
export function replaceMedia(root: unknown, refs: readonly MediaRef[],
  replace: (ref: MediaRef, value: MediaValue, index: number) => unknown): unknown {
  if (!refs.length) return root;
  const copy = (value: unknown): unknown => Array.isArray(value) ? value.map(copy)
    : isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child)])) : value;
  const result = copy(root);
  refs.forEach((ref, index) => {
    let parent = result as Record<string | number, unknown>;
    for (const key of ref.path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
    const key = ref.path.at(-1)!;
    parent[key] = replace(ref, mediaAt(root, ref.path), index);
  });
  return result;
}

/** A normalized media part: a fetchable URL, or base64 bytes with a MIME type. */
export type MediaPart = { kind: MediaKind; mimeType?: string; filename?: string }
  & ({ url: string; data?: undefined } | { data: string; mimeType: string; url?: undefined });

/** Resolves a descriptor into a URL part or inline base64, unpacking `data:` URLs. */
export function mediaPart(kind: MediaKind, value: MediaValue): MediaPart {
  if ("data" in value) return { kind, data: value.data, mimeType: value.mimeType,
    ...(value.filename === undefined ? {} : { filename: value.filename }) };
  const parsed = parseDataUrl(value.url);
  if (parsed) return { kind, data: parsed.data, mimeType: value.mimeType ?? parsed.mimeType };
  return { kind, url: value.url, ...(value.mimeType === undefined ? {} : { mimeType: value.mimeType }) };
}

/** `data:<mime>;base64,<data>` for inline parts, the URL itself otherwise. */
export const mediaUrl = (part: MediaPart): string => part.data !== undefined
  ? `data:${part.mimeType};base64,${part.data}` : part.url;

/** The placeholder that stands in for the n-th (1-based) media part inside JSON context. */
export const mediaMarker = (kind: MediaKind, n: number): string => `[${kind} ${n}]`;

/** Splits projected state into JSON context and ordered media parts for multimodal adapters.
 * Each media value in `context` becomes a marker such as `"[image 1]"` naming its part. The context is
 * omitted when the whole state is a single media value, since it would carry nothing else. */
export function splitMedia(state: Record<string, unknown>, refs: readonly MediaRef[]):
  { context?: Record<string, unknown>; parts: MediaPart[] } {
  const parts = refs.map(ref => mediaPart(ref.kind, mediaAt(state, ref.path)));
  const keys = Object.keys(state);
  const lone = keys.length === 1 && refs.length === 1 && refs[0].path.length === 1;
  return { parts, ...(lone ? {} : {
    context: replaceMedia(state, refs, (ref, _value, i) => mediaMarker(ref.kind, i + 1)) as Record<string, unknown>,
  }) };
}

const base64Bytes = (data: string): number => {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor(data.length * 3 / 4) - padding;
};

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.floor((bytes + 512) / 1024)} KB`;
  const tenths = Math.floor((bytes * 10 + 524288) / 1048576);
  return `${Math.floor(tenths / 10)}.${tenths % 10} MB`;
}

/** A short, log-safe summary such as `<image image/png 42 KB>` or `<pdf https://example.com>`. A remote
 * URL shows only its scheme and host: paths, queries, fragments, and credentials can carry signed tokens. */
export function describeMedia(kind: MediaKind, value: MediaValue): string {
  const part = mediaPart(kind, value);
  if (part.data !== undefined) {
    const mime = mimeEssence(part.mimeType) ?? part.mimeType;
    return `<${kind} ${mime} ${size(base64Bytes(part.data))}>`;
  }
  const remote = httpUrl(part.url);
  return remote ? `<${kind} ${remote.scheme}://${remote.host}>` : `<${kind}>`;
}

/** State size for `max_state_tokens`: JSON with media nulled out, plus each media kind's reference estimate. */
export function stateTokens(state: Record<string, unknown>, refs: readonly MediaRef[], estimate: (text: string) => number): number {
  const text = JSON.stringify(replaceMedia(state, refs, () => null));
  return estimate(text) + refs.reduce((sum, ref) => sum + MEDIA_TOKENS[ref.kind], 0);
}
