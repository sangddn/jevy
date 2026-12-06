# jevy Technical Reference

This document describes the `.jevy` language, static checker, local probability normalization, provider adapters, and CLI.

## 1. File Structure

```text
flow <Name> <MAJOR.MINOR.PATCH> { <header-entries> }
[type <Alias> = <TypeExpr>]*
input  { <fields> }
output: <TypeExpr>   // or record shorthand: output { <fields> }
start -> <node-name>
<node>+
```

Comments start with `//`. Commas between list entries are optional. String literals support standard double-quoted strings and triple-quoted block strings; prompt strings are literal and never interpolate (`JY501`).

### Header Properties

| Property | Type | Purpose |
|---|---|---|
| `model` | `string` | Default model ID for `judge` nodes |
| `escalate_model` | `string` | Default model ID for `escalate` nodes |
| `max_calls` | positive integer | Static worst-case model-call cap (`JY401`) |
| `max_cost_usd` | positive number | Static worst-case reference-cost cap (`JY402`) |
| `max_state_tokens` | positive integer | State size cap (`JY403`) |
| `data_collection` | `deny` \| `allow` | Enforced by adapters; `deny` fails closed if a provider cannot honor it |

## 2. Type System

- Primitives: `string`, `number`, `boolean`
- Media primitives (input/state only): `image`, `audio`, `video`, `pdf`
- String literals & unions: `"a" | "b" | "c"`
- Arrays: `T[]`
- Optionals: `T?` (nullable)
- Records: `{ field: Type, ... }`
- Named aliases: `type Lane = "fast" | "slow"`

Input fields accept an optional literal default (`= 0`, `= false`, `= "us"`). Only fields explicitly projected into a node's `state:` are sent to the model; note that execution traces still record returned outputs, and `includeState: true` (`--trace-state`) or `jevy render --input` include local input values when supplied.

Media types (`image`, `audio`, `video`, `pdf`) are opaque input/state values: they cannot appear in `output` or `escalate ... returns:`, cannot take defaults, and cannot be ordered, dereferenced, or compared except against `null` (`input.photo != null` for optional narrowing; `len(input.photos)` works on arrays). At runtime, a media value is either `{ url, mimeType? }` (strict `http://` or `https://` URL with a valid host, or canonical padded base64 `data:` URL) or `{ data, mimeType, filename? }` (canonical padded base64 + valid `type/subtype` MIME matching `image/*`, `audio/*`, `video/*`, or `application/pdf`). In a union with two or more media kinds (e.g. `image | pdf`), a bare `{ url }` must include `mimeType` or use a `data:` URL. With `includeState: true`, traces print compact summaries (`<image image/png 42 KB>` for inline bytes and `<image https://host>` — scheme and host only, stripping paths, credentials, and signed query strings — for remote URLs), while `stateHash` hashes the full media descriptor and ordered media refs. For `max_state_tokens`, media entries use fixed reference estimates (`image: 256`, `audio: 512`, `pdf: 512`, `video: 1024`).

Optional values (`T?`) cannot be ordered (`<`, `<=`, `>`, `>=`), dereferenced (`.field`), or tested for membership without narrowing (`x != null`) or coalescing (`x ?? fallback`) (`JY203`).

## 3. Nodes

### `guard <name>`
Pure local routing; makes zero model calls. Evaluates `when <bool-expr> -> <target>` in order and requires a final `else -> <target>`.

### `judge <name>`
Makes one System-1 / decision-model call over projected `state:` and routes on the normalized probabilities plus any local `input` fields.

- `state:` accepts either shorthand `[input.a, input.b]` or named `{ key: expr }`. Only projected state is sent to the model.
- Node-level `min_confidence` / `min_margin` (0..1) apply to questions that don't override them.
- Question kinds:
  - `bool { ask: "..." [true: "..." false: "..."] [min_confidence: ...] [min_margin: ...] [default: true|false] }`
  - `choice { ask: "..." options { k1: "..." k2: "..." } [min_confidence: ...] [min_margin: ...] [default: k1] }`
  - `score { ask: "..." levels ["...", "..."] [min_confidence: ...] [min_margin: ...] [default: 0] }` *(at least 2 levels; OpenAI Luna caps at 10, `JY502`)*
- Failure handlers: `on uncertain -> <target>` and `on error -> <target>`.
- Routing: either ordered `route { when <expr> -> <target> ... else -> <target> }` or exhaustive `match <choice_question> { opt -> <target> ... }`.

### `escalate <name>`
Calls a larger model when a flow explicitly delegates an edge case:
`model?`, `state`, `ask`, `returns: output | <Type>`, optional `max_output_tokens`, optional `then -> <target>`, required `on error -> <target>`.

Strict structured-output APIs require a JSON object at the schema root: record answers travel as-is, while non-record answers (scalars, arrays, unions) are wrapped in `{ "value": <answer> }` on the wire and unwrapped after validation. For a scalar `"x"`, `mockAdapter` scripts `{ value: "x" }`, and the Rust/C/Python/WASM session API accepts `{"content": "{\"value\":\"x\"}"}` or `{"value": {"value": "x"}}`.

### `leaf <name>`
Optional terminal node returning an output value, e.g. `leaf done { return "ticket" }` or `leaf done { return { action: "ticket", priority: 2 } }`. Targets in `guard`, `judge`, and `match` may also inline `return <expr>` directly; `leaf` is mainly useful when sharing a multi-field output record across several branches.

## 4. Expressions & Built-ins

Precedence from lowest to highest:
1. `or`
2. `and`
3. `not`
4. `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`
5. `??`
6. `.field`

Built-in functions:
- `starts_with(str, prefix) -> boolean`
- `ends_with(str, suffix) -> boolean`
- `contains(str, substr) -> boolean`
- `lower(str) -> string`
- `len(str | T[]) -> number`
- `any_in(T[], T[]) -> boolean`

Reserved identifiers (cannot be used as node or question names): `input`, `answer`, `return`, `when`, `else`, `and`, `or`, `not`, `in`, `true`, `false`, `null`.

## 5. Local Confidence Normalization

Providers differ in how they compute or omit confidence fields. `jevy` ignores provider-reported confidence scores and derives all routing metrics locally from raw probabilities (checking that probabilities are in `[0, 1]` and sum to `1 ± 0.005`; ties break in DSL declaration order):

- **`bool`** (probability `p` for `true`):
  - `label = p >= 0.5`
  - `margin = |2p - 1|`
  - `confidence = margin`
  - `entropy = H([p, 1 - p])` (bits)
- **`choice`** (`k >= 2` options, top two probabilities `p_1 >= p_2`):
  - `label = argmax`
  - `margin = p_1 - p_2`
  - `confidence = max(0, (p_1 - 1/k) / (1 - 1/k))`
  - `entropy = H(p)`
- **`score`** (`k >= 2` levels indexed `0..k-1`, winning level `L`):
  - `label = L`, `level = L`
  - `expected = sum(i * p_i)`
  - `margin = p_1 - p_2`
  - `mad = sum(|i - L| * p_i)`
  - `uniform_mad = floor(k^2 / 4) / k`
  - `confidence = max(0, 1 - mad / uniform_mad)`

A question passes its thresholds iff `confidence >= min_confidence` (when set) and `margin >= min_margin` (when set).

## 6. Diagnostic Codes

| Code | Severity | Meaning |
|---|---|---|
| `JY001` | error | Lexer error (unexpected token / unterminated literal) |
| `JY002` | error | Parse error or excessive nesting |
| `JY003` | error | Invalid flow semantic version (`MAJOR.MINOR.PATCH`) |
| `JY006` | error | Reserved identifier used as node or question name |
| `JY008` | error | Out-of-range numeric setting or fewer than 2 options/levels |
| `JY009` | error | Duplicate name in state or declaration list |
| `JY010` | error | Question name does not match `[A-Za-z0-9_-]{1,64}` |
| `JY101` | error | Cycle in flow graph (must be a DAG) |
| `JY102` | error | Unreachable node |
| `JY103` | error | Invalid, duplicate, or non-exhaustive `match` |
| `JY104` | error | Unknown jump target |
| `JY105` | error | `min_confidence`/`min_margin` cannot affect routing |
| `JY106` | error | Question lacks `default`, `on uncertain`, or `on error` |
| `JY107` | warning | Arm follows unconditional `when true` |
| `JY201` | error | Out-of-scope identifier or unknown field |
| `JY202` | error | Type error in expression or `when` condition |
| `JY203` | error | Un-narrowed optional (`T?`) value |
| `JY204` | error | Return value does not conform to `output` schema |
| `JY205` | error | Invalid question `default` literal |
| `JY302` | error | Host policy requires `data_collection: deny` |
| `JY401` | error | Worst-case call count exceeds `max_calls` |
| `JY402` | error | Estimated worst-case cost exceeds `max_cost_usd` |
| `JY403` / `JY404` | error / warning | Estimated state tokens exceed cap |
| `JY501` | warning | Prompt strings are literal and do not interpolate |
| `JY502` | warning | Score question has >10 levels (rejected by OpenAI Luna) |

## 7. Adapters

Every hosted adapter accepts `{ apiKey, model?, baseUrl?, fetch?, timeoutMs? }`:

| Adapter | Default Model | Modalities | Notes |
|---|---|---|---|
| `openRouterAdapter` | `typesafe/jev-1.14` | text, `image` *(inline PNG/JPEG on Jev)* | Also routes `openai/gpt-6-luna-decisions`, `google/gemini-decision-1`. Sends plain-string context + `image_url` parts; rejects remote URLs or non-PNG/JPEG on `typesafe/jev*`. Enforces `data_collection: deny` via provider routing. |
| `openAIAdapter` | `gpt-6-luna` | text, `image` | Max 400 questions, max 10 score levels. Sends `input_image` parts; rejects `pdf`, `audio`, `video`. Fails closed on `data_collection: deny`. |
| `geminiAdapter` | `gemini-decision-1` | text, `image`, `audio`, `video`, `pdf` | Maps whole-request safety 400s to `refusal`; sends `pdf` as a `document` part. Fails closed on `data_collection: deny`. |
| `mockAdapter` | `mock` | all | Scripted answers keyed by node and question; no network or API key. |

Unsupported modalities fail closed with `AdapterError("unsupported_media")` before any HTTP request, routing to `on error` without counting a call.

## 8. CLI

```bash
jevy check  <flow.jevy> [more files] [--model ID]
jevy graph  <flow.jevy> [more files]
jevy run    <flow.jevy> --input in.json [--mock script.json | --provider openrouter|openai|gemini] [--model ID] [--trace | --trace-state]
jevy render <flow.jevy> [--input in.json] [--trace trace.json | --mock script.json] [--layout wide|tall] [-o flow.svg]
```
