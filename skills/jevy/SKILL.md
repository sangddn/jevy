---
name: jevy
description: Write, edit, typecheck, test, and visualize .jevy decision flows. Load when creating or modifying .jevy files, wiring jevy into a TypeScript/Rust/Python backend, fixing JY* compiler diagnostics, or rendering flow diagrams.
---

# jevy Authoring Skill

Last updated: 2026-12-18 (jevy v0.5.0) · Latest: https://raw.githubusercontent.com/sangddn/jevy/main/skills/jevy/SKILL.md

`jevy` is a small, statically checked DSL for hybrid decision logic: deterministic rules (`tier == 1`, `deploy_age_min <= 30`) combined with System-1 / decision-model calls (TypeSafe Jev, OpenAI `gpt-6-luna`, Gemini Decision 1) in one self-contained file.

## Workflow

1. Write or edit `<name>.jevy`.
2. Run `jevy check <name>.jevy` and fix every `JY*` error (see diagnostic table below).
3. Test locally with `mockAdapter` (no API key required) via `jevy run <name>.jevy --input in.json --mock script.json --trace`.
4. Render a diagram for review with `jevy render <name>.jevy --input in.json --mock script.json -o flow.svg` (or static `jevy render <name>.jevy -o flow.svg`).

## Syntax Cheat Sheet

Every `.jevy` file has sections in order: `flow`, optional `type` aliases, `input`, optional `store`, `output`, optional `let` selectors, `start -> <node>`, and one or more nodes (`guard`, `probe`, `judge`, `escalate`, `wait`, optional `leaf`).

```jevy
flow PagerRouter 0.2.0 {
  max_calls: 1
  // Optional header fields:
  // max_cost_usd: 0.01
  // max_scan_items: 2  // example only, choose a complete snapshot limit
  // max_state_tokens: 4000
  // data_collection: deny   // or allow
  // model: "typesafe/jev-1.14"
  // escalate_model: "..."
}

// Optional type aliases:
// type Severity = "low" | "medium" | "high"

input {
  alert: string
  tier: number
  deploy_age_min: number
  retries: number = 0                 // optional literal default
}

// Any type works here (scalar union, primitive, alias, optional, array, or record).
// For a multi-field record, you can also use shorthand: output { action: ..., priority: number }
output: "page_security" | "page_oncall" | "roll_back" | "snooze" | "ticket"

start -> hard_rules

// Deterministic short-circuit before any model call.
guard hard_rules {
  when input.tier == 0 -> return "page_security"
  else -> read_alert
}

// System-1 / decision-model call. Only fields listed in `state` leave your process.
judge read_alert {
  state: [input.alert]                // or object form: state: { msg: input.alert }
  min_confidence: 0.6                 // optional node-level default (0..1)
  // min_margin: 0.3                  // optional node-level default (0..1)

  security: bool {
    ask: "Does this look like a security incident?"
    // optional: true: "...", false: "...", min_confidence: 0.7, min_margin: 0.3, default: false
  }
  customers_hit: bool { ask: "Are real customers failing right now?" }

  // Other question kinds:
  // severity: choice {
  //   ask: "Which lane fits best?"
  //   options { low: "Cosmetic", high: "User-facing outage" }
  //   min_margin: 0.3
  // }
  // urgency: score {
  //   ask: "How urgent is this?"
  //   levels ["Can wait", "Today", "Right now"]   // <= 10 levels for OpenAI Luna
  // }

  on uncertain -> return "page_oncall"   // required unless every question has a default or handles uncertainty
  on error -> return "page_oncall"       // provider errors / refusals route here

  route {
    when security -> return "page_security"
    when customers_hit and input.deploy_age_min <= 30 -> return "roll_back"
    when customers_hit and input.tier == 1 -> return "page_oncall"
    else -> return "ticket"
  }
  // Alternative to `route` for a `choice` question (exhaustive, checked by JY103):
  // match severity {
  //   low -> return "ticket"
  //   high -> return "page_oncall"
  // }
}

// Optional reusable terminal node when several branches share a multi-field output record:
// leaf escalate_ticket { return { action: "ticket", priority: 2 } }
```

## Expressions & Question Properties

- **Types:** `string`, `number`, `boolean`, media (`image`, `audio`, `video`, `pdf` — input/state only), string literals `"a" | "b"`, arrays `T[]`, optional `T?`, records `{ k: T }`, type aliases.
- **Media inputs:** runtime values are `{ url, mimeType? }` (strict `http(s)` URL or padded base64 `data:` URL) or `{ data, mimeType, filename? }` (canonical padded base64; mixed media unions like `image | pdf` require `mimeType` or a `data:` URL). Media values can be projected into `state:`, null-checked (`input.photo != null`), or counted in arrays (`len(input.photos)`), but cannot appear in `output` or take defaults. Provider support: OpenRouter/Jev (`image`, inline PNG/JPEG only), OpenAI (`image`), Gemini (`image`, `audio`, `video`, `pdf`); unsupported kinds fail closed to `on error` (`unsupported_media`).
- **Operators (lowest to highest precedence):** `or`, `and`, `not`, comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`), additive (`+`, `-` on finite numbers), null coalesce (`??`), field access (`.`).
- **Built-ins:** `starts_with(s, prefix)`, `ends_with(s, suffix)`, `contains(s, sub)`, `lower(s)`, `len(s_or_arr)`, `any_in(arr, targets)`.
- **Question values in `route`:**
  - `q` itself evaluates to the winning label (`boolean` for `bool`, `string` for `choice`, `number` index `0..N-1` for `score`).
  - `q.p`, `q.confidence`, `q.margin`, `q.entropy`, `q.confident` are available on every question.
  - `q.expected` is available on `score` questions (probability-weighted mean level).
- **Null narrowing** carries across arms and graph edges. After `when input.review == null -> return "rework"`, later arms and their destinations can use `input.review.head`. At joins every incoming edge must prove presence.
- **Raw history** uses `any(input.runs, r => r.edited)` or `let latest = first(input.runs, r => r.finished)` between output and start. Check `latest == null` first. Select the newest finished record before checking its revision. Require complete, ordered rows and a header `max_scan_items` or policy `maxScanItems`. Overflow rejects the input. No nested scans or selector chains.
- **Priority** uses `on error -> return "human" route { when blocked -> return "rework" on uncertain -> return "human" else -> return "pass" }`. An unresolved read immediately takes the handler. Place approvals after it. Outer uncertainty still preempts the whole route.
- **Routing** can omit model pins. A host with a USD cap must price and execute the same concrete model. Recompile on route changes. Explicitly project only model-visible state.
- **External evidence (`probe`) & durable `wait`:** Use `probe <name> { source: "...", params: { ... }, returns: T [as var], on error [as err] -> ..., then -> ... }` for read-only host-supplied evidence; bindings converge across DAG joins when name and type match. Use top-level `store { field: Type = default }` + `-> node with { field: expr }` + `wait <name> { after_seconds?, deadline?, on timer?, on event "<ev>" [as v: T]?, on deadline?, on limit?, on cancel }` for multi-day watches. Cyclic waits require `max_resumes` (`JY407`) and `on limit` (`JY108`). Check upgrade compatibility with `isResumeCompatible(oldFlow, newFlow)`.

## Common Mistakes to Avoid

1. **Over-sharing fields in `state:`** — `state:` is an explicit allowlist for model requests. Only project the fields the model needs to judge; keep IDs, tiers, thresholds, and sensitive fields out of `state:` and use them only in local `guard`/`route` rules. (Returned outputs still appear in local traces, so avoid returning raw sensitive inputs if traces are logged.)
2. **Omitting `on uncertain` / `on error` / `default`** — triggers `JY106`. Every question must have a defined fallback path if the model is uncertain or refuses.
3. **Writing policy logic inside `ask:` strings** — keep `ask:` to one narrow factual/semantic question about the state. Put thresholds, tiers, and business rules in `guard` / `route`.
4. **Using template interpolation in `ask:`** — prompt strings are always literal (`JY501`); pass dynamic data through `state:`.
5. **More than 10 `levels` on a `score` question** — triggers `JY502` (OpenAI Luna hard limit is 10 levels).
6. **Using reserved words as node or question names** — `input`, `answer`, `return`, `when`, `else`, `and`, `or`, `not`, `in`, `true`, `false`, `null` are reserved (`JY006`).

## Diagnostic Quick Reference

| Code | Meaning | Fix |
|---|---|---|
| `JY001`–`JY003` | Lex/parse/semver error | Fix syntax or use `MAJOR.MINOR.PATCH` version |
| `JY101` | Cycle in flow graph | Remove back-edges; flows must be DAGs |
| `JY102` | Unreachable node | Connect from `start` or delete unused node |
| `JY103` | Non-exhaustive or invalid `match` | Cover every `choice` option exactly once |
| `JY104` | Unknown target node | Fix typo in `-> target` |
| `JY105` | Threshold cannot affect routing | Add `on uncertain`, a `default`, or check `.confident` |
| `JY106` | Missing fallback on uncertainty/error | Add `on uncertain`, `on error`, or per-question `default` |
| `JY108` | Incomplete `wait` contract | Pair `after_seconds`/`on timer`, `deadline`/`on deadline`, add wakeup, and add `on limit` for cyclic waits |
| `JY201`–`JY204` | Scope, type, null-narrowing, or output mismatch | Narrow `T?` with `!= null`; match `output` schema |
| `JY403`–`JY404` | Missing model or probe pricing | Supply a valid host rate (`probe:<source>` for probes) |
| `JY405` | Missing or unsafe traversal bound | Set a safe limit for the complete input snapshot |
| `JY401`–`JY402`, `JY406`–`JY407` | Worst-case calls, cost, probes, or resumes exceed budget | Raise header cap or prune paths; add `max_resumes` for cyclic waits |

For full grammar, confidence math, and adapter details, read `docs/reference.md`.
