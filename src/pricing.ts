import { deepFreeze, own } from "./data.js";

export type PricingRate =
  | {
      kind: "decisions" | "chat";
      inputPerM: number;
      cachedInputPerM?: number;
      outputPerM: number;
      /** Reference latency for static estimates, not a runtime bound. */
      p95Ms: number;
    }
  | {
      kind: "probe";
      perCallUsd: number;
      /** Reference latency for static estimates, not a runtime bound. */
      p95Ms?: number;
    };
export type PricingTable = Record<string, PricingRate>;

export const DEFAULT_OPENROUTER_MODEL = "typesafe/jev-1.14";
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
export const DEFAULT_GEMINI_MODEL = "gemini-decision-1";
export const DEFAULT_CHAT_MODEL = "openai/gpt-6-luna";

const luna: PricingRate = { kind: "decisions", inputPerM: 0.10, cachedInputPerM: 0.01, outputPerM: 0, p95Ms: 300 };
const gemini: PricingRate = { kind: "decisions", inputPerM: 0.10, outputPerM: 0, p95Ms: 250 };

export const DEFAULT_PRICING: PricingTable = deepFreeze({
  [DEFAULT_OPENROUTER_MODEL]: { kind: "decisions", inputPerM: 0.042, outputPerM: 0, p95Ms: 272 },
  "openai/gpt-6-luna-decisions": { ...luna, cachedInputPerM: undefined },
  "google/gemini-decision-1": gemini,
  [DEFAULT_OPENAI_MODEL]: luna,
  [DEFAULT_GEMINI_MODEL]: gemini,
  [DEFAULT_CHAT_MODEL]: { kind: "chat", inputPerM: 0.10, outputPerM: 0.50, p95Ms: 3000 },
});

export function findRate(pricing: PricingTable, model: string, kind: "decisions" | "chat"): Extract<PricingRate, { kind: "decisions" | "chat" }> | undefined;
export function findRate(pricing: PricingTable, model: string, kind: "probe"): Extract<PricingRate, { kind: "probe" }> | undefined;
export function findRate(pricing: PricingTable, model: string, kind: PricingRate["kind"]): PricingRate | undefined;
export function findRate(pricing: PricingTable, model: string, kind: PricingRate["kind"]): PricingRate | undefined {
  if (kind === "probe") {
    const rate = own(pricing, model) ? pricing[model] : undefined;
    return rate?.kind === "probe" && Number.isFinite(rate.perCallUsd) && rate.perCallUsd >= 0
      && (rate.p95Ms === undefined || (Number.isFinite(rate.p95Ms) && rate.p95Ms >= 0)) ? rate : undefined;
  }
  const key = model.replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  const rate = own(pricing, model) ? pricing[model] : own(pricing, key) ? pricing[key] : undefined;
  return rate?.kind === kind && [rate.inputPerM, rate.outputPerM, rate.p95Ms,
    rate.cachedInputPerM ?? 0].every(n => Number.isFinite(n) && n >= 0) ? rate : undefined;
}
