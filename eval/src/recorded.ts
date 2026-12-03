/**
 * Recorded model answers (decision 0038). CI replays answers recorded against the default
 * configuration, keyed by the hash of the exact request; a request with no recording fails, naming
 * its stage, and never falls through to a live call. Recording wraps a live model and keeps every
 * answer it validated.
 */
import {
  InferenceError,
  type AnswerStream,
  type BackendInfo,
  type Cost,
  type GenerateRequest,
  type Generated,
  type LanguageModel,
  type LanguageModelStage,
  type PromptInput,
  type TemplateRef,
  type TokenUsage,
} from "#inference";
import { canonicalJson, sha256 } from "#pipeline";
import { readFile, writeFile } from "node:fs/promises";

export interface Recording {
  readonly stage: LanguageModelStage;
  readonly template: TemplateRef;
  /** What produced it: the backend name, and the model as the backend reports it. */
  readonly backend: string;
  readonly model: string;
  /** The model file's quantisation, as the operator gave it when recording (0038). */
  readonly quantisation?: string;
  /** The validated output. */
  readonly value: unknown;
  readonly attempts: number;
  readonly usage?: TokenUsage;
}

export interface RecordingFile {
  readonly format: 1;
  readonly recordings: Readonly<Record<string, Recording>>;
}

export interface Miss {
  readonly stage: LanguageModelStage;
  readonly template: string;
  readonly reason: "not recorded" | "no longer valid";
}

/**
 * The key of a request: everything that decides what the model is asked. Template, instructions,
 * data, output schema and output limit. The model that answered is named in the recording rather
 * than the key: replay has no model to name, and re-recording the same request on another
 * configuration replaces the old answer.
 */
export function requestKey(stage: LanguageModelStage, request: GenerateRequest<unknown>): string {
  return sha256({
    stage,
    template: request.template,
    instructions: request.instructions,
    data: request.data,
    schema: { name: request.schema.name, jsonSchema: request.schema.jsonSchema },
    maxOutputTokens: request.maxOutputTokens ?? null,
  });
}

/** The recordings of one fixture set, and what a run used and missed. */
export class RecordingStore {
  readonly #recordings: Map<string, Recording>;
  readonly #used = new Set<string>();
  readonly misses: Miss[] = [];

  constructor(file: RecordingFile = { format: 1, recordings: {} }) {
    this.#recordings = new Map(Object.entries(file.recordings));
  }

  static async load(path: string): Promise<RecordingStore> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new RecordingStore();
      throw error;
    }
    const file = JSON.parse(raw) as RecordingFile;
    if (file.format !== 1) throw new Error(`${path}: unknown recording format ${String(file.format)}`);
    return new RecordingStore(file);
  }

  get(key: string): Recording | undefined {
    const found = this.#recordings.get(key);
    if (found !== undefined) this.#used.add(key);
    return found;
  }

  put(key: string, recording: Recording): void {
    this.#recordings.set(key, recording);
    this.#used.add(key);
  }

  get size(): number {
    return this.#recordings.size;
  }

  /** Writes only the recordings this run used, sorted, so a re-recording drops stale answers. */
  async save(path: string): Promise<void> {
    const used = [...this.#used].sort().map((k) => [k, this.#recordings.get(k)!] as const);
    const file: RecordingFile = { format: 1, recordings: Object.fromEntries(used) };
    await writeFile(path, `${canonicalJsonPretty(file)}\n`);
  }
}

/** Canonical JSON, indented, so recordings diff readably in review. */
function canonicalJsonPretty(value: unknown): string {
  return JSON.stringify(JSON.parse(canonicalJson(value)), null, 2);
}

const estimate = (input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost => ({
  unit: "tokens",
  amount: Math.ceil((input.instructions.length + input.data.length) / 4) + (input.maxOutputTokens ?? 0),
});

function noAnswers(info: BackendInfo): never {
  throw new InferenceError("rejected", info, { hint: "The evaluation suite records structured output only." });
}

/** Answers from recordings only. */
export class ReplayLanguageModel implements LanguageModel {
  readonly info: BackendInfo;
  readonly capabilities = { schemaConstrained: true, contextTokens: 1_000_000, languages: "any", costUnit: "tokens" } as const;
  readonly #store: RecordingStore;

  constructor(stage: LanguageModelStage, store: RecordingStore) {
    this.info = { backend: "recorded", stage, model: "recorded" };
    this.#store = store;
  }

  estimate(input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost {
    return estimate(input);
  }

  async generate<T>(request: GenerateRequest<T>): Promise<Generated<T>> {
    request.signal?.throwIfAborted();
    const stage = this.info.stage as LanguageModelStage;
    const recording = this.#store.get(requestKey(stage, request as GenerateRequest<unknown>));
    const template = `${request.template.id} v${request.template.version}`;
    if (recording === undefined) {
      this.#store.misses.push({ stage, template, reason: "not recorded" });
      throw new InferenceError("rejected", this.info, { hint: "No recorded answer for this request. Re-record with `node --run eval -- --record`." });
    }
    const checked = request.schema.validate(recording.value);
    if (!checked.ok) {
      this.#store.misses.push({ stage, template, reason: "no longer valid" });
      throw new InferenceError("rejected", this.info, { hint: "The recorded answer no longer fits the output schema. Re-record." });
    }
    const tokens = (recording.usage?.inputTokens ?? 0) + (recording.usage?.outputTokens ?? 0);
    return {
      value: checked.value,
      call: {
        backend: this.info.backend,
        stage,
        model: recording.model,
        estimate: estimate(request),
        cost: { unit: "tokens", amount: tokens },
        durationMs: 0,
        attempts: recording.attempts,
        ...(recording.usage === undefined ? {} : { usage: recording.usage }),
        template: request.template,
        prompt: [
          { role: "system", content: request.instructions },
          { role: "user", content: request.data },
        ],
      },
    };
  }

  answer(): AnswerStream {
    return noAnswers(this.info);
  }
}

/** A live model whose validated answers are kept in the store. */
export class RecordingLanguageModel implements LanguageModel {
  readonly #inner: LanguageModel;
  readonly #store: RecordingStore;
  readonly #stage: LanguageModelStage;
  readonly #quantisation: string | undefined;

  constructor(stage: LanguageModelStage, inner: LanguageModel, store: RecordingStore, quantisation?: string) {
    this.#stage = stage;
    this.#quantisation = quantisation;
    this.#inner = inner;
    this.#store = store;
  }

  get info(): BackendInfo {
    return this.#inner.info;
  }

  get capabilities(): LanguageModel["capabilities"] {
    return this.#inner.capabilities;
  }

  estimate(input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost {
    return this.#inner.estimate(input);
  }

  async generate<T>(request: GenerateRequest<T>): Promise<Generated<T>> {
    const generated = await this.#inner.generate(request);
    this.#store.put(requestKey(this.#stage, request as GenerateRequest<unknown>), {
      stage: this.#stage,
      template: request.template,
      backend: generated.call.backend,
      model: generated.call.model,
      ...(this.#quantisation === undefined ? {} : { quantisation: this.#quantisation }),
      value: generated.value,
      attempts: generated.call.attempts,
      ...(generated.call.usage === undefined ? {} : { usage: generated.call.usage }),
    });
    return generated;
  }

  answer(request: PromptInput): AnswerStream {
    return this.#inner.answer(request);
  }
}
