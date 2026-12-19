# Jevy changes

## 0.5.0 · 2026-12-18

- Add vendor-neutral, read-only `probe` nodes (`ProbeAdapter`, `mockProbeAdapter`, `params:` allowlist, strict `returns:` validation, optional `as <var>` and `on error as <err>` bindings, DAG-join binding meet, `max_probes` / `JY406`, and `"probe:<source>"` pricing).
- Add durable `wait` suspension nodes (`after_seconds`, `deadline`, `on timer`, `on event`, `on deadline`, `on limit`, `on cancel`), top-level defaulted `store { ... }` blocks, atomic `-> node with { ... }` transitions, and finite `+`/`-` counter arithmetic.
- Add upgrade-safe JSON `Checkpoint` (`checkpointVersion: 1`, `waitToken`, `runId`, `usage`, `resumeTrigger`), `startFlow` / `resumeFlow`, `isResumeCompatible(oldFlow, newFlow)`, and fail-closed runtime guards (`invalid_wait`, `checkpoint_too_large`, `resume_limit`, `arithmetic_overflow`).
- Full parity across TypeScript, Rust (`jevy-core`), Python (`jevy`), WASM (`jevy-wasm`), and C (`jevy-c`), plus CLI `--checkpoint`/`--resume`, Mermaid/SVG support, `examples/web-watch.jevy`, and interactive Resume/Checkpoint controls in the playground.

### Upgrading a host from 0.4.0

1. Existing 0.4.0 `.jevy` flows, `runFlow()`, `jevy()`, and `isCompatibleOverride()` remain backward compatible. (`store` is only bound when a top-level `store { ... }` block is declared.)
2. Hosts using `wait` nodes should call `startFlow` / `resumeFlow` (TS), `Session::resume` / `resume_session_json` (Rust/WASM/C), or `jevy.start` / `jevy.resume` (Python), persist `checkpoint` as JSON keyed by `(runId, waitToken)`, and check `isResumeCompatible(oldFlow, newFlow)` before upgrading sleeping watches in place.
3. Hosts using `probe` nodes should supply `ProbeAdapter` (`options.probe` in TS, `Step::NeedProbe` / `supply_probe` in Rust) and pass `"probe:<source>"` rates (`{ kind: "probe", perCallUsd, p95Ms? }`) in `policy.pricing` whenever `max_cost_usd` is enabled.
4. Rust callers matching exhaustively on `Step` or `CompiledNode` should add `NeedProbe`/`Suspended` and `Probe`/`Wait` arms; `SessionOptions` and `CompilePolicy` struct literals should include `..Default::default()`.

## 0.4.0 · 2026-12-16

- Guards and routes narrow optional values through later arms, inline returns, downstream projections and joins. TypeScript adapters receive detached state.
- Use ordered `on uncertain` inside a route for a priority decision. Existing outer handlers keep their behavior. Ordered routes require `on error`.
- Use `any(input.rows, r => ...)` and `let selected = first(input.rows, r => ...)` with a complete ordered snapshot. The CLI, diagrams and playground support the new grammar. Records, nullable records and record arrays are editable in the playground.
- USD-capped runs retain the priced model and reject route or receipt conflicts. The Python and WASM bindings distinguish explicit null from an omitted answer.

### Upgrading a host

1. Upgrade the compiler and runtime together. Recompile source and invalidate cached compiled plans. Rust struct literals may need `..Default::default()` for the new policy field. AST consumers should handle scan expressions, optional selector bindings and the ordered handler position.
2. Existing flows need no scan budget until they use a scan. Supply `max_scan_items` or `maxScanItems` and handle overflow as an input error. New required history arrays change the input contract. Version the gate and its host snapshot together.
3. With `max_cost_usd` or `maxCostUsd`, resolve the model and pricing before compiling. Use that route for execution and verify receipts. Unpriced routes fail with `JY403`. Recompile on `model_mismatch`. A reference estimate does not enforce actual spend.
4. Python callers that used `normalize(None, question)` for a missing answer should use `normalize(jevy.MISSING, question)`. WASM callers use `undefined`. Explicit null now reports `wrong_type`.

See the [reference](docs/reference.md) and [completion gate](examples/completion-gate.jevy).
