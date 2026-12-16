# Jevy changes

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
