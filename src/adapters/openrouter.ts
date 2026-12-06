import { get } from "../data.js";
import { DEFAULT_OPENROUTER_MODEL, DEFAULT_PRICING, findRate } from "../pricing.js";
import { openRouterEscalationAdapter } from "./escalation.js";
import { bearer, endpoint, extractUsage, http, mapObservations, metadata, validateQuestions } from "./http.js";
import type { HostedAdapterOptions, JudgmentAdapter } from "./types.js";

export interface OpenRouterOptions extends HostedAdapterOptions {
  referer?: string;
  title?: string;
  decisionsUrl?: string;
  chatUrl?: string;
  decisionTimeoutMs?: number;
  escalateTimeoutMs?: number;
}

function escalationBase(baseUrl: string): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "") || "/api";
  url.pathname = path.replace(/\/(?:alpha|v\d+(?:beta\d*)?)(?:\/decisions)?$|\/decisions$/, "") + "/v1";
  return url.toString();
}

export function openRouterAdapter(options: OpenRouterOptions): JudgmentAdapter {
  const provider = "openrouter";
  const defaultModel = options.model ?? DEFAULT_OPENROUTER_MODEL;
  const url = options.decisionsUrl ?? endpoint(options.baseUrl, "https://openrouter.ai/api/alpha/decisions");
  const headers = { ...bearer(options.apiKey),
    ...(options.referer ? { "HTTP-Referer": options.referer } : {}),
    ...(options.title ? { "X-Title": options.title } : {}) };
  const post = http({ ...options, timeoutMs: options.decisionTimeoutMs ?? options.timeoutMs }, "OpenRouter", headers);
  const chatBase = options.chatUrl === undefined && options.baseUrl !== undefined ? escalationBase(options.baseUrl) : undefined;
  const chat = openRouterEscalationAdapter({ ...options, model: undefined, baseUrl: chatBase, timeoutMs: options.escalateTimeoutMs });
  return {
    provider, defaultModel, defaultEscalationModel: chat.defaultModel,
    escalate: chat.escalate,
    async judge(req) {
      const model = req.model ?? defaultModel;
      const questions = Object.fromEntries(validateQuestions(req, Number.MAX_SAFE_INTEGER).map(([key, q]) =>
        [key, q.type === "bool" ? { ...q, type: "noul" } : q]));
      const body = await post(url, {
        model, state: req.state, questions, provider: { data_collection: req.dataCollection },
        ...(req.sessionId === undefined ? {} : { session_id: req.sessionId }),
      }, req.signal);
      return { ...metadata(body, provider, model, extractUsage(get(body, "usage"), "decisions",
        findRate(DEFAULT_PRICING, model, "decisions"))), answers: mapObservations(req, get(body, "answers")) };
    },
  };
}
