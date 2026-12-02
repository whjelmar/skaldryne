/**
 * The adapter for the project's own speech server (decision 0014). No shared API exists for speech
 * recognition and speaker separation, so this file is the contract the server implements (0008).
 *
 * Contract, version 1. Paths are relative to the configured base URL, such as `http://speech:8000/v1`.
 * Requests are `multipart/form-data` with an `audio` file part and an `options` part holding JSON.
 * Errors use HTTP status codes as chat-completions servers do (429 rate limit, 413 too large, 5xx
 * temporary), with an optional body `{"error": {"code": "...", "message": "..."}}`. The server keeps
 * nothing between requests, voice profiles included (SAFE-03).
 *
 * `POST transcribe`
 *   options:  { "languages"?: string[], "vocabulary"?: string[] }
 *   response: { "model": string, "languages": string[], "audio_ms": number, "processing_ms"?: number,
 *               "words": [{ "text": string, "start_ms": number, "end_ms": number,
 *                           "confidence": number, "aligned": boolean }] }
 *
 * `POST diarize`
 *   options:  { "min_speakers"?: number, "max_speakers"?: number,
 *               "profiles"?: [{ "id": string, "embedding": number[] }] }
 *   response: { "model": string, "audio_ms": number, "processing_ms"?: number,
 *               "turns": [{ "speaker": string, "start_ms": number, "end_ms": number }],
 *               "speakers": [{ "label": string, "embedding"?: number[], "profile_id"?: string,
 *                              "similarity"?: number }] }
 */
import type {
  AudioInput,
  BackendInfo,
  Diarization,
  DiarizeRequest,
  Diarizer,
  DiarizerCapabilities,
  Languages,
  Speaker,
  SpeakerTurn,
  TimedWord,
  Transcriber,
  TranscriberCapabilities,
  Transcript,
  TranscribeRequest,
} from "./capabilities.ts";
import { audioCost, type AudioCostConfig, type CallRecord, type Cost } from "./cost.ts";
import { InferenceError, type FailureContext } from "./errors.ts";
import { readJson, readShape, send, type Endpoint } from "./http.ts";
import { array, boolean, number, optional, record, string, vector, ShapeError } from "./json.ts";

export interface SpeechServerOptions {
  readonly backend: string;
  readonly endpoint: Endpoint;
  /** The model the server is configured with, until its response names it. */
  readonly model: string;
  readonly cost: AudioCostConfig;
}

export interface SpeechTranscriberOptions extends SpeechServerOptions {
  readonly vocabularyHints: boolean;
  readonly languages: Languages;
}

export interface SpeechDiarizerOptions extends SpeechServerOptions {
  readonly speakerCountHints: boolean;
  readonly voiceProfiles: boolean;
}

interface Processed {
  readonly model: string;
  readonly audioMs: number;
  readonly processingMs: number | undefined;
}

async function post(
  options: SpeechServerOptions,
  context: FailureContext,
  path: "transcribe" | "diarize",
  input: AudioInput,
  requestOptions: Record<string, unknown>,
): Promise<{ body: unknown; durationMs: number }> {
  const started = performance.now();
  const form = new FormData();
  form.set("audio", input.audio, "audio");
  form.set("options", JSON.stringify(requestOptions));
  const response = await send(options.endpoint, path, { method: "POST", body: form, signal: input.signal }, context);
  const body = await readJson(response, context, input.signal);
  return { body, durationMs: performance.now() - started };
}

function readProcessed(root: Record<string, unknown>, fallbackModel: string): Processed {
  return {
    model: optional(root["model"], string, "response.model") ?? fallbackModel,
    audioMs: number(root["audio_ms"], "response.audio_ms"),
    processingMs: optional(root["processing_ms"], number, "response.processing_ms"),
  };
}

function speechCall(
  info: BackendInfo,
  config: AudioCostConfig,
  estimate: Cost,
  processed: Processed,
  durationMs: number,
): CallRecord {
  const cost =
    config.unit === "seconds"
      ? { unit: "seconds" as const, amount: (processed.processingMs ?? durationMs) / 1000 }
      : audioCost(config, processed.audioMs);
  return { backend: info.backend, stage: info.stage, model: processed.model, estimate, cost, durationMs, attempts: 1 };
}

function timeRange(start: number, end: number, path: string): void {
  if (start < 0 || end < start) throw new ShapeError(path, "a time range with 0 <= start_ms <= end_ms");
}

export class SpeechServerTranscriber implements Transcriber {
  readonly info: BackendInfo;
  readonly capabilities: TranscriberCapabilities;
  readonly #options: SpeechTranscriberOptions;
  readonly #context: FailureContext;

  constructor(options: SpeechTranscriberOptions) {
    this.#options = options;
    this.info = { backend: options.backend, stage: "transcription", model: options.model };
    this.capabilities = {
      vocabularyHints: options.vocabularyHints,
      languages: options.languages,
      costUnit: options.cost.unit,
    };
    this.#context = { backend: options.backend, stage: "transcription" };
  }

  estimate(input: { readonly durationMs: number }): Cost {
    return audioCost(this.#options.cost, input.durationMs);
  }

  async transcribe(request: TranscribeRequest): Promise<Transcript> {
    const estimate = this.estimate({ durationMs: request.durationMs });
    const options: Record<string, unknown> = {};
    if (request.languages !== undefined) options["languages"] = request.languages;
    // A server that takes no hints gets none; the pipeline corrects names afterwards (0008).
    if (request.vocabulary !== undefined && this.capabilities.vocabularyHints) options["vocabulary"] = request.vocabulary;
    const { body, durationMs } = await post(this.#options, this.#context, "transcribe", request, options);
    return readShape(this.#context, () => {
      const root = record(body, "response");
      const processed = readProcessed(root, this.#options.model);
      const words: TimedWord[] = array(root["words"], "response.words").map((item, i) => {
        const path = `response.words[${i}]`;
        const word = record(item, path);
        const startMs = number(word["start_ms"], `${path}.start_ms`);
        const endMs = number(word["end_ms"], `${path}.end_ms`);
        timeRange(startMs, endMs, path);
        const confidence = number(word["confidence"], `${path}.confidence`);
        if (confidence < 0 || confidence > 1) throw new ShapeError(`${path}.confidence`, "a number from 0 to 1");
        return {
          text: string(word["text"], `${path}.text`),
          startMs,
          endMs,
          confidence,
          aligned: boolean(word["aligned"], `${path}.aligned`),
        };
      });
      const languages = array(root["languages"], "response.languages").map((l, i) => string(l, `response.languages[${i}]`));
      return { words, languages, call: speechCall(this.info, this.#options.cost, estimate, processed, durationMs) };
    });
  }
}

export class SpeechServerDiarizer implements Diarizer {
  readonly info: BackendInfo;
  readonly capabilities: DiarizerCapabilities;
  readonly #options: SpeechDiarizerOptions;
  readonly #context: FailureContext;

  constructor(options: SpeechDiarizerOptions) {
    this.#options = options;
    this.info = { backend: options.backend, stage: "diarization", model: options.model };
    this.capabilities = {
      speakerCountHints: options.speakerCountHints,
      voiceProfiles: options.voiceProfiles,
      costUnit: options.cost.unit,
    };
    this.#context = { backend: options.backend, stage: "diarization" };
  }

  estimate(input: { readonly durationMs: number }): Cost {
    return audioCost(this.#options.cost, input.durationMs);
  }

  async diarize(request: DiarizeRequest): Promise<Diarization> {
    const estimate = this.estimate({ durationMs: request.durationMs });
    const options: Record<string, unknown> = {};
    if (this.capabilities.speakerCountHints) {
      if (request.speakers?.min !== undefined) options["min_speakers"] = request.speakers.min;
      if (request.speakers?.max !== undefined) options["max_speakers"] = request.speakers.max;
    }
    if (request.profiles !== undefined && request.profiles.length > 0) {
      if (!this.capabilities.voiceProfiles) {
        throw new InferenceError("misconfigured", this.#context, {
          hint: "This backend does not match voice profiles. Configure voiceProfiles only for a server that supports them.",
        });
      }
      options["profiles"] = request.profiles.map((p) => ({ id: p.id, embedding: Array.from(p.embedding) }));
    }
    const { body, durationMs } = await post(this.#options, this.#context, "diarize", request, options);
    const profileIds = new Set(request.profiles?.map((p) => p.id) ?? []);
    return readShape(this.#context, () => {
      const root = record(body, "response");
      const processed = readProcessed(root, this.#options.model);
      const speakers: Speaker[] = array(root["speakers"], "response.speakers").map((item, i) => {
        const path = `response.speakers[${i}]`;
        const entry = record(item, path);
        const embedding = optional(entry["embedding"], vector, `${path}.embedding`);
        const profileId = optional(entry["profile_id"], string, `${path}.profile_id`);
        if (profileId !== undefined && !profileIds.has(profileId)) {
          throw new ShapeError(`${path}.profile_id`, "the id of a profile sent with the request");
        }
        const similarity = optional(entry["similarity"], number, `${path}.similarity`);
        return {
          label: string(entry["label"], `${path}.label`),
          ...(embedding === undefined ? {} : { embedding }),
          ...(profileId === undefined ? {} : { profileId }),
          ...(similarity === undefined ? {} : { similarity }),
        };
      });
      const labels = new Set(speakers.map((s) => s.label));
      const turns: SpeakerTurn[] = array(root["turns"], "response.turns").map((item, i) => {
        const path = `response.turns[${i}]`;
        const turn = record(item, path);
        const speaker = string(turn["speaker"], `${path}.speaker`);
        if (!labels.has(speaker)) throw new ShapeError(`${path}.speaker`, "a label listed in response.speakers");
        const startMs = number(turn["start_ms"], `${path}.start_ms`);
        const endMs = number(turn["end_ms"], `${path}.end_ms`);
        timeRange(startMs, endMs, path);
        return { speaker, startMs, endMs };
      });
      return { turns, speakers, call: speechCall(this.info, this.#options.cost, estimate, processed, durationMs) };
    });
  }
}
