/**
 * The generic adapter for language models and embeddings (decision 0008): the chat-completions and
 * embeddings HTTP protocol spoken by llama.cpp's server (0013), Ollama, vLLM and many hosted
 * providers. It uses only the features they share.
 */
import type {
  Answer,
  AnswerStream,
  BackendInfo,
  Embedder,
  EmbedderCapabilities,
  Embeddings,
  GenerateRequest,
  Generated,
  LanguageModel,
  LanguageModelCapabilities,
  Languages,
  PromptInput,
} from "./capabilities.ts";
import { estimateTokens, tokenCost, type CallRecord, type Cost, type SentMessage, type TokenCostConfig, type TokenUsage } from "./cost.ts";
import { InferenceError, InvalidOutputError, type FailureContext } from "./errors.ts";
import { Deadline, readJson, readShape, send, streamError, transportError, type Endpoint } from "./http.ts";
import { array, isRecord, number, optional, record, string, vector, type JsonObject } from "./json.ts";
import type { LanguageModelStage } from "./stages.ts";
import { answerStream, sseData } from "./stream.ts";
import { generateValidated } from "./validated.ts";

/**
 * How the backend is asked for structured output:
 * - `json_schema`: the schema is sent and enforced during generation (llama.cpp, vLLM, most hosted);
 * - `json_object`: the backend guarantees JSON but not the schema, which goes in the instructions;
 * - `none`: the schema goes in the instructions only.
 * The application validates the output in every case.
 */
export type StructuredOutputMode = "json_schema" | "json_object" | "none";

/**
 * Request fields configuration may not set: the adapter's own, and those that would change the
 * output's shape, its count or its cost behind the estimate's back.
 */
export const RESERVED_REQUEST_OPTIONS: readonly string[] = [
  "model",
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "n_predict",
  "stop",
  "n",
  "response_format",
  "json_schema",
  "grammar",
  "tools",
  "tool_choice",
  "functions",
  "function_call",
  "input",
  "encoding_format",
];

export interface ChatModelOptions {
  readonly backend: string;
  readonly stage: LanguageModelStage;
  readonly endpoint: Endpoint;
  readonly model: string;
  readonly structuredOutput: StructuredOutputMode;
  readonly contextTokens: number;
  readonly languages: Languages;
  readonly cost: TokenCostConfig;
  /** Used for estimates when a request sets no limit. */
  readonly defaultMaxOutputTokens: number;
  /**
   * Extra request fields for this server, such as turning off a model's thinking mode for
   * extraction (0013). Fields the adapter sets or that change output, cost or the schema are
   * refused when the configuration is read (RESERVED_REQUEST_OPTIONS).
   */
  readonly requestOptions: JsonObject;
}

interface Completion {
  readonly text: string;
  readonly truncated: boolean;
  readonly usage: TokenUsage | undefined;
}

export class OpenAiCompatibleChatModel implements LanguageModel {
  readonly info: BackendInfo;
  readonly capabilities: LanguageModelCapabilities;
  readonly #options: ChatModelOptions;
  readonly #context: FailureContext;

  constructor(options: ChatModelOptions) {
    this.#options = options;
    this.info = { backend: options.backend, stage: options.stage, model: options.model };
    this.capabilities = {
      schemaConstrained: options.structuredOutput === "json_schema",
      contextTokens: options.contextTokens,
      languages: options.languages,
      costUnit: options.cost.unit,
    };
    this.#context = { backend: options.backend, stage: options.stage };
  }

  estimate(input: Pick<PromptInput, "instructions" | "data" | "maxOutputTokens">): Cost {
    return tokenCost(this.#options.cost, {
      inputTokens: estimateTokens(input.instructions) + estimateTokens(input.data),
      outputTokens: input.maxOutputTokens ?? this.#options.defaultMaxOutputTokens,
    });
  }

  async generate<T>(request: GenerateRequest<T>): Promise<Generated<T>> {
    const started = performance.now();
    const estimate = this.estimate(request);
    const schema = request.schema;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(schema.name)) {
      throw new TypeError(`schema name "${schema.name}" must be 1-64 letters, digits, _ or -`);
    }
    const instructions =
      this.#options.structuredOutput === "json_schema"
        ? request.instructions
        : `${request.instructions}\n\nRespond only with JSON that matches this JSON Schema:\n${JSON.stringify(schema.jsonSchema)}`;
    const initial: SentMessage[] = [
      { role: "system", content: instructions },
      { role: "user", content: request.data },
    ];
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let reported = true;
    const responseFormat =
      this.#options.structuredOutput === "json_schema"
        ? { type: "json_schema", json_schema: { name: schema.name, schema: schema.jsonSchema, strict: true } }
        : this.#options.structuredOutput === "json_object"
          ? { type: "json_object" }
          : undefined;

    let attempts = 0;
    let sent: readonly SentMessage[] = initial;
    let outcome;
    try {
      outcome = await generateValidated(schema, initial, async (messages) => {
        attempts += 1;
        sent = messages;
        const completion = await this.#complete(messages, request, responseFormat);
        if (completion.usage === undefined) reported = false;
        const used = completion.usage ?? {
          inputTokens: messages.reduce((n, m) => n + estimateTokens(m.content), 0),
          outputTokens: estimateTokens(completion.text),
        };
        usage = { inputTokens: usage.inputTokens + used.inputTokens, outputTokens: usage.outputTokens + used.outputTokens };
        return completion.truncated
          ? { text: completion.text, note: "the output stopped at the output token limit; raise maxOutputTokens" }
          : { text: completion.text };
      });
    } catch (error) {
      // A call that fails part-way still spent something; keep what it used (INF-05).
      if (error instanceof InferenceError) error.withCall(this.#record(estimate, usage, reported, started, attempts, request, sent));
      throw error;
    }

    const call = this.#record(estimate, usage, reported, started, outcome.attempts, request, outcome.messages);
    if (!outcome.ok) throw new InvalidOutputError(this.#context, outcome.output, outcome.issues, call);
    return { value: outcome.value, call };
  }

  answer(request: PromptInput): AnswerStream {
    return answerStream(() => this.#streamAnswer(request));
  }

  async *#streamAnswer(request: PromptInput): AsyncGenerator<string, Answer> {
    const started = performance.now();
    const estimate = this.estimate(request);
    const messages: SentMessage[] = [
      { role: "system", content: request.instructions },
      { role: "user", content: request.data },
    ];
    const deadline = new Deadline(this.#options.endpoint.timeoutMs);
    let text = "";
    let usage: TokenUsage | undefined;
    const record = () => {
      const used = usage ?? {
        inputTokens: messages.reduce((n, m) => n + estimateTokens(m.content), 0),
        outputTokens: estimateTokens(text),
      };
      return this.#record(estimate, used, usage !== undefined, started, 1, request, messages);
    };
    let finish: string | undefined;
    let ended = false;
    try {
      const response = await send(
        this.#options.endpoint,
        "chat/completions",
        { method: "POST", json: this.#body(messages, request.maxOutputTokens, undefined, true), signal: request.signal, deadline },
        this.#context,
      );
      if (response.body === null) {
        throw new InferenceError("bad_response", this.#context, { hint: "The server sent an empty stream." });
      }
      try {
        for await (const data of sseData(response.body)) {
          deadline.reset();
          if (data.trim() === "[DONE]") {
            ended = true;
            break;
          }
          const chunk = this.#parseChunk(data);
          if (chunk.usage !== undefined) usage = chunk.usage;
          if (chunk.finish !== undefined) finish = chunk.finish;
          if (chunk.text !== "") {
            text += chunk.text;
            yield chunk.text;
          }
        }
      } catch (error) {
        if (error instanceof InferenceError) throw error;
        // The model already said it was finished; a connection lost before [DONE] loses nothing.
        if (finish !== undefined && request.signal?.aborted !== true) {
          ended = true;
        } else {
          throw transportError(error, this.#options.endpoint, this.#context, request.signal);
        }
      }
      if (!ended && finish === undefined) {
        throw new InferenceError("unavailable", this.#context, {
          hint: "The stream ended before the answer was finished. Check the server's logs.",
        });
      }
    } catch (error) {
      if (error instanceof InferenceError) error.withCall(record());
      throw error;
    } finally {
      deadline.clear();
    }
    return { text, truncated: finish === "length", call: record() };
  }

  #parseChunk(data: string): { text: string; finish: string | undefined; usage: TokenUsage | undefined } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // The parser's message would quote the event, which is model output; it is not kept.
      throw new InferenceError("bad_response", this.#context, { hint: "The stream sent an event that is not JSON." });
    }
    if (isRecord(parsed) && parsed["error"] !== undefined) throw streamError(parsed, this.#context);
    return readShape(this.#context, () => {
      const event = record(parsed, "event");
      const choices = optional(event["choices"], array, "event.choices") ?? [];
      let text = "";
      let finish: string | undefined;
      const first = choices[0];
      if (first !== undefined) {
        const choice = record(first, "event.choices[0]");
        const delta = optional(choice["delta"], record, "event.choices[0].delta");
        text = optional(delta?.["content"], string, "event.choices[0].delta.content") ?? "";
        finish = optional(choice["finish_reason"], string, "event.choices[0].finish_reason");
      }
      return { text, finish, usage: readUsage(event["usage"], "event.usage") };
    });
  }

  async #complete(
    messages: readonly SentMessage[],
    request: PromptInput,
    responseFormat: JsonObject | undefined,
  ): Promise<Completion> {
    const response = await send(
      this.#options.endpoint,
      "chat/completions",
      { method: "POST", json: this.#body(messages, request.maxOutputTokens, responseFormat, false), signal: request.signal },
      this.#context,
    );
    const body = await readJson(response, this.#context, request.signal);
    return readShape(this.#context, () => {
      const root = record(body, "response");
      const choice = record(array(root["choices"], "response.choices")[0], "response.choices[0]");
      const message = record(choice["message"], "response.choices[0].message");
      const text = optional(message["content"], string, "response.choices[0].message.content") ?? "";
      const finish = optional(choice["finish_reason"], string, "response.choices[0].finish_reason");
      return { text, truncated: finish === "length", usage: readUsage(root["usage"], "response.usage") };
    });
  }

  #body(
    messages: readonly SentMessage[],
    maxOutputTokens: number | undefined,
    responseFormat: JsonObject | undefined,
    stream: boolean,
  ): JsonObject {
    return {
      ...this.#options.requestOptions,
      model: this.#options.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }),
      ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
    };
  }

  #record(
    estimate: Cost,
    usage: TokenUsage,
    reported: boolean,
    started: number,
    attempts: number,
    request: PromptInput,
    prompt: readonly SentMessage[],
  ): CallRecord {
    const durationMs = performance.now() - started;
    const cost =
      this.#options.cost.unit === "seconds"
        ? { unit: "seconds" as const, amount: durationMs / 1000 }
        : tokenCost(this.#options.cost, usage);
    return {
      backend: this.info.backend,
      stage: this.info.stage,
      model: this.info.model,
      estimate,
      cost,
      durationMs,
      attempts,
      ...(reported ? { usage } : {}),
      template: request.template,
      prompt,
    };
  }
}

function readUsage(value: unknown, path: string): TokenUsage | undefined {
  const usage = optional(value, record, path);
  if (usage === undefined) return undefined;
  const input = optional(usage["prompt_tokens"], number, `${path}.prompt_tokens`);
  const output = optional(usage["completion_tokens"], number, `${path}.completion_tokens`) ?? 0;
  return input === undefined ? undefined : { inputTokens: input, outputTokens: output };
}

export interface EmbeddingModelOptions {
  readonly backend: string;
  readonly endpoint: Endpoint;
  readonly model: string;
  readonly languages: Languages;
  readonly cost: TokenCostConfig;
  /** Texts per request. */
  readonly batchSize: number;
  /** When set, a response with other dimensions fails, so a swapped model cannot mix into the index. */
  readonly dimensions?: number;
}

export class OpenAiCompatibleEmbedder implements Embedder {
  readonly info: BackendInfo;
  readonly capabilities: EmbedderCapabilities;
  readonly #options: EmbeddingModelOptions;
  readonly #context: FailureContext;

  constructor(options: EmbeddingModelOptions) {
    this.#options = options;
    this.info = { backend: options.backend, stage: "embeddings", model: options.model };
    this.capabilities = { languages: options.languages, costUnit: options.cost.unit };
    this.#context = { backend: options.backend, stage: "embeddings" };
  }

  estimate(texts: readonly string[]): Cost {
    return tokenCost(this.#options.cost, {
      inputTokens: texts.reduce((n, t) => n + estimateTokens(t), 0),
      outputTokens: 0,
    });
  }

  async embed(texts: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<Embeddings> {
    const started = performance.now();
    const estimate = this.estimate(texts);
    const vectors: Float32Array[] = [];
    let model = this.#options.model;
    let reportedModel: string | undefined;
    let inputTokens = 0;
    let reported = true;
    let attempts = 0;
    for (let offset = 0; offset < texts.length; offset += this.#options.batchSize) {
      const batch = texts.slice(offset, offset + this.#options.batchSize);
      attempts += 1;
      const response = await send(
        this.#options.endpoint,
        "embeddings",
        { method: "POST", json: { model: this.#options.model, input: batch, encoding_format: "float" }, signal: options?.signal },
        this.#context,
      );
      const body = await readJson(response, this.#context, options?.signal);
      const result = readShape(this.#context, () => {
        const root = record(body, "response");
        const data = array(root["data"], "response.data");
        if (data.length !== batch.length) {
          throw new InferenceError("bad_response", this.#context, {
            hint: `The server returned ${data.length} vectors for ${batch.length} texts.`,
          });
        }
        const ordered = new Array<Float32Array>(batch.length);
        data.forEach((item, i) => {
          const entry = record(item, `response.data[${i}]`);
          const index = optional(entry["index"], number, `response.data[${i}].index`) ?? i;
          if (!Number.isInteger(index) || index < 0 || index >= batch.length || ordered[index] !== undefined) {
            throw new InferenceError("bad_response", this.#context, { hint: "The server returned vectors with invalid indexes." });
          }
          ordered[index] = vector(entry["embedding"], `response.data[${i}].embedding`);
        });
        return {
          vectors: ordered,
          model: optional(root["model"], string, "response.model"),
          usage: readUsage(root["usage"], "response.usage"),
        };
      });
      vectors.push(...result.vectors);
      if (result.model !== undefined && result.model !== "") {
        if (reportedModel !== undefined && reportedModel !== result.model) {
          throw new InferenceError("bad_response", this.#context, {
            hint: "The server answered one request with two different models. Vectors from different models are never mixed.",
          });
        }
        reportedModel = result.model;
        model = result.model;
      }
      if (result.usage === undefined) {
        reported = false;
        inputTokens += batch.reduce((n, t) => n + estimateTokens(t), 0);
      } else {
        inputTokens += result.usage.inputTokens;
      }
    }

    const dimensions = vectors[0]?.length ?? this.#options.dimensions ?? 0;
    if (vectors.some((v) => v.length !== dimensions) || (this.#options.dimensions !== undefined && dimensions !== this.#options.dimensions)) {
      throw new InferenceError("bad_response", this.#context, {
        hint: `The server returned vectors of ${dimensions} dimensions; the configuration expects ${this.#options.dimensions ?? "one size for all"}. Check the embedding model.`,
      });
    }
    const durationMs = performance.now() - started;
    const usage = { inputTokens, outputTokens: 0 };
    const call: CallRecord = {
      backend: this.info.backend,
      stage: "embeddings",
      model,
      estimate,
      cost: this.#options.cost.unit === "seconds" ? { unit: "seconds", amount: durationMs / 1000 } : tokenCost(this.#options.cost, usage),
      durationMs,
      attempts,
      ...(reported ? { usage } : {}),
    };
    return { vectors, model, dimensions, call };
  }
}
