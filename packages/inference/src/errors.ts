/**
 * Failures of a model call, classified so the pipeline knows whether to retry, and worded so an
 * operator knows what to fix (INF-06). Messages name the stage, the backend and the fix; they never
 * contain keys, prompts, source text or model output (NFR-04, NFR-18).
 */
import type { CallRecord } from "./cost.ts";

export type FailureKind =
  /** The backend is rate-limiting. Retryable, often with a known delay. */
  | "rate_limited"
  /** The call took longer than the configured timeout. Retryable. */
  | "timeout"
  /** The backend could not be reached or reported a temporary fault. Retryable. */
  | "unavailable"
  /** The backend refused the credentials. */
  | "unauthorized"
  /** The backend does not have the configured model, or the endpoint path is wrong. */
  | "model_missing"
  /** The input is larger than the backend accepts. */
  | "input_too_large"
  /** The backend refused the request for another reason. */
  | "rejected"
  /** The response does not follow the protocol the adapter speaks. */
  | "bad_response"
  /** The output did not validate against its schema, even after one corrected retry. */
  | "invalid_output"
  /** The configuration cannot work, found before any call. */
  | "misconfigured";

const RETRYABLE: ReadonlySet<FailureKind> = new Set(["rate_limited", "timeout", "unavailable"]);

const DESCRIPTION: Record<FailureKind, string> = {
  rate_limited: "the backend is rate-limiting requests",
  timeout: "the call timed out",
  unavailable: "the backend is unavailable",
  unauthorized: "the backend refused the credentials",
  model_missing: "the backend does not have the configured model",
  input_too_large: "the input is too large for the backend",
  rejected: "the backend rejected the request",
  bad_response: "the backend's response does not follow the expected protocol",
  invalid_output: "the model's output did not match the required schema",
  misconfigured: "the configuration is invalid",
};

export interface FailureContext {
  readonly backend: string;
  readonly stage: string;
}

export interface FailureDetails {
  /** What the operator should do. Must not contain secrets or content. */
  readonly hint: string;
  /** HTTP status, when the failure came from one. */
  readonly status?: number;
  /** When a rate limit says how long to wait. */
  readonly retryAfterMs?: number;
  /** The error that caused this one; kept for debugging, not shown to operators. */
  readonly cause?: unknown;
}

export class InferenceError extends Error {
  override readonly name: string = "InferenceError";
  readonly kind: FailureKind;
  readonly retryable: boolean;
  readonly backend: string;
  readonly stage: string;
  readonly hint: string;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  #call: CallRecord | undefined;

  constructor(kind: FailureKind, context: FailureContext, details: FailureDetails) {
    super(
      `${context.stage} stage, backend "${context.backend}": ${DESCRIPTION[kind]}. ${details.hint}`,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.kind = kind;
    this.retryable = RETRYABLE.has(kind);
    this.backend = context.backend;
    this.stage = context.stage;
    this.hint = details.hint;
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
  }

  /**
   * What the call had used when it failed: its cost, duration and attempts (INF-05), set when it got
   * far enough to spend something. The record holds the prompt, which is source content, so it is
   * kept in a private field: printing or logging the error never shows it (NFR-04).
   */
  get call(): CallRecord | undefined {
    return this.#call;
  }

  /** Attaches what the failed call used. Returns the error, for `throw error.withCall(...)`. */
  withCall(call: CallRecord): this {
    this.#call = call;
    return this;
  }
}

/**
 * Structured output that still failed validation after the corrected retry (decision 0008). The
 * output is kept for inspection. It is model output derived from source content, and the issues may
 * quote it: both sit in private fields, so they are stored with the failed stage but never printed.
 */
export class InvalidOutputError extends InferenceError {
  override readonly name = "InvalidOutputError";
  readonly #output: string;
  readonly #issues: readonly string[];
  readonly #record: CallRecord;

  constructor(context: FailureContext, output: string, issues: readonly string[], call: CallRecord) {
    super("invalid_output", context, {
      hint: "The output is kept with the failed stage. A model that supports schema-constrained output avoids this.",
    });
    this.#output = output;
    this.#issues = issues;
    this.#record = call;
    this.withCall(call);
  }

  get output(): string {
    return this.#output;
  }

  get issues(): readonly string[] {
    return this.#issues;
  }

  override get call(): CallRecord {
    return this.#record;
  }
}
