/**
 * One interface per model capability (decision 0008). The pipeline depends only on these; adapters
 * implement them for specific backends, and configuration chooses the adapter per stage.
 */
import type { CallRecord, Cost, CostUnit, TemplateRef } from "./cost.ts";
import type { JsonObject } from "./json.ts";
import type { Stage } from "./stages.ts";

/** Which backend and model a capability instance calls, and for which stage. */
export interface BackendInfo {
  readonly backend: string;
  readonly stage: Stage;
  readonly model: string;
}

/** Languages as BCP 47 tags, or any language the model was trained on. */
export type Languages = readonly string[] | "any";

// ---------------------------------------------------------------------------------------------
// Language model
// ---------------------------------------------------------------------------------------------

export interface LanguageModelCapabilities {
  /** The backend constrains generation to the output schema, so shape errors are rare. */
  readonly schemaConstrained: boolean;
  readonly contextTokens: number;
  readonly languages: Languages;
  readonly costUnit: CostUnit;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * The shape structured output must have: a JSON Schema the backend can enforce, and a validator the
 * application always runs, because constrained generation guarantees shape, not content (0013).
 */
export interface OutputSchema<T> {
  /** Letters, digits, `_` and `-`, at most 64 characters, as chat-completions APIs require. */
  readonly name: string;
  readonly jsonSchema: JsonObject;
  validate(value: unknown): ValidationResult<T>;
}

/**
 * Instructions and data are separate arguments, never one string, so source text cannot be
 * concatenated into the instructions by accident (PIPE-13).
 */
export interface PromptInput {
  /** The template the instructions came from, recorded with the call (INF-04, TPL-04). */
  readonly template: TemplateRef;
  readonly instructions: string;
  /** Source content. Sent as its own message, after the instructions. */
  readonly data: string;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
}

export interface GenerateRequest<T> extends PromptInput {
  readonly schema: OutputSchema<T>;
}

export interface Generated<T> {
  readonly value: T;
  readonly call: CallRecord;
}

export interface Answer {
  readonly text: string;
  /** The answer stopped at the output token limit, so it may be cut off mid-sentence. */
  readonly truncated: boolean;
  readonly call: CallRecord;
}

/**
 * A streamed answer for a person to read (decision 0008). Iterate it to receive text as it is
 * generated; `done` settles once iteration ends. Nothing is requested until iteration starts. The
 * text is unverified until the caller has checked its citations.
 */
export interface AnswerStream extends AsyncIterable<string> {
  readonly done: Promise<Answer>;
}

export interface LanguageModel {
  readonly info: BackendInfo;
  readonly capabilities: LanguageModelCapabilities;
  /** The cost of a call before it runs, in the backend's unit. */
  estimate(input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost;
  /**
   * Output validated against the schema. Output that fails is retried once with the validation
   * errors attached; if it fails again, the call throws InvalidOutputError with the output kept.
   * Anything that changes the record uses this mode, never `answer`.
   */
  generate<T>(request: GenerateRequest<T>): Promise<Generated<T>>;
  answer(request: PromptInput): AnswerStream;
}

// ---------------------------------------------------------------------------------------------
// Embedder
// ---------------------------------------------------------------------------------------------

export interface EmbedderCapabilities {
  readonly languages: Languages;
  readonly costUnit: CostUnit;
}

export interface Embeddings {
  readonly vectors: readonly Float32Array[];
  /** The model that made the vectors. Vectors from different models are never compared. */
  readonly model: string;
  readonly dimensions: number;
  readonly call: CallRecord;
}

export interface Embedder {
  readonly info: BackendInfo;
  readonly capabilities: EmbedderCapabilities;
  estimate(texts: readonly string[]): Cost;
  embed(texts: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<Embeddings>;
}

// ---------------------------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------------------------

export interface AudioInput {
  /** The recording, with its media type. Use `fs.openAsBlob` for files, so they are not read into memory. */
  readonly audio: Blob;
  /** Length of the recording, probed at upload. Required so every call has a real estimate (INF-08). */
  readonly durationMs: number;
  readonly signal?: AbortSignal;
}

export interface TranscriberCapabilities {
  /** Takes vocabulary hints (CAP-28). Without them the pipeline corrects names after transcription. */
  readonly vocabularyHints: boolean;
  readonly languages: Languages;
  readonly costUnit: CostUnit;
}

export interface TranscribeRequest extends AudioInput {
  readonly languages?: readonly string[];
  /** Campaign glossary terms: names of people, places and things. */
  readonly vocabulary?: readonly string[];
}

export interface TimedWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  /** 0 to 1. */
  readonly confidence: number;
  /** False when no alignment model exists for the language and the timing is approximate (0014). */
  readonly aligned: boolean;
}

export interface Transcript {
  readonly words: readonly TimedWord[];
  readonly languages: readonly string[];
  readonly call: CallRecord;
}

export interface Transcriber {
  readonly info: BackendInfo;
  readonly capabilities: TranscriberCapabilities;
  estimate(input: { readonly durationMs: number }): Cost;
  transcribe(request: TranscribeRequest): Promise<Transcript>;
}

export interface DiarizerCapabilities {
  readonly speakerCountHints: boolean;
  /** Matches speakers to enrolled voice profiles (CAP-05). */
  readonly voiceProfiles: boolean;
  readonly costUnit: CostUnit;
}

/** An enrolled voice. Biometric data of the participant (SAFE-03): the backend keeps nothing. */
export interface VoiceProfile {
  readonly id: string;
  readonly embedding: Float32Array;
}

export interface DiarizeRequest extends AudioInput {
  readonly speakers?: { readonly min?: number; readonly max?: number };
  readonly profiles?: readonly VoiceProfile[];
}

export interface SpeakerTurn {
  readonly speaker: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface Speaker {
  readonly label: string;
  readonly embedding?: Float32Array;
  /** Set only when the speaker matched an enrolled profile above the backend's threshold. */
  readonly profileId?: string;
  readonly similarity?: number;
}

export interface Diarization {
  readonly turns: readonly SpeakerTurn[];
  readonly speakers: readonly Speaker[];
  readonly call: CallRecord;
}

export interface Diarizer {
  readonly info: BackendInfo;
  readonly capabilities: DiarizerCapabilities;
  estimate(input: { readonly durationMs: number }): Cost;
  diarize(request: DiarizeRequest): Promise<Diarization>;
}
