import { finite, get, isRecord } from "../data.js";
import type { PricingRate } from "../pricing.js";
import { normalize, type QuestionObservation } from "../normalize.js";
import { AdapterError, PORTABLE_QUESTION_KEY, type HostedAdapterOptions, type JudgmentRequest, type JudgmentUsage, type ProviderMetadata } from "./types.js";

export function endpoint(baseUrl: string | undefined, fallback: string): string {
  if (!baseUrl) return fallback;
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path ? (!path.endsWith("/decisions") && /\/(v\d+(?:beta\d*)?|alpha|api)$/.test(path)
    ? path + "/decisions" : path) : new URL(fallback).pathname;
  return url.toString();
}

export function http(options: HostedAdapterOptions, provider: string, headers: HeadersInit) {
  const request = options.fetch ?? globalThis.fetch;
  return async function post(url: string, body: object, signal?: AbortSignal,
    onHttpError?: (status: number, body: unknown) => AdapterError | undefined): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new AdapterError("aborted");
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const abortError = () => new AdapterError(timeout.aborted && combined.reason === timeout.reason ? "timeout" : "aborted");
    let onAbort: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortError());
      combined.addEventListener("abort", onAbort, { once: true });
    });
    async function send() {
      let response: Response;
      try {
        response = await request(url, {
          method: "POST", headers, body: JSON.stringify(body), signal: combined, redirect: "error",
        });
      } catch {
        throw combined.aborted ? abortError() : new AdapterError("network");
      }
      if (!response.ok) {
        if (onHttpError) {
          const decoded: unknown = await response.json().catch(() => undefined);
          const error = onHttpError(response.status, decoded);
          if (error) throw error;
        }
        throw new AdapterError("http", `${provider} HTTP ${response.status}`, response.status);
      }
      let decoded: unknown;
      try { decoded = await response.json(); }
      catch { throw new AdapterError("bad_json"); }
      if (!isRecord(decoded)) throw new AdapterError("bad_json");
      if (get(decoded, "error")) throw new AdapterError("provider_error", `${provider} returned an error`, response.status);
      return decoded;
    }
    try { return await Promise.race([aborted, send()]); }
    finally { combined.removeEventListener("abort", onAbort!); }
  };
}

export function bearer(apiKey: string) {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

export function rejectUnsupportedDataCollection(req: JudgmentRequest) {
  if (req.dataCollection === "deny") throw new AdapterError("invalid_request",
    "Provider adapter does not enforce per-request data_collection: deny; use OpenRouter or configure zero-retention at the account level.");
}

export function validateQuestions(req: JudgmentRequest, max: number, maxLevels?: number) {
  const questions = Object.entries(req.questions);
  if (questions.length < 1 || questions.length > max)
    throw new AdapterError("invalid_request", `Expected 1–${max} judgment questions`);
  for (const [name, q] of questions) {
    if (!PORTABLE_QUESTION_KEY.test(name))
      throw new AdapterError("invalid_request", "Question names must match [A-Za-z0-9_-]{1,64}");
    if (q.type === "score" && (q.criteria.length < 2 || (maxLevels !== undefined && q.criteria.length > maxLevels)))
      throw new AdapterError("invalid_request", `Score "${name}" requires ${maxLevels === undefined ? "at least 2" : `2–${maxLevels}`} levels`);
  }
  return questions;
}

export function mapObservations(req: JudgmentRequest, raw: unknown, clampBool = false): Record<string, QuestionObservation> {
  return Object.fromEntries(Object.entries(req.questions).map(([name, question]) => {
    const item = get(raw, name);
    const p = get(item, "noul");
    const answer = get(item, "type") === "noul"
      ? { type: "bool", p: clampBool && finite(p) && p >= 0 && p <= 1 ? Math.max(0.01, Math.min(0.99, p)) : p }
      : get(item, "type") === "bool" ? { type: "unexpected" }
      : get(item, "type") === "choice" ? { type: "choice", label: get(item, "choice"), probabilities: get(item, "probabilities") }
      : item;
    return [name, normalize(answer, question)];
  }));
}

function nonnegative(value: unknown): number | undefined {
  return finite(value) && value >= 0 ? value : undefined;
}

export function extractUsage(raw: unknown, type: "decisions" | "chat", rate?: PricingRate): JudgmentUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = nonnegative(get(raw, type === "chat" ? "prompt_tokens" : "input_tokens"))
    ?? nonnegative(get(raw, "total_input_tokens"));
  const outputTokens = nonnegative(get(raw, type === "chat" ? "completion_tokens" : "output_tokens"))
    ?? nonnegative(get(raw, "total_output_tokens"));
  const cached = nonnegative(get(get(raw, "input_tokens_details"), "cached_tokens"));
  const cachedInputTokens = cached !== undefined && inputTokens !== undefined && cached <= inputTokens ? cached : undefined;
  let cost = nonnegative(get(raw, "cost"));
  let costEstimated: boolean | undefined;
  if (get(raw, "is_byok") === true) {
    const upstream = nonnegative(get(get(raw, "cost_details"), "upstream_inference_cost"));
    cost = cost === undefined || upstream === undefined ? undefined : nonnegative(cost + upstream);
  } else if (cost === undefined && rate && rate.kind !== "probe" && inputTokens !== undefined && (rate.outputPerM === 0 || outputTokens !== undefined)) {
    const uncached = inputTokens - (cachedInputTokens ?? 0);
    cost = nonnegative((uncached * rate.inputPerM + (cachedInputTokens ?? 0) * (rate.cachedInputPerM ?? rate.inputPerM)
      + (outputTokens ?? 0) * rate.outputPerM) / 1e6);
    costEstimated = cost === undefined ? undefined : true;
  }
  return { inputTokens, cachedInputTokens, outputTokens, cost, costEstimated };
}

export function metadata(raw: unknown, provider: string, fallbackModel?: string, usage?: JudgmentUsage): ProviderMetadata {
  const reportedProvider = get(raw, "provider");
  const model = get(raw, "model");
  const id = get(raw, "id");
  return { raw, provider: typeof reportedProvider === "string" ? reportedProvider : provider,
    model: typeof model === "string" ? model : fallbackModel,
    id: typeof id === "string" ? id : undefined, usage };
}
