import { get } from "../data.js";
import { DEFAULT_OPENROUTER_MODEL, DEFAULT_PRICING, findRate } from "../pricing.js";
import { openRouterEscalationAdapter } from "./escalation.js";
import { bearer, endpoint, extractUsage, http, mapObservations, metadata, validateQuestions } from "./http.js";
import { mediaUrl, splitMedia, type MediaPart } from "../media.js";
import { mimeEssence } from "../types.js";
import { AdapterError, requireMedia, type HostedAdapterOptions, type JudgmentAdapter, type JudgmentRequest } from "./types.js";

const JEV_IMAGE = new Set(["image/png", "image/jpeg", "image/jpg"]);
const isJev = (model: string) => /^~?typesafe\/jev/i.test(model);

/** Jev reads inline PNG and JPEG images only; other models routed through Decisions read any image. */
function imagePart(model: string, part: MediaPart): object {
  if (isJev(model)) {
    if (part.data === undefined) throw new AdapterError("unsupported_media", `${model} reads inline PNG or JPEG images, not image URLs`);
    const mime = mimeEssence(part.mimeType);
    if (mime === undefined || !JEV_IMAGE.has(mime))
      throw new AdapterError("unsupported_media", `${model} reads PNG or JPEG images, not ${mime ?? part.mimeType}`);
    const canonical = mime === "image/jpg" ? "image/jpeg" : mime;
    return { type: "image_url", image_url: { url: `data:${canonical};base64,${part.data}` } };
  }
  return { type: "image_url", image_url: { url: mediaUrl(part) } };
}

/** Decisions state: the JSON context as a plain string, then one `image_url` part per image. */
function wireState(req: JudgmentRequest, model: string): unknown {
  requireMedia("OpenRouter", req.media, ["image"]);
  if (!req.media?.length || typeof req.state === "string") return req.state;
  const { context, parts } = splitMedia(req.state, req.media);
  const images = parts.map(part => imagePart(model, part));
  return [...(context ? [JSON.stringify(context)] : []), ...images];
}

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
      const state = wireState(req, model);
      const questions = Object.fromEntries(validateQuestions(req, Number.MAX_SAFE_INTEGER).map(([key, q]) =>
        [key, q.type === "bool" ? { ...q, type: "noul" } : q]));
      const body = await post(url, {
        model, state, questions, provider: { data_collection: req.dataCollection },
        ...(req.sessionId === undefined ? {} : { session_id: req.sessionId }),
      }, req.signal);
      return { ...metadata(body, provider, model, extractUsage(get(body, "usage"), "decisions",
        findRate(DEFAULT_PRICING, model, "decisions"))), answers: mapObservations(req, get(body, "answers")) };
    },
  };
}
