/**
 * The one way adapters reach a backend. Requests go only to the configured endpoint (NFR-15):
 * redirects are refused, and paths cannot climb out of the base URL. HTTP failures are classified
 * for INF-06 without copying response bodies, which may echo source content, into messages.
 */
import { InferenceError, type FailureContext, type FailureKind } from "./errors.ts";
import { ShapeError } from "./json.ts";

export interface Endpoint {
  /** The backend's base URL, such as `http://llm:8080/v1`. */
  readonly baseUrl: URL;
  /** Sent as a bearer token. Never logged and never part of an error. */
  readonly apiKey?: string;
  readonly timeoutMs: number;
}

/** Checks a configured base URL, so a bad one fails at startup rather than at the first call. */
export function parseBaseUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("must be an http or https URL");
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("must not contain credentials; configure the API key separately");
  }
  if (url.search !== "" || url.hash !== "") throw new TypeError("must not have a query or fragment");
  if (url.pathname.includes("//")) throw new TypeError("must not contain an empty path segment (//)");
  return url;
}

/**
 * Resolves `path` under the base URL's path. `path` is a fixed adapter route, never user input.
 * The result always has the base URL's origin: the key is never sent anywhere else (NFR-15).
 */
export function endpointUrl(endpoint: Endpoint, path: string): URL {
  if (!/^[a-z][a-z0-9_/-]*$/.test(path) || path.includes("//")) throw new TypeError(`invalid endpoint path: ${path}`);
  const url = new URL(endpoint.baseUrl.href);
  const base = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  url.pathname = base + path;
  if (url.origin !== endpoint.baseUrl.origin) throw new TypeError("endpoint path left the configured origin");
  return url;
}

/**
 * A timeout that can be pushed back. A plain call has one deadline for the whole exchange; a stream
 * resets it on every chunk, so a long answer is not cut off while text is still arriving.
 */
export class Deadline {
  readonly #controller = new AbortController();
  readonly #ms: number;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(ms: number) {
    this.#ms = ms;
    this.reset();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  reset(): void {
    this.clear();
    this.#timer = setTimeout(() => this.#controller.abort(new DOMException("The call timed out", "TimeoutError")), this.#ms);
    this.#timer.unref?.();
  }

  clear(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

/** Deadlines that send created for a call, cleared once the call's body has been read. */
const ownedDeadlines = new WeakMap<Response, Deadline>();

export interface SendInit {
  readonly method: "GET" | "POST";
  readonly body?: FormData;
  readonly json?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** Supplied by streaming callers, who reset it per chunk; otherwise one covers the call. */
  readonly deadline?: Deadline;
}

/** Sends one request, and throws a classified InferenceError for anything but a 2xx response. */
export async function send(endpoint: Endpoint, path: string, init: SendInit, context: FailureContext): Promise<Response> {
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  if (endpoint.apiKey !== undefined) headers.set("authorization", `Bearer ${endpoint.apiKey}`);
  let body: FormData | string | undefined = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const owned = init.deadline === undefined;
  const deadline = init.deadline ?? new Deadline(endpoint.timeoutMs);
  const signal = init.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, init.signal]);
  const url = endpointUrl(endpoint, path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers,
      ...(body === undefined ? {} : { body }),
      // Manual, so a redirect is reported as such instead of as a connection failure.
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (owned) deadline.clear();
    throw transportError(error, endpoint, context, init.signal);
  }
  if (response.status >= 300 && response.status < 400) {
    if (owned) deadline.clear();
    await response.body?.cancel().catch(() => {});
    throw new InferenceError("misconfigured", context, {
      status: response.status,
      hint: "The server redirected the request, which is never followed. Set the base URL to the server's final address.",
    });
  }
  if (!response.ok) {
    try {
      throw await httpError(response, context, init.signal);
    } finally {
      if (owned) deadline.clear();
    }
  }
  // The deadline still covers reading the body; readJson clears it once the body is in.
  if (owned) ownedDeadlines.set(response, deadline);
  return response;
}

/**
 * Reads a JSON body, turning a malformed one into a classified failure. The parser's own error is
 * not kept: its message quotes the body, which may hold source content (NFR-18).
 */
export async function readJson(response: Response, context: FailureContext, signal?: AbortSignal): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    ownedDeadlines.get(response)?.clear();
    if (signal?.aborted === true) throw signal.reason;
    if (isTimeout(error)) throw new InferenceError("timeout", context, timeoutDetails(error));
    throw new InferenceError("unavailable", context, { hint: "The connection failed while the response was being read." });
  }
  ownedDeadlines.get(response)?.clear();
  try {
    return JSON.parse(text);
  } catch {
    throw new InferenceError("bad_response", context, {
      hint: "The response is not valid JSON. Check that the base URL points at a supported server.",
    });
  }
}

/** Runs a response reader, turning a ShapeError into a classified failure. */
export function readShape<T>(context: FailureContext, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ShapeError) {
      throw new InferenceError("bad_response", context, {
        hint: `The response has an unexpected shape (${error.message}). Check that the base URL points at a supported server.`,
        cause: error,
      });
    }
    throw error;
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function timeoutDetails(cause: unknown) {
  return { hint: "Raise the backend's timeout, or check that it is not overloaded.", cause };
}

export function transportError(
  error: unknown,
  endpoint: Endpoint,
  context: FailureContext,
  callerSignal: AbortSignal | undefined,
): unknown {
  // A cancellation by the caller is not a backend failure; let it through unchanged.
  if (callerSignal?.aborted === true) return callerSignal.reason;
  if (isTimeout(error)) return new InferenceError("timeout", context, timeoutDetails(error));
  if (error instanceof InferenceError) return error;
  return new InferenceError("unavailable", context, {
    hint: `Could not connect to ${endpoint.baseUrl.origin}. Check that the server is running and the base URL is right.`,
    cause: error,
  });
}

const CONTEXT_EXCEEDED = /context[_ ]length|exceed[s_ ].*context|context[_ ]size|too many tokens|maximum context|n_ctx/i;

async function httpError(response: Response, context: FailureContext, signal: AbortSignal | undefined): Promise<InferenceError> {
  const status = response.status;
  const detail = await errorCode(response);
  // A caller who cancelled while the error body was read gets the cancellation, not the failure.
  if (signal?.aborted === true) throw signal.reason;
  const kind = classify(status, detail);
  const base = { status };
  switch (kind) {
    case "rate_limited": {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      return new InferenceError(kind, context, {
        ...base,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        hint:
          retryAfterMs === undefined
            ? "Processing waits and retries. Check the provider's limits for your plan."
            : `Processing waits and retries in ${Math.ceil(retryAfterMs / 1000)} s.`,
      });
    }
    case "unauthorized":
      return new InferenceError(kind, context, {
        ...base,
        hint: "Check the API key configured for this backend and that it may use the configured model.",
      });
    case "model_missing":
      return new InferenceError(kind, context, {
        ...base,
        hint: "Check the model name, that the server has it loaded, and that the base URL includes the API path (such as /v1).",
      });
    case "input_too_large":
      return new InferenceError(kind, context, {
        ...base,
        hint: "Use a model with a larger context, raise the server's context size, or lower the stage's window size.",
      });
    case "timeout":
    case "unavailable":
      return new InferenceError(kind, context, {
        ...base,
        hint: "Processing retries. If it keeps failing, check the server's logs.",
      });
    default:
      return new InferenceError("rejected", context, {
        ...base,
        hint: `The server answered HTTP ${status}${detail.code === "" ? "" : ` (${detail.code})`}. Check the server's logs.`,
      });
  }
}

function classify(status: number, detail: ErrorDetail): FailureKind {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "model_missing";
  if (status === 413 || CONTEXT_EXCEEDED.test(detail.code) || CONTEXT_EXCEEDED.test(detail.text)) {
    return "input_too_large";
  }
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "unavailable";
  return "rejected";
}

interface ErrorDetail {
  /** A provider error code or type, safe to show: a short identifier. */
  readonly code: string;
  /** The provider's message, used only for classification, never shown or logged. */
  readonly text: string;
}

const MAX_ERROR_BODY = 8192;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/** Reads at most MAX_ERROR_BODY bytes of an error body, then drops the rest. */
async function cappedText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < MAX_ERROR_BODY) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text.slice(0, MAX_ERROR_BODY);
}

async function errorCode(response: Response): Promise<ErrorDetail> {
  let text: string;
  try {
    text = await cappedText(response);
  } catch {
    return { code: "", text: "" };
  }
  try {
    return errorDetail(JSON.parse(text));
  } catch {
    return { code: "", text };
  }
}

function errorDetail(parsed: unknown): ErrorDetail {
  const error = typeof parsed === "object" && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const candidate = [fields["code"], fields["type"]].find((v) => typeof v === "string" && SAFE_CODE.test(v));
  const message = typeof error === "string" ? error : typeof fields["message"] === "string" ? fields["message"] : "";
  return { code: typeof candidate === "string" ? candidate : "", text: message };
}

/**
 * Classifies an error event sent part-way through a stream: an oversized input is permanent;
 * anything else is treated as a temporary server fault.
 */
export function streamError(event: unknown, context: FailureContext): InferenceError {
  const detail = errorDetail(event);
  if (CONTEXT_EXCEEDED.test(detail.code) || CONTEXT_EXCEEDED.test(detail.text)) {
    return new InferenceError("input_too_large", context, {
      hint: "Use a model with a larger context, raise the server's context size, or shorten the question.",
    });
  }
  return new InferenceError("unavailable", context, {
    hint: `The server reported an error part-way through the answer${detail.code === "" ? "" : ` (${detail.code})`}. Check the server's logs.`,
  });
}

/** Retry-After as delay seconds or an HTTP date (RFC 9110). */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}
