import { get } from "../data.js";
import { DEFAULT_GEMINI_MODEL, DEFAULT_PRICING, findRate } from "../pricing.js";
import { endpoint, extractUsage, http, mapObservations, metadata, rejectUnsupportedDataCollection, validateQuestions } from "./http.js";
import { splitMedia, type MediaPart } from "../media.js";
import { AdapterError, type HostedAdapterOptions, type JudgmentAdapter, type JudgmentRequest } from "./types.js";

function mediaContent(part: MediaPart): object {
  const type = part.kind === "pdf" ? "document" : part.kind;
  const mime = part.kind === "pdf" ? "application/pdf" : part.mimeType;
  return { type, ...(part.data === undefined ? { uri: part.url } : { data: part.data }), ...(mime === undefined ? {} : { mime_type: mime }) };
}

/** Gemini reads all four media kinds as typed Interactions content parts after the JSON context. */
function wireInput(req: JudgmentRequest): unknown {
  // In REST, typed content parts sit in an array. Plain strings can be sent directly.
  if (typeof req.state === "string") return req.state;
  if (!req.media?.length) return [{ type: "text", text: JSON.stringify(req.state) }];
  const { context, parts } = splitMedia(req.state, req.media);
  return [...(context ? [{ type: "text", text: JSON.stringify(context) }] : []), ...parts.map(mediaContent)];
}

const safetyCodes = new Set(["safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"]);
const isSafetyCode = (code: unknown) => typeof code === "string" && safetyCodes.has(code.toLowerCase());

function isSafetyError(raw: unknown): boolean {
  const error = get(raw, "error");
  const details = get(error, "details");
  return isSafetyCode(get(error, "code")) || isSafetyCode(get(error, "status"))
    || (Array.isArray(details) && details.some(detail => isSafetyCode(get(detail, "reason"))));
}

export function geminiAdapter(options: HostedAdapterOptions): JudgmentAdapter {
  const provider = "gemini";
  const defaultModel = options.model ?? DEFAULT_GEMINI_MODEL;
  const url = endpoint(options.baseUrl, "https://generativelanguage.googleapis.com/v1beta/decisions");
  const post = http(options, "Gemini", { "x-goog-api-key": options.apiKey, "Content-Type": "application/json" });
  return {
    provider, defaultModel,
    async judge(req) {
      rejectUnsupportedDataCollection(req);
      const model = req.model ?? defaultModel;
      const questions = Object.fromEntries(validateQuestions(req, 1000, 255).map(([name, q]) => [name, q.type === "bool"
        ? { type: "noul", instructions: q.instructions, ...(q.criteria ? { criteria: {
          true_description: q.criteria.true, false_description: q.criteria.false,
        } } : {}) }
        : q]));
      const input = wireInput(req);
      const body = await post(url, { model, input, questions }, req.signal, (status, raw) =>
        status === 400 && isSafetyError(raw)
          ? new AdapterError("refusal", "Gemini blocked the request", status) : undefined);
      return { ...metadata(body, provider, model, extractUsage(get(body, "usage"), "decisions",
        findRate(DEFAULT_PRICING, model, "decisions"))), answers: mapObservations(req, get(body, "answers"), true) };
    },
  };
}
