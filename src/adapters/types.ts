import type { MediaRef } from "../media.js";
import type { QuestionObservation } from "../normalize.js";

export type JudgmentQuestion =
  | { type: "bool"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: readonly string[] };

export interface JudgmentRequest {
  nodeId: string;
  model?: string;
  state: Record<string, unknown> | string;
  questions: Record<string, JudgmentQuestion>;
  dataCollection: "deny" | "allow";
  signal?: AbortSignal;
  sessionId?: string;
  /** Media values inside `state`, in projection order. Absent when the state carries no media. */
  media?: MediaRef[];
}

export interface EscalateRequest {
  nodeId: string;
  model?: string;
  instructions: string;
  state: Record<string, unknown>;
  schema: object;
  maxOutputTokens: number;
  dataCollection: "deny" | "allow";
  signal?: AbortSignal;
  /** Media values inside `state`, in projection order. Absent when the state carries no media. */
  media?: MediaRef[];
}

export interface JudgmentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  /** USD. Omitted when unknown. See costEstimated to distinguish estimates from reported cost. */
  cost?: number;
  costEstimated?: boolean;
}

export interface ProviderMetadata {
  provider: string;
  model?: string;
  id?: string;
  usage?: JudgmentUsage;
  /** The unmodified response for direct adapter consumers, never included in flow traces. */
  raw?: unknown;
}

export interface JudgmentResponse extends ProviderMetadata {
  answers: Record<string, QuestionObservation>;
}

export interface EscalationResponse extends ProviderMetadata {
  content: string;
}

export type ProbeErrorCode =
  | "source_error" | "timeout" | "rate_limited" | "network"
  | "bad_json" | "schema_violation" | "unsupported" | "aborted";

export const PROBE_ERROR_CODES: readonly ProbeErrorCode[] = [
  "source_error", "timeout", "rate_limited", "network",
  "bad_json", "schema_violation", "unsupported", "aborted",
];

export interface ProbeRequest {
  nodeId: string;
  source: string;
  params: Record<string, unknown>;
  schema: object;
  dataCollection: "deny" | "allow";
  /** Deterministic per-attempt key: sha256([runId, flowName, nodeId, resumes, params]). */
  idempotencyKey: string;
  signal?: AbortSignal;
}

export type ProbeOutcome =
  | { status: "ok"; value: unknown; receiptId?: string }
  | { status: "error"; code: ProbeErrorCode; message?: string; retryable?: boolean; receiptId?: string };

export interface ProbeResponse extends ProviderMetadata {
  outcome: ProbeOutcome;
}

export interface ProbeAdapter {
  readonly provider?: string;
  probe(request: ProbeRequest): Promise<ProbeResponse>;
}

export interface EscalationAdapter {
  readonly provider?: string;
  readonly defaultModel?: string;
  escalate(request: EscalateRequest): Promise<EscalationResponse>;
}

export interface JudgmentAdapter {
  readonly provider?: string;
  readonly defaultModel?: string;
  judge(request: JudgmentRequest): Promise<JudgmentResponse>;
  /** Optional alongside a judgment adapter. A separate adapter can also be passed to runFlow. */
  escalate?(request: EscalateRequest): Promise<EscalationResponse>;
  readonly defaultEscalationModel?: string;
}

export type HostedAdapterOptions = {
  apiKey: string;
  model?: string;
  /** API prefix (e.g. https://proxy.example/v1) or full endpoint URL. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class AdapterError extends Error {
  constructor(
    readonly code: "http" | "timeout" | "aborted" | "network" | "bad_json" | "provider_error"
      | "invalid_request" | "unsupported" | "unsupported_media" | "refusal",
    message: string = code,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

export const PORTABLE_QUESTION_KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** Fails closed before any request when `state` carries a media kind the provider cannot read. */
export function requireMedia(provider: string, media: readonly MediaRef[] | undefined, supported: readonly string[]): void {
  const unsupported = media?.find(ref => !supported.includes(ref.kind));
  if (unsupported) throw new AdapterError("unsupported_media", `${provider} cannot read ${unsupported.kind} inputs`);
}
