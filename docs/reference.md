# jevy Technical Reference

This document describes the `.jevy` language, static checker, local probability normalization, provider adapters, and CLI.

## 1. File Structure

```text
flow <Name> <MAJOR.MINOR.PATCH> { <header-entries> }
[type <Alias> = <TypeExpr>]*
input  { <fields> }
[store { <defaulted-fields> }]
output: <TypeExpr>   // or record shorthand: output { <fields> }
[let <name> = first(input.<path>, <row> => <predicate>)]*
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
| `max_probes` | positive integer | Static worst-case probe-call cap (`JY406`) |
| `max_resumes` | positive integer | Static worst-case wait-resume cap; required for cyclic waits (`JY407`) |
| `max_cost_usd` | positive number | Static worst-case reference-cost cap (`JY402`) |
| `max_state_tokens` | positive integer | Oversize projected state raises `state_too_large` before a call |
| `max_scan_items` | positive safe integer | Maximum length of each array used by `any` or `first` |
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

The checker tracks non-null paths through `not`, short-circuit `and` and `or`, and both operand orders of comparisons with `null`. A matching arm receives the true facts. Later arms and `else` inherit the false facts. On a jump, immutable input and selector facts survive. A join keeps only facts shared by **every** incoming edge, even two arms from one node. Error and uncertainty handlers start with the facts known on entry to the node. Questions, escalation answers and row variables stay local. Adapter state is detached from the checked snapshot.

### Selecting one record

```jevy
flow Review 1.0.0 { max_scan_items: 2 }
input { runs: { actor: string, finished: boolean }[] }
output: boolean
let latest = first(input.runs, r => r.finished)
start -> verify
guard verify {
  when latest == null -> return false
  else -> compare
}
leaf compare { return any(input.runs, r => r.actor != latest.actor) }
```

This example accepts two rows. Pick a limit that accommodates a complete snapshot. `first` selects the first matching element in input order and returns `null` if none matches. The host supplies ordering and completeness. For a freshness policy, select the latest finished review **before** testing its revision. Otherwise an older review might win. Selectors are evaluated once after validation, may read only input and their row, and cannot reference each other. Place them between `output` and `start`.

`any` stops at the first match and returns false for an empty array. Both forms require a non-null input array path and a non-null boolean predicate. The row is lexical. Use scalar comparisons, null tests and scalar membership in literal lists. Nested scans, `any_in` inside a scan, row shadowing, and deep comparisons are rejected. There are no general lambdas, effectful callbacks or model calls inside predicates.

Supply a positive safe integer through `max_scan_items`, host policy `maxScanItems` or CLI `--max-scan-items N`. The smallest limit wins. Every referenced array is checked against that limit before selectors or routing, including branches that could exit early. An oversized array fails input validation at its path. Nothing is truncated.

`analysis.maxPredicateVisits` adds one limit per selector and per syntactic scan at a node, summed along the longest such path. It conservatively counts mutually exclusive inline returns at the same node. It bounds predicate evaluations per traversal. Input validation, bytes, string work, existing list operations and replay of JSON session prefixes are separate costs. Flows without scans omit the field.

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

#### Ordered uncertainty

An outer `on uncertain` takes priority over all routes, including `match`. To check a higher-priority rule first, put one handler inside `route` after at least one `when` and before `else`. Keep a separate `on error`. The two uncertainty placements are mutually exclusive.

```jevy
on error -> return "needs_human"
route {
  when blocked -> return "rework"
  on uncertain -> return "needs_human"
  when approved -> return "pass"
  else -> return "rework"
}
```

The entire batch is validated first. Errors, malformed or missing answers and refusals preempt early matches. Cancellation aborts. An earlier true arm wins if its evaluated test and return can be resolved. Reading an uncertain, non-defaulted label or numeric metric immediately takes the handler, even inside an inline return. `true or low` can match while `low or true` stops. `not` and `??` cannot hide uncertainty. A typed default supplies a label. You can inspect `.confident` and `.defaulted` explicitly. On reaching the handler, any remaining unresolved question triggers it. Traces identify the blocking question. Keep approval branches after the handler in a fail-closed gate.

### `escalate <name>`
Calls a larger model when a flow explicitly delegates an edge case:
`model?`, `state`, `ask`, `returns: output | <Type>`, optional `max_output_tokens`, optional `then -> <target>`, required `on error -> <target>`.

Strict structured-output APIs require a JSON object at the schema root: record answers travel as-is, while non-record answers (scalars, arrays, unions) are wrapped in `{ "value": <answer> }` on the wire and unwrapped after validation. For a scalar `"x"`, `mockAdapter` scripts `{ value: "x" }`, and the Rust/C/Python/WASM session API accepts `{"content": "{\"value\":\"x\"}"}` or `{"value": {"value": "x"}}`.

### `probe <name>`
Calls a host-provided read-only `ProbeAdapter` over an explicit `params:` allowlist and strictly validates the returned JSON against `returns:`.

```jevy
probe fetch {
  source: "web_search"
  params: { query: input.query, cursor: store.cursor }
  returns: Batch as batch          // `as <var>` optional; defaults to the node name
  on error as err -> handle_error  // `as <err>` optional; binds { code, retryable }
  then -> check_empty
}
```

- Only fields listed in `params:` leave the process; `data_collection` and a deterministic `idempotencyKey = sha256([runId, flowName, nodeId, resumes, params])` travel on `ProbeRequest`.
- Returned values are validated strictly against `returns:` (schema failures route to `on error` with `code: "schema_violation"`, `retryable: false`).
- Burst-local bindings from `probe` (`then` / `on error`) and `wait` (`on event`) survive through downstream synchronous nodes and converge at DAG joins via exact-type intersection (same name and equal type). All burst-local bindings clear when crossing a `wait` suspension.
- Under `max_cost_usd`, probes require a `"probe:<source>"` entry (`{ kind: "probe", perCallUsd, p95Ms? }`) in `policy.pricing` (`JY403`).

### `wait <name>` and durable `store`
Suspends a flow into a pure JSON `Checkpoint` (`checkpointVersion: 1`, `flowName`, `flowVersion`, `flowHash`, `runId?`, `currentNode`, `input`, `store`, `resumes`, `usage`, `resumeTrigger`, `suspendedAt`, `waitToken`) so hosts can pause across days without holding a process or VM.

```jevy
store {
  checks: number = 0
  errors: number = 0
  cursor: string? = null
}

wait rest {
  after_seconds: input.cadence_seconds
  deadline: input.deadline_at
  on timer -> fetch
  on event "monitor_batch" as batch: Batch -> check_empty
  on deadline -> finish_expired
  on limit -> finish_expired
  on cancel -> return { status: "cancelled", checks: store.checks, errors: store.errors, evidence: [] }
}
```

- Every `store` field requires a literal default and cannot contain media (`JY204`). Update fields atomically on transitions with `-> target with { checks: store.checks + 1 }`.
- `wait` requires `on cancel` and at least one wakeup arm (`on timer` paired with `after_seconds`, or one or more uniquely named `on event` arms). `deadline` pairs with `on deadline`.
- Removing repeating wakeup edges (`on timer`, `on event`) must leave a strict DAG (`JY101`). Cyclic waits require `on limit` (`JY108`) and `max_resumes` (`JY407`).
- `resumes` increments only on `timer` and `event` wakeups (never on `deadline`, `cancel`, or `limit`). Once `resumes >= max_resumes`, entering `wait` takes `on limit` synchronously without suspending.
- Runtime fails closed on non-positive/non-finite `after_seconds` (`invalid_wait`), invalid ISO-8601 `deadline` (`invalid_wait`), or checkpoints larger than `maxCheckpointBytes` (default 64 KiB, `checkpoint_too_large`).
- Use `startFlow` / `resumeFlow` in TypeScript (`Session::resume` / `resume_session_json` in Rust/Python/WASM/C) and `isResumeCompatible(oldFlow, newFlow)` to verify safe in-place upgrades of sleeping flows.

### `leaf <name>`
Optional terminal node returning an output value, e.g. `leaf done { return "ticket" }` or `leaf done { return { action: "ticket", priority: 2 } }`. Targets in `guard`, `judge`, and `match` may also inline `return <expr>` directly; `leaf` is mainly useful when sharing a multi-field output record across several branches.

## 4. Expressions & Built-ins

Precedence from lowest to highest:
1. `or`
2. `and`
3. `not`
4. `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`
5. `+`, `-` (finite numbers; runtime overflow fails closed with `arithmetic_overflow`)
6. `??`
7. `.field`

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
| `JY108` | error | Incomplete `wait` contract (missing wakeup, mismatched `after_seconds`/`deadline`, or cyclic `wait` without `on limit`) |
| `JY201` | error | Out-of-scope identifier or unknown field |
| `JY202` | error | Type error in expression or `when` condition |
| `JY203` | error | Un-narrowed optional (`T?`) value |
| `JY204` | error | Return value does not conform to `output` schema |
| `JY205` | error | Invalid question `default` literal |
| `JY302` | error | Host policy requires `data_collection: deny` |
| `JY401` | error | Worst-case call count exceeds `max_calls` |
| `JY402` | error | Estimated worst-case cost exceeds `max_cost_usd` |
| `JY403` / `JY404` | error / warning | Model lacks valid pricing with / without a USD cap |
| `JY405` | error | Unbounded scan or unsafe total predicate count |
| `JY406` | error | Worst-case probe count exceeds `max_probes` |
| `JY407` | error | Worst-case resumes exceed `max_resumes` or cyclic `wait` lacks `max_resumes` |
| `JY501` | warning | Prompt strings are literal and do not interpolate |
| `JY502` | warning | Score question has >10 levels (rejected by OpenAI Luna) |

### Model routing and cost

Leave the DSL model unset for host selection. A node pin overrides the flow pin, followed by the host fallback. Judge and escalation routes are independent. Uncapped compilation may estimate against a reference rate and warn with `JY404`. A USD cap from the header or `maxCostUsd` requires known pricing. Bind the model and its rate together in the compile policy. TypeScript `jevy()` and the JSON bindings infer missing policy models from the run options. TypeScript also considers adapter defaults.

With a USD cap, the compiled fallback is sent even when runtime options omit a model. A conflicting option or adapter default on an unpinned node stops the whole run with `model_mismatch` before the first request. A conflicting reported model also stops execution. Use the same concrete model ID for checking, routing and receipts. Recompile when routing changes. Uncapped `runFlow` retains late binding. Provider selection, rate freshness, retries, actual spend and enforcement of provider retention settings remain the host's responsibility. A custom adapter must honor the request and report the actual model. `requireZeroRetention` rejects flows that opt into `allow`. Projected content still goes to the chosen provider.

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

All four commands accept `--max-scan-items N`.

```bash
jevy check  <flow.jevy> [more files] [--model ID]
jevy graph  <flow.jevy> [more files]
jevy run    <flow.jevy> --input in.json [--mock script.json | --provider openrouter|openai|gemini] [--model ID] [--trace | --trace-state]
jevy render <flow.jevy> [--input in.json] [--trace trace.json | --mock script.json] [--layout wide|tall] [-o flow.svg]
```
