# jevy conformance suite

Language-agnostic JSON fixtures that pin down jevy's semantics. They are generated from the
TypeScript reference in `src/`, so they record what the reference actually does, not what we
hoped it does. Any implementation (the Rust core in `crates/jevy-core`, a future Go or Swift
port, or the TypeScript reference itself) passes when it reproduces every fixture.

```sh
node conformance/tools/generate.mjs   # regenerate from src/ (bundles with the repo's esbuild into a temp dir)
cargo test -p jevy-core --test conformance
```

| Directory | Files | Cases | What it pins |
| --- | --- | --- | --- |
| `check/` | 118 | 118 | `checkFlow`: every diagnostic (code, severity, message, span) in order, plus worst-case analysis. Covers all 29 codes `JY001`–`JY502`, all six examples, and the media rules (`image`, `audio`, `video`, `pdf`). |
| `parse/` | 6 | 6 | `parseFlow`: the full AST of each example, spans included. |
| `normalize/` | 4 | 44 | `normalizeAnswer`: label, `p`, `confidence`, `margin`, `entropy`, `expected`, and every failure code. |
| `eval/` | 22 | 115 | End-to-end runs: output plus the full trace (answers, rules, branches, costs) or the error. All six examples, plus edge semantics, including strict media validation (canonical base64, URL hosts, MIME parameters, ambiguous mixed-kind unions), per-element media paths, host-only trace summaries, and reference token estimates. |

## Binding checks

The 150 files contain 283 cases. Run from the repository root with the matching Python wheel installed and the wasm-bindgen CLI version from `Cargo.lock`.

```sh
python3 conformance/tools/python.py
cargo build --release --locked --target wasm32-unknown-unknown -p jevy-wasm
wasm-bindgen --target nodejs --out-dir target/wasm-node target/wasm32-unknown-unknown/release/jevy_wasm.wasm
node conformance/tools/wasm.mjs target/wasm-node/jevy_wasm.js
```

For older Rust toolchains without reference types enabled by default, use `RUSTFLAGS="-Ctarget-feature=+reference-types"` for the WASM build. The bindings distinguish omitted answers (`jevy.MISSING` or JS `undefined`) from JSON null.

## Comparing

Compare JSON structurally: object key order is irrelevant, array order matters, a key that is
absent must stay absent (`undefined` fields are omitted, never `null`). The Rust core matches
every number bit-for-bit on aarch64-apple-darwin; its harness allows a 1e-12 relative difference
so platforms whose `log2` differs by an ULP in `entropy` don't fail spuriously. Parse JSON with a
correctly rounded float parser (for serde_json, enable `float_roundtrip`).

## Fixture shapes

`check/*.json`

```json
{ "description": "...", "source": "flow ...", "policy": { "maxCostUsd": 1 },
  "expected": { "ok": false, "diagnostics": [{ "code": "JY101", "severity": "error", "message": "...",
    "span": { "line": 6, "col": 19, "endLine": 6, "endCol": 20 } }], "analysis": null } }
```

`policy` is optional: `{ requireZeroRetention?, maxCalls?, maxCostUsd?, pricing?, model?, escalationModel? }`.
Spans are 1-based with an exclusive end, and columns count UTF-16 code units.

`normalize/*.json`: `{ "cases": [{ "name", "question", "raw"?, "expected" }] }`. A missing `raw` means
the provider omitted the answer (`missing_answer`). `expected` is `{ "answer": {...} }` or `{ "failure": "code" }`.

`eval/*.json`

```json
{ "source": "...", "options": { "model": "mock", "escalationModel": "mock", "provider": "mock" },
  "cases": [{ "name": "...", "input": {...}, "options": { "includeState": true },
    "responses": { "<nodeId>": <response> },
    "expected": { "output": {...}, "trace": {...} } }] }
```

`expected` is either `{ output, trace }` or `{ error: { kind, message, ... } }`, where `kind` is
`input` (with `issues`) or `execution` (with `code` and `nodeId`). Case `options` extend the file
`options`. A case whose requests carry media also lists `requestMedia: { "<nodeId>": [{ kind, path }] }`,
the `media` refs each request must carry; a request without media omits the field.

## Driving an eval case

Start a session with `source`, `input`, and the merged options. Whenever it asks for a judgment
or escalation, answer with `responses[request.nodeId]`; a case never asks for a node it doesn't
script. Responses take one of these shapes:

| Response | Meaning |
| --- | --- |
| `{ "answers": { "q": { "type": "bool", "p": 0.97 } }, "provider"?, "model"?, "id"?, "usage"? }` | Raw judgment answers. `choice`/`score` answers carry `probabilities`; `{ "type": "refusal" }` is a refusal. |
| `{ "content": "{\"value\":\"x\"}", ... }` | An escalation model's raw JSON text. |
| `{ "error": "timeout" }` | A transport failure (`http`, `timeout`, `network`, `aborted`, ...). |

The expected trace omits fields that a sans-IO core cannot know: `latencyMs`,
`totalLatencyMs`, `startedAt`, and the SHA-256 memo hashes (`nodeHash`, `stateHash`, `flowHash`).
