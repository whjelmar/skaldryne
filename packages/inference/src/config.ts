/**
 * Inference configuration: named backends, and which backend each stage uses (decision 0008).
 * Swapping a backend is a change here, never in code (INF-01). Keys are never in the configuration;
 * it names the environment variable that holds each one.
 */
import type { Diarizer, Embedder, LanguageModel, Languages, Transcriber } from "./capabilities.ts";
import type { AudioCostConfig, TokenCostConfig } from "./cost.ts";
import { InferenceError } from "./errors.ts";
import { parseBaseUrl, type Endpoint } from "./http.ts";
import { isRecord, type JsonObject, type JsonValue } from "./json.ts";
import {
  OpenAiCompatibleChatModel,
  OpenAiCompatibleEmbedder,
  RESERVED_REQUEST_OPTIONS,
  type StructuredOutputMode,
} from "./openai-compatible.ts";
import { SpeechServerDiarizer, SpeechServerTranscriber } from "./speech-server.ts";
import { capabilityOf, isStage, LANGUAGE_MODEL_STAGES, STAGES, type Capability, type LanguageModelStage, type Stage } from "./stages.ts";

export interface OpenAiCompatibleBackend {
  readonly kind: "openai-compatible";
  readonly baseUrl: string;
  readonly model: string;
  /** The environment variable holding the API key. Omitted for local servers that need none. */
  readonly apiKeyEnv?: string;
  readonly timeoutMs: number;
  readonly languages: Languages;
  readonly cost: TokenCostConfig;
  // Language model settings.
  readonly structuredOutput: StructuredOutputMode;
  readonly contextTokens: number;
  readonly defaultMaxOutputTokens: number;
  readonly requestOptions: JsonObject;
  // Embedding settings.
  readonly batchSize: number;
  readonly dimensions?: number;
}

export interface SpeechServerBackend {
  readonly kind: "speech-server";
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs: number;
  readonly languages: Languages;
  readonly cost: AudioCostConfig;
  readonly vocabularyHints: boolean;
  readonly speakerCountHints: boolean;
  readonly voiceProfiles: boolean;
}

export type BackendConfig = OpenAiCompatibleBackend | SpeechServerBackend;

export interface InferenceConfig {
  readonly backends: Readonly<Record<string, BackendConfig>>;
  /** A backend name per stage; `default` covers any unlisted language model stage. */
  readonly stages: Readonly<Partial<Record<Stage | "default", string>>>;
}

/** The configuration cannot work. The message names where, never a key's value. */
export class InferenceConfigError extends Error {
  override readonly name = "InferenceConfigError";
}

const SUPPORTS: Record<BackendConfig["kind"], readonly Capability[]> = {
  "openai-compatible": ["language_model", "embedder"],
  "speech-server": ["transcriber", "diarizer"],
};

const MINUTE = 60_000;

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

class Reader {
  readonly #value: Record<string, unknown>;
  readonly #path: string;
  readonly #seen = new Set<string>();

  constructor(value: unknown, path: string) {
    if (!isRecord(value)) throw new InferenceConfigError(`${path} must be an object`);
    this.#value = value;
    this.#path = path;
  }

  #get(key: string): unknown {
    this.#seen.add(key);
    return this.#value[key];
  }

  at(key: string): string {
    return `${this.#path}.${key}`;
  }

  has(key: string): boolean {
    return this.#value[key] !== undefined;
  }

  string(key: string, fallback?: string): string {
    const value = this.#get(key) ?? fallback;
    if (typeof value !== "string" || value === "") throw new InferenceConfigError(`${this.at(key)} must be a non-empty string`);
    return value;
  }

  optionalString(key: string): string | undefined {
    return this.has(key) ? this.string(key) : (this.#get(key), undefined);
  }

  number(key: string, fallback: number, check: (n: number) => boolean = (n) => n > 0, rule = "a positive number"): number {
    const value = this.#get(key) ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || !check(value)) {
      throw new InferenceConfigError(`${this.at(key)} must be ${rule}`);
    }
    return value;
  }

  integer(key: string, fallback: number): number {
    return this.number(key, fallback, (n) => Number.isInteger(n) && n > 0, "a positive integer");
  }

  boolean(key: string, fallback: boolean): boolean {
    const value = this.#get(key) ?? fallback;
    if (typeof value !== "boolean") throw new InferenceConfigError(`${this.at(key)} must be true or false`);
    return value;
  }

  oneOf<const T extends string>(key: string, options: readonly T[], fallback: T): T {
    const value = this.#get(key) ?? fallback;
    if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
      throw new InferenceConfigError(`${this.at(key)} must be one of ${options.join(", ")}`);
    }
    return value as T;
  }

  child(key: string): Reader | undefined {
    const value = this.#get(key);
    return value === undefined ? undefined : new Reader(value, this.at(key));
  }

  raw(key: string): unknown {
    return this.#get(key);
  }

  /** Fails on any key that was not read, so a misspelt setting is not silently ignored. */
  done(): void {
    const unknown = Object.keys(this.#value).filter((key) => !this.#seen.has(key));
    if (unknown.length > 0) throw new InferenceConfigError(`${this.#path} has unknown settings: ${unknown.join(", ")}`);
  }
}

function languagesOf(reader: Reader): Languages {
  const value = reader.raw("languages");
  if (value === undefined || value === "any") return "any";
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v !== "")) {
    return value as string[];
  }
  throw new InferenceConfigError(`${reader.at("languages")} must be "any" or a list of language tags`);
}

function tokenCostOf(reader: Reader): TokenCostConfig {
  const cost = reader.child("cost");
  if (cost === undefined) return { unit: "tokens" };
  const unit = cost.oneOf("unit", ["tokens", "usd", "seconds"] as const, "tokens");
  let result: TokenCostConfig;
  if (unit === "usd") {
    const nonNegative = (n: number) => n >= 0;
    result = {
      unit,
      inputPerMillionTokens: cost.number("inputPerMillionTokens", Number.NaN, nonNegative, "a number of at least 0"),
      outputPerMillionTokens: cost.number("outputPerMillionTokens", Number.NaN, nonNegative, "a number of at least 0"),
    };
  } else if (unit === "seconds") {
    result = {
      unit,
      inputTokensPerSecond: cost.number("inputTokensPerSecond", 500),
      outputTokensPerSecond: cost.number("outputTokensPerSecond", 20),
    };
  } else {
    result = { unit };
  }
  cost.done();
  return result;
}

function audioCostOf(reader: Reader): AudioCostConfig {
  const cost = reader.child("cost");
  if (cost === undefined) return { unit: "seconds", realtimeFactor: 0.25 };
  const unit = cost.oneOf("unit", ["usd", "seconds"] as const, "seconds");
  const result: AudioCostConfig =
    unit === "usd"
      ? { unit, perAudioMinute: cost.number("perAudioMinute", Number.NaN, (n) => n >= 0, "a number of at least 0") }
      : { unit, realtimeFactor: cost.number("realtimeFactor", 0.25) };
  cost.done();
  return result;
}

function common(reader: Reader) {
  const baseUrl = reader.string("baseUrl");
  try {
    parseBaseUrl(baseUrl);
  } catch (error) {
    throw new InferenceConfigError(`${reader.at("baseUrl")} ${error instanceof Error ? error.message : "is invalid"}`);
  }
  const apiKeyEnv = reader.optionalString("apiKeyEnv");
  if (apiKeyEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv)) {
    throw new InferenceConfigError(`${reader.at("apiKeyEnv")} must be an environment variable name, not a key`);
  }
  return {
    baseUrl,
    model: reader.string("model"),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    languages: languagesOf(reader),
  };
}

function parseBackend(value: unknown, path: string): BackendConfig {
  const reader = new Reader(value, path);
  const kind = reader.oneOf("kind", ["openai-compatible", "speech-server"] as const, "openai-compatible");
  let backend: BackendConfig;
  if (kind === "openai-compatible") {
    const requestOptions = reader.raw("requestOptions") ?? {};
    if (!isRecord(requestOptions)) throw new InferenceConfigError(`${reader.at("requestOptions")} must be an object`);
    const reserved = Object.keys(requestOptions).filter((key) => RESERVED_REQUEST_OPTIONS.includes(key));
    if (reserved.length > 0) {
      throw new InferenceConfigError(`${reader.at("requestOptions")} may not set ${reserved.join(", ")}; the adapter controls them`);
    }
    const dimensions = reader.has("dimensions") ? reader.integer("dimensions", 0) : (reader.raw("dimensions"), undefined);
    backend = {
      kind,
      ...common(reader),
      timeoutMs: reader.integer("timeoutMs", 10 * MINUTE),
      cost: tokenCostOf(reader),
      structuredOutput: reader.oneOf("structuredOutput", ["json_schema", "json_object", "none"] as const, "json_schema"),
      contextTokens: reader.integer("contextTokens", 8192),
      defaultMaxOutputTokens: reader.integer("defaultMaxOutputTokens", 2048),
      requestOptions: requestOptions as Record<string, JsonValue>,
      batchSize: reader.integer("batchSize", 64),
      ...(dimensions === undefined ? {} : { dimensions }),
    };
  } else {
    backend = {
      kind,
      ...common(reader),
      timeoutMs: reader.integer("timeoutMs", 6 * 60 * MINUTE),
      cost: audioCostOf(reader),
      vocabularyHints: reader.boolean("vocabularyHints", true),
      speakerCountHints: reader.boolean("speakerCountHints", true),
      voiceProfiles: reader.boolean("voiceProfiles", true),
    };
  }
  reader.done();
  return backend;
}

/** Checks configuration read from a file, filling in defaults. Throws InferenceConfigError. */
export function parseInferenceConfig(value: unknown): InferenceConfig {
  const root = new Reader(value, "inference");
  const backendsReader = root.raw("backends");
  if (!isRecord(backendsReader) || Object.keys(backendsReader).length === 0) {
    throw new InferenceConfigError("inference.backends must name at least one backend");
  }
  const backends: Record<string, BackendConfig> = {};
  for (const [name, entry] of Object.entries(backendsReader)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
      throw new InferenceConfigError(`inference.backends: "${name}" must be lower-case letters, digits, _ or -`);
    }
    backends[name] = parseBackend(entry, `inference.backends.${name}`);
  }
  const stagesReader = root.raw("stages");
  if (!isRecord(stagesReader)) throw new InferenceConfigError("inference.stages must be an object");
  const stages: Partial<Record<Stage | "default", string>> = {};
  for (const [stage, name] of Object.entries(stagesReader)) {
    if (stage !== "default" && !isStage(stage)) {
      throw new InferenceConfigError(`inference.stages.${stage} is not a stage; stages are default, ${STAGES.join(", ")}`);
    }
    if (typeof name !== "string" || backends[name] === undefined) {
      throw new InferenceConfigError(`inference.stages.${stage} must name one of the configured backends`);
    }
    stages[stage] = name;
  }
  root.done();
  const config = { backends, stages };
  for (const stage of STAGES) {
    const explicit = stages[stage];
    const backend = explicit === undefined ? undefined : backends[explicit];
    if (backend !== undefined && !SUPPORTS[backend.kind].includes(capabilityOf(stage))) {
      throw new InferenceConfigError(
        `inference.stages.${stage} names "${explicit}", a ${backend.kind} backend, which cannot serve ${stage}`,
      );
    }
  }
  return config;
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

/** The capability for each stage, as configured. */
export interface Inference {
  /** The backend a stage uses, or undefined when none is configured for it. */
  backendFor(stage: Stage): string | undefined;
  languageModel(stage: LanguageModelStage): LanguageModel;
  embedder(): Embedder;
  transcriber(): Transcriber;
  diarizer(): Diarizer;
}

export interface InferenceEnvironment {
  /** Where API keys are read from, by the variable names in the configuration. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * Resolves the configuration into capabilities. Fails now, not at the first call, when a backend
 * that some stage uses has no key. A backend no stage uses is ignored, so it can stay configured.
 */
export function createInference(config: InferenceConfig, environment: InferenceEnvironment): Inference {
  const backendFor = (stage: Stage): string | undefined => {
    const explicit = config.stages[stage];
    if (explicit !== undefined) return explicit;
    const fallback = config.stages.default;
    const backend = fallback === undefined ? undefined : config.backends[fallback];
    // The default covers language model stages only: embeddings need an embedding model (0013) and
    // speech needs a speech server, so those are always named.
    return backend !== undefined && backend.kind === "openai-compatible" && capabilityOf(stage) === "language_model"
      ? fallback
      : undefined;
  };

  const used = new Set(STAGES.map(backendFor).filter((name) => name !== undefined));
  const endpoints = new Map<string, Endpoint>();
  for (const [name, backend] of Object.entries(config.backends)) {
    if (!used.has(name)) continue;
    let apiKey: string | undefined;
    if (backend.apiKeyEnv !== undefined) {
      apiKey = environment.env[backend.apiKeyEnv];
      if (apiKey === undefined || apiKey === "") {
        throw new InferenceConfigError(`backend "${name}" needs an API key in the environment variable ${backend.apiKeyEnv}, which is not set`);
      }
    }
    endpoints.set(name, {
      baseUrl: parseBaseUrl(backend.baseUrl),
      timeoutMs: backend.timeoutMs,
      ...(apiKey === undefined ? {} : { apiKey }),
    });
  }

  const resolve = <K extends BackendConfig["kind"]>(stage: Stage, kind: K) => {
    const name = backendFor(stage);
    const backend = name === undefined ? undefined : config.backends[name];
    if (name === undefined || backend === undefined || backend.kind !== kind) {
      throw new InferenceError("misconfigured", { backend: name ?? "none", stage }, {
        hint: `Name a backend for the ${stage} stage in the inference configuration.`,
      });
    }
    return { name, backend: backend as Extract<BackendConfig, { kind: K }>, endpoint: endpoints.get(name) as Endpoint };
  };

  const cache = new Map<Stage, unknown>();
  const once = <T>(stage: Stage, make: () => T): T => {
    if (!cache.has(stage)) cache.set(stage, make());
    return cache.get(stage) as T;
  };

  return {
    backendFor,
    languageModel(stage) {
      if (!(LANGUAGE_MODEL_STAGES as readonly string[]).includes(stage)) {
        throw new TypeError(`${stage} is not a language model stage`);
      }
      return once(stage, () => {
        const { name, backend, endpoint } = resolve(stage, "openai-compatible");
        return new OpenAiCompatibleChatModel({
          backend: name,
          stage,
          endpoint,
          model: backend.model,
          structuredOutput: backend.structuredOutput,
          contextTokens: backend.contextTokens,
          languages: backend.languages,
          cost: backend.cost,
          defaultMaxOutputTokens: backend.defaultMaxOutputTokens,
          requestOptions: backend.requestOptions,
        });
      });
    },
    embedder() {
      return once("embeddings", () => {
        const { name, backend, endpoint } = resolve("embeddings", "openai-compatible");
        return new OpenAiCompatibleEmbedder({
          backend: name,
          endpoint,
          model: backend.model,
          languages: backend.languages,
          cost: backend.cost,
          batchSize: backend.batchSize,
          ...(backend.dimensions === undefined ? {} : { dimensions: backend.dimensions }),
        });
      });
    },
    transcriber() {
      return once("transcription", () => {
        const { name, backend, endpoint } = resolve("transcription", "speech-server");
        return new SpeechServerTranscriber({
          backend: name,
          endpoint,
          model: backend.model,
          cost: backend.cost,
          vocabularyHints: backend.vocabularyHints,
          languages: backend.languages,
        });
      });
    },
    diarizer() {
      return once("diarization", () => {
        const { name, backend, endpoint } = resolve("diarization", "speech-server");
        return new SpeechServerDiarizer({
          backend: name,
          endpoint,
          model: backend.model,
          cost: backend.cost,
          speakerCountHints: backend.speakerCountHints,
          voiceProfiles: backend.voiceProfiles,
        });
      });
    },
  };
}
