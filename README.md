# jevy

A small, statically checked language for decision programs: explicit rules paired with system-1 decision models like Jev, gpt-6-luna, and Gemini Decision 1 in one file.

**Try it in the browser:** [sangbox.com/jevy](https://sangbox.com/jevy)

![One run of examples/pager-router.jevy: the alert goes to the model, local process facts bypass the model, and rule 3 triggers roll_back](docs/diagrams/jevy-hero.png)

## What is a decision program?

A decision program takes an input and picks an outcome. Part of that work is plain code, like checking a deploy age, a customer tier, or a refund window. The rest is a judgment call a decision (system-1) model like Jev can score as a probability, like whether an alert is hitting real customers or whether an email expects a reply.

`jevy` puts both halves in a single `.jevy` file. You declare the inputs, the questions to score, the confidence thresholds, and the ordered rules that pick the action. Only fields you explicitly put in `state` are sent to the model, and uncertain or failed calls always route to an explicit fallback.

## Example

[`examples/pager-router.jevy`](examples/pager-router.jevy):

```jevy
flow PagerRouter 0.2.0 { max_calls: 1 }

input { alert: string  tier: number  deploy_age_min: number }
output: "page_security" | "page_oncall" | "roll_back" | "snooze" | "ticket"
start -> read_alert

judge read_alert {
  state: [input.alert]
  min_confidence: 0.6
  security: bool { ask: "Does this look like a security incident?" }
  data_loss: bool { ask: "Could data be lost or corrupted?" }
  customers_hit: bool { ask: "Are real customers failing right now?" }
  flapping: bool { ask: "Does this read like a noisy check that flaps on its own?" }

  on uncertain -> return "page_oncall"
  on error -> return "page_oncall"
  route {
    when security -> return "page_security"
    when data_loss -> return "page_oncall"
    when customers_hit and input.deploy_age_min <= 30 -> return "roll_back"
    when customers_hit and input.tier == 1 -> return "page_oncall"
    when flapping -> return "snooze"
    else -> return "ticket"
  }
}
```

Only `input.alert` is sent to the model. `tier` and `deploy_age_min` stay local.

Run it from TypeScript:

```ts
import { readFile } from "node:fs/promises";
import { formatTrace, jevy, openRouterAdapter } from "@sangddn/jevy";

const source = await readFile("examples/pager-router.jevy", "utf8");
const input = {
  alert: "checkout-api p99 4.8s, 5xx 12% since 03:09. EU card payments timing out.",
  tier: 1,
  deploy_age_min: 11,
};

const adapter = openRouterAdapter({ apiKey: process.env.OPENROUTER_API_KEY! });
const { output, trace } = await jevy(source, input, { adapter });
console.log(output);               // "roll_back"
console.error(formatTrace(trace)); // exact probabilities + which rule fired
```

## What `jevy check` catches

Because a `.jevy` flow is a constrained file rather than arbitrary code, you can store it as data, diff it in git, and verify it before it ships:

- **Explicit model state boundary:** only fields you project in `state: [...]` are sent to the model; local rules run in-process. (Note that local traces still record returned outputs, and `--trace-state` or `jevy render --input` include local values you supply.)
- **Fail-closed routing:** every `judge` node must handle low-confidence or failed answers via `on uncertain`, `on error`, or a question `default` (`JY106`).
- **Termination and exhaustiveness:** the flow graph must be acyclic (`JY101`), `match` blocks must cover every option (`JY103`), and types narrow across guards and branches (`JY201`–`JY205`).
- **Call and cost bounds:** static checks enforce `max_calls` and `max_cost_usd` on the worst path (`JY401`–`JY402`).

## Iterating and evaluating

Treat a `.jevy` file the way you treat an LLM prompt: version it, run it against labeled cases, inspect the trace, and tighten the questions or thresholds until the failure modes disappear.

System-1 models read `state` once and score every question in the same call, so splitting one broad judgment into a few concrete yes/no questions is cheap and often improves accuracy sharply. Optimizers like [`dspy-side-questions`](https://github.com/cmpnd-ai/dspy-side-questions) automate that loop by proposing candidate yes/no side questions from failed traces and keeping the ones that move your metric.

For offline tests and CI, pass `mockAdapter` to replay scripted probabilities deterministically without hitting a network.

## Providers and custom clients

The engine is sans-IO: it only needs a `judge(req) -> { answers }` callback. If you already use OpenRouter, OpenAI, Gemini, Vercel AI SDK, LiteLLM, or an internal gateway, wrap your existing client in ~15 lines to keep your own auth, retries, and observability.

Confidence, margin, and entropy are computed locally from raw probabilities, so `min_confidence: 0.6` and `min_margin: 0.2` behave identically across providers.

Four small zero-dependency adapters are included out of the box (`{ apiKey, model?, baseUrl?, fetch?, timeoutMs? }`):

| Adapter | Default model | Modalities | Notes |
|---|---|---|---|
| `openRouterAdapter` | `typesafe/jev-1.14` | text, `image` *(inline PNG/JPEG on Jev)* | Routes Jev, `openai/gpt-6-luna-decisions`, and `google/gemini-decision-1`; supports `data_collection: deny` |
| `openAIAdapter` | `gpt-6-luna` | text, `image` | Up to 400 questions and 10 score levels per call; fails closed on `data_collection: deny` |
| `geminiAdapter` | `gemini-decision-1` | text, `image`, `audio`, `video`, `pdf` | Maps safety rejections to `refusal`; fails closed on `data_collection: deny` |
| `mockAdapter` | `mock` | all | Scripted answers for offline tests and CI |

Flows can declare multimodal inputs (`image`, `audio`, `video`, `pdf`) and project them straight into `state: [...]`. If a flow sends a modality a provider doesn't accept, the adapter fails closed (`unsupported_media`) before making an HTTP request and routes to `on error`.

## Durable watches and probes in 0.5

Open the [Web Watch playground](https://sangbox.com/jevy?example=web-watch) to step through a multi-day condition watch. Trigger a timer poll, push an external event batch, hit the deadline, or cancel while inspecting the live JSON checkpoint.

[`examples/web-watch.jevy`](examples/web-watch.jevy) combines read-only `probe` nodes, a small typed `store` block, and upgrade-safe `wait` suspension:

- **Gatherer → judge separation:** `probe` calls a host-supplied `ProbeAdapter` with an explicit `params:` allowlist and strict schema validation. Quiet polls with zero new items skip the `judge` node completely. Source errors route to `on error` (with optional `as err` carrying `{ code, retryable }`), never masquerading as "no match".
- **Upgrade-safe durable checkpoints:** `startFlow` / `resumeFlow` (and Rust/Python/WASM/C `resumeSession`) serialize checkpoints as pure ~1 KB JSON (`checkpointVersion: 1`, `currentNode`, `input`, `store`, `resumes`, `usage`, `resumeTrigger`, `waitToken`) with zero VM snapshots or closures. `isResumeCompatible(oldFlow, newFlow)` statically verifies safe in-place upgrades of sleeping flows.
- **Bounded termination:** Synchronous paths stay strictly acyclic (`JY101`). Cycles are allowed only through `wait` wakeups and require `max_resumes` (`JY407`) plus `on limit` (`JY108`), so worst-case `max_calls`, `max_probes`, `max_resumes`, and `max_cost_usd` remain statically verified.

## Completion gates in 0.4

Open the [Completion Gate playground](https://sangbox.com/jevy?example=completion). Expand a run, change the reviewed head, or switch off the optional change. The local guards update immediately. Try a confident family conflict with an uncertain report to see the ordered handler in action.

[The example](examples/completion-gate.jevy) selects a single witness from a complete, newest-first history. It checks the head and author identity locally, then asks about model families across aliases and fallbacks. It sends the history with short-lived labels to the judge. Use only data cleared for that projection. Its four-row demo budget supports two reviews and two authors. Set a real budget from your complete snapshot size and reject overflow.

```sh
jevy run examples/completion-gate.jevy --input test/fixtures/completion-input.json --mock test/fixtures/completion-mock.json --trace
```

The command uses fixtures from this repository. See the [language reference](docs/reference.md) for null proofs, bounded selectors and cost policy, and the [migration notes](CHANGELOG.md) before upgrading a host.

## CLI and diagrams

```bash
jevy check  examples/pager-router.jevy
jevy run    examples/pager-router.jevy --input in.json --mock script.json --trace
jevy render examples/pager-router.jevy --input in.json --mock script.json -o flow.svg
```

`jevy render` produces a standalone SVG diagram (static or trace-highlighted, `--layout wide|tall`) with zero external dependencies.

## Using `jevy` with coding agents

Point Claude Code, Codex, or Cursor at:

- [`skills/jevy/SKILL.md`](skills/jevy/SKILL.md) — authoring skill (grammar, patterns, common mistakes, `JY*` fixes)
- [`docs/reference.md`](docs/reference.md) — full language, normalization math, and CLI reference

## Install

```bash
npm i @sangddn/jevy   # TypeScript / JavaScript (zero dependencies)
pip install jevy      # Python (Rust core via PyO3)
cargo add jevy-core   # Rust (sans-IO core)
```

## Backends

`.jevy` is a language-agnostic format backed by a 305-case JSON conformance suite (`conformance/`):

- **TypeScript** (`src/`): zero-dependency runtime for Node, Bun, Deno, Cloudflare Workers, and browsers.
- **Rust core** (`crates/jevy-core`): sans-IO compiler, normalizer, and stepping evaluator with bindings for **WASM** (`crates/jevy-wasm`), **Python** (`crates/jevy-python`), and **C / Swift / Go** (`crates/jevy-c`, `crates/jevy-c/include/jevy.h`).

## Examples

- [`examples/support-triage.jevy`](examples/support-triage.jevy) — fraud/legal priority rules + nullable `charge_cents` narrowing
- [`examples/inbox-triage.jevy`](examples/inbox-triage.jevy) — VIP/no-reply `guard` before a `score` + `bool` judge
- [`examples/pager-router.jevy`](examples/pager-router.jevy) — on-call routing with local deploy age and tier checks
- [`examples/pr-review-gate.jevy`](examples/pr-review-gate.jevy) — path/size guard + `choice` test-adequacy check
- [`examples/completion-gate.jevy`](examples/completion-gate.jevy) — raw run history, optional nested records and a priority failure before `on uncertain`
- [`examples/web-watch.jevy`](examples/web-watch.jevy) — vendor-neutral `probe`, typed `store`, and upgrade-safe durable `wait` suspension across timer polls and push events
- [`examples/claim-review.jevy`](examples/claim-review.jevy) — multimodal damage photo (`image?`) + invoice (`pdf?`) with local claim-amount rules
