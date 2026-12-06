import { get } from "../data.js";
import { normalize } from "../normalize.js";
import { DEFAULT_OPENAI_MODEL, DEFAULT_PRICING, findRate } from "../pricing.js";
import { bearer, endpoint, extractUsage, http, metadata, rejectUnsupportedDataCollection, validateQuestions } from "./http.js";
import { mediaUrl, splitMedia } from "../media.js";
import { AdapterError, requireMedia, type HostedAdapterOptions, type JudgmentAdapter, type JudgmentQuestion, type JudgmentRequest } from "./types.js";

/** The Decisions API reads text, JSON, and images: JSON context as `input_json`, then `input_image` parts.
 * PDFs, audio, and video fail closed before any request. */
function wireInput(req: JudgmentRequest): unknown {
  requireMedia("OpenAI", req.media, ["image"]);
  if (typeof req.state === "string") return req.state;
  if (!req.media?.length) return [{ role: "user", content: [{ type: "input_json", data: req.state }] }];
  const { context, parts } = splitMedia(req.state, req.media);
  return [{ role: "user", content: [...(context ? [{ type: "input_json", data: context }] : []),
    ...parts.map(part => ({ type: "input_image", image_url: mediaUrl(part) }))] }];
}

const refusalReasons = new Set(["content_filter", "safety", "refusal"]);

function wireAnswer(raw: unknown, q: JudgmentQuestion): unknown {
  const type = get(raw, "type");
  if (raw === undefined || type === "refusal") return raw;
  const expected = q.type === "bool" ? "predicate" : q.type;
  if (type !== expected) return { type: "unexpected" };
  if (q.type === "bool") return { type: "bool", p: get(raw, "probability") };
  const values = get(raw, "probabilities");
  const probabilities: [string, unknown][] = [];
  const seen = new Set<string>();
  if (Array.isArray(values)) for (const item of values) {
    const value = get(item, "value");
    if (!(q.type === "score" ? Number.isInteger(value) : typeof value === "string"))
      return { type, probabilities: null };
    const key = String(value);
    if (seen.has(key) || (q.type === "score" && get(item, "label") !== key)) return { type, probabilities: null };
    seen.add(key);
    probabilities.push([key, get(item, "probability")]);
  }
  return { type, probabilities: Object.fromEntries(probabilities),
    ...(q.type === "choice" ? { label: get(raw, "choice") } : {}) };
}

export function openAIAdapter(options: HostedAdapterOptions): JudgmentAdapter {
  const provider = "openai";
  const defaultModel = options.model ?? DEFAULT_OPENAI_MODEL;
  const url = endpoint(options.baseUrl, "https://api.openai.com/v1/decisions");
  const post = http(options, "OpenAI", bearer(options.apiKey));
  return {
    provider, defaultModel,
    async judge(req) {
      const input = wireInput(req);
      rejectUnsupportedDataCollection(req);
      const model = req.model ?? defaultModel;
      const entries = validateQuestions(req, 400, 10);
      const questions = entries.map(([name, q]) => {
        if (q.type === "bool") return { type: "predicate", name, instructions: q.criteria
          ? `${q.instructions}\nTrue: ${q.criteria.true}\nFalse: ${q.criteria.false}` : q.instructions };
        if (q.type === "choice") return { type: "choice", name, instructions: q.instructions,
          choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description })) };
        return { type: "score", name, instructions: q.instructions,
          levels: q.criteria.map((description, i) => ({ label: String(i), description })) };
      });
      const body = await post(url, { model, input, questions }, req.signal);
      if (body.status !== "completed") {
        const reason = get(get(body, "incomplete_details"), "reason");
        if (typeof reason === "string" && refusalReasons.has(reason.toLowerCase())) throw new AdapterError("refusal");
        if (body.status != null) throw new AdapterError("provider_error");
      }
      const raw = get(body, "answers");
      const answers = Array.isArray(raw) ? raw : [];
      const named = new Map<string, unknown>();
      const duplicates = new Set<string>();
      for (const item of answers) {
        const name = get(item, "name");
        if (typeof name !== "string") continue;
        if (named.has(name)) duplicates.add(name);
        named.set(name, item);
      }
      return {
        ...metadata(body, provider, model, extractUsage(get(body, "usage"), "decisions", findRate(DEFAULT_PRICING, model, "decisions"))),
        answers: Object.fromEntries(entries.map(([name, q], i) => {
          if (duplicates.has(name)) return [name, { failure: "duplicate_answer" }];
          const atIndex = get(answers[i], "name");
          const answer = named.get(name) ?? (atIndex == null ? answers[i] : undefined);
          return [name, normalize(wireAnswer(answer, q), q)];
        })),
      };
    },
  };
}
