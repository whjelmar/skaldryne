/**
 * Cost in each backend's own unit (INF-05), estimated before a call so a run can be checked against a
 * budget (INF-08), and recorded after it so estimates can be corrected over time (decision 0008).
 */
import type { Stage } from "./stages.ts";

/** Hosted providers bill in money or tokens; local backends cost time. */
export type CostUnit = "usd" | "tokens" | "seconds";

export interface Cost {
  readonly unit: CostUnit;
  readonly amount: number;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface TemplateRef {
  readonly id: string;
  readonly version: string;
}

/** One message exactly as it was sent to a language model (TPL-04). */
export interface SentMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

/**
 * What one capability call did. Store it with the stage output it produced. The prompt and output
 * fields carry source content: they belong in the record, never in logs (NFR-04).
 */
export interface CallRecord {
  readonly backend: string;
  readonly stage: Stage;
  readonly model: string;
  readonly estimate: Cost;
  readonly cost: Cost;
  readonly durationMs: number;
  /**
   * Requests sent for this call: 2 when structured output was retried after failing validation,
   * or one per batch for embeddings.
   */
  readonly attempts: number;
  readonly usage?: TokenUsage;
  readonly template?: TemplateRef;
  readonly prompt?: readonly SentMessage[];
}

/** Prices for a token-billed backend. Omitted: costs are recorded in tokens. */
export type TokenCostConfig =
  | { readonly unit: "tokens" }
  | { readonly unit: "usd"; readonly inputPerMillionTokens: number; readonly outputPerMillionTokens: number }
  /** A local backend: time, from its measured throughput. */
  | { readonly unit: "seconds"; readonly inputTokensPerSecond: number; readonly outputTokensPerSecond: number };

/** Prices for a speech backend. */
export type AudioCostConfig =
  | { readonly unit: "usd"; readonly perAudioMinute: number }
  /** A local backend: processing seconds per second of audio. */
  | { readonly unit: "seconds"; readonly realtimeFactor: number };

/** A rough token count for estimates; recorded usage replaces it after the call. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function tokenCost(config: TokenCostConfig, usage: TokenUsage): Cost {
  switch (config.unit) {
    case "tokens":
      return { unit: "tokens", amount: usage.inputTokens + usage.outputTokens };
    case "usd":
      return {
        unit: "usd",
        amount:
          (usage.inputTokens * config.inputPerMillionTokens + usage.outputTokens * config.outputPerMillionTokens) /
          1_000_000,
      };
    case "seconds":
      return {
        unit: "seconds",
        amount: usage.inputTokens / config.inputTokensPerSecond + usage.outputTokens / config.outputTokensPerSecond,
      };
  }
}

export function audioCost(config: AudioCostConfig, audioMs: number): Cost {
  switch (config.unit) {
    case "usd":
      return { unit: "usd", amount: (audioMs / 60_000) * config.perAudioMinute };
    case "seconds":
      return { unit: "seconds", amount: (audioMs / 1000) * config.realtimeFactor };
  }
}
