/**
 * Scripted capabilities for tests: they answer from a script instead of a model, record what they
 * were asked, and behave like real adapters in everything else (validation and its retry, failure
 * classes, call records), so pipeline tests exercise the same paths production does.
 */
import type {
  AnswerStream,
  BackendInfo,
  Diarization,
  DiarizeRequest,
  Diarizer,
  Embedder,
  Embeddings,
  GenerateRequest,
  Generated,
  LanguageModel,
  PromptInput,
  Transcriber,
  Transcript,
  TranscribeRequest,
} from "./capabilities.ts";
import { estimateTokens, type CallRecord, type Cost, type SentMessage } from "./cost.ts";
import { InferenceError, InvalidOutputError } from "./errors.ts";
import type { LanguageModelStage } from "./stages.ts";
import { answerStream } from "./stream.ts";
import { generateValidated } from "./validated.ts";

/** One scripted reply: model text, a value sent as JSON, a failure to throw, or a function of the request. */
export type ScriptedReply =
  | { readonly text: string }
  | { readonly json: unknown }
  | { readonly fail: InferenceError }
  | ((messages: readonly SentMessage[]) => string);

function tokens(amount: number): Cost {
  return { unit: "tokens", amount };
}

function call(info: BackendInfo, input: number, output: number, attempts: number, extra: Partial<CallRecord> = {}): CallRecord {
  return {
    backend: info.backend,
    stage: info.stage,
    model: info.model,
    estimate: tokens(input + output),
    cost: tokens(input + output),
    durationMs: 0,
    attempts,
    usage: { inputTokens: input, outputTokens: output },
    ...extra,
  };
}

function exhausted(info: BackendInfo): InferenceError {
  return new InferenceError("rejected", info, { hint: "The scripted backend has no replies left." });
}

export class ScriptedLanguageModel implements LanguageModel {
  readonly info: BackendInfo;
  readonly capabilities = { schemaConstrained: false, contextTokens: 1_000_000, languages: "any", costUnit: "tokens" } as const;
  /** Every request in order, exactly as a real adapter would send it. */
  readonly requests: (readonly SentMessage[])[] = [];
  readonly #replies: ScriptedReply[];
  readonly #answers: (readonly string[] | InferenceError)[];

  constructor(options: {
    readonly stage?: LanguageModelStage;
    readonly backend?: string;
    /** Replies for `generate`, used in order; a retry uses the next one. */
    readonly replies?: readonly ScriptedReply[];
    /** Text chunks for each `answer` call, or a failure. */
    readonly answers?: readonly (readonly string[] | InferenceError)[];
  }) {
    this.info = { backend: options.backend ?? "scripted", stage: options.stage ?? "extraction", model: "scripted" };
    this.#replies = [...(options.replies ?? [])];
    this.#answers = [...(options.answers ?? [])];
  }

  estimate(input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost {
    return tokens(estimateTokens(input.instructions) + estimateTokens(input.data) + (input.maxOutputTokens ?? 0));
  }

  async generate<T>(request: GenerateRequest<T>): Promise<Generated<T>> {
    let input = 0;
    let output = 0;
    const initial: SentMessage[] = [
      { role: "system", content: request.instructions },
      { role: "user", content: request.data },
    ];
    const outcome = await generateValidated(request.schema, initial, async (messages) => {
      request.signal?.throwIfAborted();
      this.requests.push(messages);
      const reply = this.#replies.shift();
      if (reply === undefined) throw exhausted(this.info);
      let text: string;
      if (typeof reply === "function") text = reply(messages);
      else if ("fail" in reply) throw reply.fail;
      else if ("json" in reply) text = JSON.stringify(reply.json);
      else text = reply.text;
      input += messages.reduce((n, m) => n + estimateTokens(m.content), 0);
      output += estimateTokens(text);
      return { text };
    });
    const record = call(this.info, input, output, outcome.attempts, { template: request.template, prompt: outcome.messages });
    if (!outcome.ok) throw new InvalidOutputError(this.info, outcome.output, outcome.issues, record);
    return { value: outcome.value, call: record };
  }

  answer(request: PromptInput): AnswerStream {
    const info = this.info;
    const answers = this.#answers;
    const requests = this.requests;
    return answerStream(async function* () {
      const messages: SentMessage[] = [
        { role: "system", content: request.instructions },
        { role: "user", content: request.data },
      ];
      request.signal?.throwIfAborted();
      requests.push(messages);
      const script = answers.shift();
      if (script === undefined) throw exhausted(info);
      if (script instanceof InferenceError) throw script;
      let text = "";
      for (const chunk of script) {
        request.signal?.throwIfAborted();
        text += chunk;
        yield chunk;
      }
      const input = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
      return { text, truncated: false, call: call(info, input, estimateTokens(text), 1, { template: request.template, prompt: messages }) };
    });
  }
}

/**
 * Deterministic embeddings: the same text always gets the same unit vector, and different texts
 * almost always differ. Similarity means nothing; use it for plumbing, not for search quality.
 */
export class ScriptedEmbedder implements Embedder {
  readonly info: BackendInfo;
  readonly capabilities = { languages: "any", costUnit: "tokens" } as const;
  readonly dimensions: number;

  constructor(options: { readonly dimensions?: number; readonly backend?: string; readonly model?: string } = {}) {
    this.dimensions = options.dimensions ?? 8;
    this.info = { backend: options.backend ?? "scripted", stage: "embeddings", model: options.model ?? "scripted" };
  }

  estimate(texts: readonly string[]): Cost {
    return tokens(texts.reduce((n, t) => n + estimateTokens(t), 0));
  }

  async embed(texts: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<Embeddings> {
    options?.signal?.throwIfAborted();
    const vectors = texts.map((text) => hashVector(text, this.dimensions));
    const input = texts.reduce((n, t) => n + estimateTokens(t), 0);
    return { vectors, model: this.info.model, dimensions: this.dimensions, call: call(this.info, input, 0, 1) };
  }
}

function hashVector(text: string, dimensions: number): Float32Array {
  const out = new Float32Array(dimensions);
  let state = 2166136261;
  for (let i = 0; i < text.length; i += 1) state = Math.imul(state ^ text.charCodeAt(i), 16777619);
  for (let d = 0; d < dimensions; d += 1) {
    state = Math.imul(state ^ (d + 1), 16777619);
    out[d] = ((state >>> 0) / 0xffffffff) * 2 - 1;
  }
  const norm = Math.hypot(...out) || 1;
  return out.map((v) => v / norm);
}

type Scripted<R> = R | InferenceError | ((request: never) => R);

function next<R, Q>(queue: Scripted<Omit<R, "call">>[], info: BackendInfo, request: Q): Omit<R, "call"> {
  const item = queue.shift();
  if (item === undefined) throw exhausted(info);
  if (item instanceof InferenceError) throw item;
  return typeof item === "function" ? (item as (request: Q) => Omit<R, "call">)(request) : item;
}

function audioCall(info: BackendInfo, durationMs: number): CallRecord {
  const seconds: Cost = { unit: "seconds", amount: durationMs / 1000 };
  return { backend: info.backend, stage: info.stage, model: info.model, estimate: seconds, cost: seconds, durationMs: 0, attempts: 1 };
}

export class ScriptedTranscriber implements Transcriber {
  readonly info: BackendInfo;
  readonly capabilities = { vocabularyHints: true, languages: "any", costUnit: "seconds" } as const;
  readonly requests: TranscribeRequest[] = [];
  readonly #script: Scripted<Omit<Transcript, "call">>[];

  constructor(script: readonly Scripted<Omit<Transcript, "call">>[], options: { readonly backend?: string } = {}) {
    this.info = { backend: options.backend ?? "scripted", stage: "transcription", model: "scripted" };
    this.#script = [...script];
  }

  estimate(input: { readonly durationMs: number }): Cost {
    return { unit: "seconds", amount: input.durationMs / 1000 };
  }

  async transcribe(request: TranscribeRequest): Promise<Transcript> {
    request.signal?.throwIfAborted();
    this.requests.push(request);
    return { ...next<Transcript, TranscribeRequest>(this.#script, this.info, request), call: audioCall(this.info, request.durationMs) };
  }
}

export class ScriptedDiarizer implements Diarizer {
  readonly info: BackendInfo;
  readonly capabilities = { speakerCountHints: true, voiceProfiles: true, costUnit: "seconds" } as const;
  readonly requests: DiarizeRequest[] = [];
  readonly #script: Scripted<Omit<Diarization, "call">>[];

  constructor(script: readonly Scripted<Omit<Diarization, "call">>[], options: { readonly backend?: string } = {}) {
    this.info = { backend: options.backend ?? "scripted", stage: "diarization", model: "scripted" };
    this.#script = [...script];
  }

  estimate(input: { readonly durationMs: number }): Cost {
    return { unit: "seconds", amount: input.durationMs / 1000 };
  }

  async diarize(request: DiarizeRequest): Promise<Diarization> {
    request.signal?.throwIfAborted();
    this.requests.push(request);
    return { ...next<Diarization, DiarizeRequest>(this.#script, this.info, request), call: audioCall(this.info, request.durationMs) };
  }
}
