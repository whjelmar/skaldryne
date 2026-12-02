import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutputSchema } from "./capabilities.ts";
import { InferenceError, InvalidOutputError } from "./errors.ts";
import { parseBaseUrl } from "./http.ts";
import { OpenAiCompatibleChatModel, OpenAiCompatibleEmbedder, type ChatModelOptions } from "./openai-compatible.ts";
import { chatReply, json, sse, startFakeServer, type FakeServer } from "./test-support/fake-server.ts";

interface Npc {
  name: string;
  hp: number;
}

const npcSchema: OutputSchema<Npc> = {
  name: "npc",
  jsonSchema: {
    type: "object",
    required: ["name", "hp"],
    additionalProperties: false,
    properties: { name: { type: "string" }, hp: { type: "integer" } },
  },
  validate(value) {
    const v = value as Partial<Npc> | null;
    const issues: string[] = [];
    if (typeof v?.name !== "string") issues.push("name must be a string");
    if (!Number.isInteger(v?.hp)) issues.push("hp must be an integer");
    return issues.length === 0 ? { ok: true, value: v as Npc } : { ok: false, issues };
  },
};

const SECRET = "sk-test-0123456789";
const SOURCE = "SOURCE-TEXT: Brannoc whispers the vault password";
const template = { id: "test/npc", version: "3" };

let server: FakeServer;
beforeEach(async () => {
  server = await startFakeServer();
});
afterEach(async () => {
  await server.close();
});

function model(overrides: Partial<ChatModelOptions> = {}): OpenAiCompatibleChatModel {
  return new OpenAiCompatibleChatModel({
    backend: "local-llm",
    stage: "extraction",
    endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), apiKey: SECRET, timeoutMs: 5_000 },
    model: "test-model",
    structuredOutput: "json_schema",
    contextTokens: 8192,
    languages: "any",
    cost: { unit: "usd", inputPerMillionTokens: 1, outputPerMillionTokens: 2 },
    defaultMaxOutputTokens: 100,
    requestOptions: {},
    ...overrides,
  });
}

async function failure(promise: Promise<unknown>): Promise<InferenceError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(InferenceError);
  return error as InferenceError;
}

describe("structured output", () => {
  it("sends instructions and data as separate messages with the schema enforced", async () => {
    server.route("POST /v1/chat/completions", chatReply(JSON.stringify({ name: "Brannoc", hp: 12 })));
    const result = await model().generate({ template, instructions: "Extract the NPC.", data: SOURCE, schema: npcSchema });

    expect(result.value).toEqual({ name: "Brannoc", hp: 12 });
    const [request] = server.requests;
    expect(request?.headers.authorization).toBe(`Bearer ${SECRET}`);
    const body = request?.json() as Record<string, unknown>;
    expect(body["model"]).toBe("test-model");
    expect(body["messages"]).toEqual([
      { role: "system", content: "Extract the NPC." },
      { role: "user", content: SOURCE },
    ]);
    expect(body["response_format"]).toEqual({
      type: "json_schema",
      json_schema: { name: "npc", schema: npcSchema.jsonSchema, strict: true },
    });
    expect(result.call).toMatchObject({
      backend: "local-llm",
      stage: "extraction",
      model: "test-model",
      attempts: 1,
      usage: { inputTokens: 10, outputTokens: 5 },
      template,
      cost: { unit: "usd", amount: (10 * 1 + 5 * 2) / 1_000_000 },
    });
    expect(result.call.prompt).toEqual(body["messages"]);
    expect(result.call.estimate.unit).toBe("usd");
  });

  it("retries once with the validation errors attached", async () => {
    server.route(
      "POST /v1/chat/completions",
      chatReply(JSON.stringify({ name: "Brannoc", hp: "lots" })),
      chatReply("```json\n" + JSON.stringify({ name: "Brannoc", hp: 12 }) + "\n```"),
    );
    const result = await model().generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema });

    expect(result.value.hp).toBe(12);
    expect(result.call.attempts).toBe(2);
    expect(result.call.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
    const retry = server.requests[1]?.json() as { messages: { role: string; content: string }[] };
    expect(retry.messages).toHaveLength(4);
    expect(retry.messages[2]).toEqual({ role: "assistant", content: JSON.stringify({ name: "Brannoc", hp: "lots" }) });
    expect(retry.messages[3]?.content).toContain("hp must be an integer");
  });

  it("fails after the retry with the output kept but out of the message", async () => {
    const bad = JSON.stringify({ name: SOURCE });
    server.route("POST /v1/chat/completions", chatReply(bad), chatReply(bad));
    const error = await failure(model().generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema }));

    expect(error).toBeInstanceOf(InvalidOutputError);
    const invalid = error as InvalidOutputError;
    expect(invalid.kind).toBe("invalid_output");
    expect(invalid.retryable).toBe(false);
    expect(invalid.output).toBe(bad);
    expect(invalid.issues).toContain("hp must be an integer");
    expect(invalid.call.attempts).toBe(2);
    expect(invalid.message).not.toContain("SOURCE-TEXT");
    const { inspect } = await import("node:util");
    expect(inspect(invalid, { depth: 5 })).not.toContain("SOURCE-TEXT");
    expect(JSON.stringify(invalid)).not.toContain("SOURCE-TEXT");
    expect(server.requests).toHaveLength(2);
  });

  it("says when output was cut off at the token limit", async () => {
    server.route("POST /v1/chat/completions", chatReply('{"name": "Bra', undefined, "length"), chatReply('{"name": "Bra', undefined, "length"));
    const error = (await failure(
      model().generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema }),
    )) as InvalidOutputError;
    expect(error.issues.join(" ")).toContain("output token limit");
  });

  it("puts the schema in the instructions when the backend cannot enforce it", async () => {
    server.route("POST /v1/chat/completions", chatReply(JSON.stringify({ name: "Ysolde", hp: 3 })));
    const llm = model({ structuredOutput: "json_object" });
    expect(llm.capabilities.schemaConstrained).toBe(false);
    await llm.generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema });

    const body = server.requests[0]?.json() as { messages: { content: string }[]; response_format: unknown };
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages[0]?.content).toContain(JSON.stringify(npcSchema.jsonSchema));
    expect(body.messages[1]?.content).toBe(SOURCE);
  });

  it("does not let request options override the fields the adapter sets", async () => {
    server.route("POST /v1/chat/completions", chatReply(JSON.stringify({ name: "A", hp: 1 })));
    await model({
      requestOptions: { model: "other", messages: [], chat_template_kwargs: { enable_thinking: false } },
    }).generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema });

    const body = server.requests[0]?.json() as Record<string, unknown>;
    expect(body["model"]).toBe("test-model");
    expect(body["messages"]).toHaveLength(2);
    expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: false });
  });

  it("estimates before the call in the backend's unit", () => {
    const estimate = model().estimate({ instructions: "x".repeat(400), data: "y".repeat(400), maxOutputTokens: 50 });
    expect(estimate).toEqual({ unit: "usd", amount: (200 * 1 + 50 * 2) / 1_000_000 });
  });
});

describe("failures", () => {
  const run = () => model().generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema });
  const providerError = { error: { message: `bad key ${SECRET} for ${SOURCE}`, type: "invalid_request_error" } };

  it("classifies an invalid key, naming the stage and backend but never the key or content", async () => {
    server.route("POST /v1/chat/completions", json(401, providerError));
    const error = await failure(run());
    expect(error).toMatchObject({ kind: "unauthorized", retryable: false, stage: "extraction", backend: "local-llm", status: 401 });
    expect(error.message).toContain('extraction stage, backend "local-llm"');
    expect(error.message).toContain("API key");
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain("SOURCE-TEXT");
  });

  it("classifies a rate limit as retryable with its delay", async () => {
    server.route("POST /v1/chat/completions", json(429, providerError, { "retry-after": "7" }));
    const error = await failure(run());
    expect(error).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 7000 });
    expect(error.message).toContain("retries in 7 s");
  });

  it.each([
    [404, { error: { type: "not_found_error" } }, "model_missing", false],
    [400, { error: { code: "context_length_exceeded", message: "too long" } }, "input_too_large", false],
    [400, { error: { type: "exceed_context_size_error", message: "request exceeds the available context size" } }, "input_too_large", false],
    [413, {}, "input_too_large", false],
    [400, { error: { type: "invalid_request_error" } }, "rejected", false],
    [503, { error: "loading model" }, "unavailable", true],
    [504, {}, "timeout", true],
  ] as const)("classifies HTTP %i %j as %s", async (status, body, kind, retryable) => {
    server.route("POST /v1/chat/completions", json(status, body));
    expect(await failure(run())).toMatchObject({ kind, retryable, status });
  });

  it("names only a safe provider error code", async () => {
    server.route("POST /v1/chat/completions", json(400, { error: { code: "weird_thing", message: SOURCE } }));
    const error = await failure(run());
    expect(error.message).toContain("weird_thing");
    expect(error.message).not.toContain("SOURCE-TEXT");
  });

  it("refuses redirects, so calls reach only the configured endpoint", async () => {
    const elsewhere = await startFakeServer();
    try {
      server.route("POST /v1/chat/completions", (_req, res) => {
        res.writeHead(307, { location: `${elsewhere.url}/v1/chat/completions` }).end();
      });
      const error = await failure(run());
      expect(error).toMatchObject({ kind: "misconfigured", retryable: false, status: 307 });
      expect(error.message).toContain("redirected");
      expect(elsewhere.requests).toHaveLength(0);
    } finally {
      await elsewhere.close();
    }
  });

  it("reports an unreachable server with its address", async () => {
    const address = server.url;
    await server.close();
    const error = await failure(run());
    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
    expect(error.message).toContain(address);
    server = await startFakeServer();
  });

  it("times out a slow backend", async () => {
    server.route("POST /v1/chat/completions", () => new Promise(() => {}));
    const error = await failure(
      model({ endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 200 } }).generate({
        template,
        instructions: "Extract.",
        data: SOURCE,
        schema: npcSchema,
      }),
    );
    expect(error).toMatchObject({ kind: "timeout", retryable: true });
  });

  it("passes a caller's cancellation through unclassified", async () => {
    server.route("POST /v1/chat/completions", () => new Promise(() => {}));
    const controller = new AbortController();
    const pending = model().generate({ template, instructions: "x", data: "y", schema: npcSchema, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("cancelled by the GM")), 50);
    await expect(pending).rejects.toThrow("cancelled by the GM");
  });

  it("rejects a response that does not follow the protocol", async () => {
    server.route("POST /v1/chat/completions", json(200, { choices: "nope" }));
    const error = await failure(run());
    expect(error).toMatchObject({ kind: "bad_response", retryable: false });
    expect(error.message).toContain("response.choices");
  });

  it("sends no authorization header when no key is configured", async () => {
    server.route("POST /v1/chat/completions", chatReply(JSON.stringify({ name: "A", hp: 1 })));
    await model({ endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 5_000 } }).generate({
      template,
      instructions: "x",
      data: "y",
      schema: npcSchema,
    });
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });
});

describe("review regressions", () => {
  const run = () => model().generate({ template, instructions: "Extract.", data: SOURCE, schema: npcSchema });

  it.each(["http://llm:8080//v1", "http://llm:8080//evil.example/v1/"])("refuses a base URL with an empty path segment: %s", (url) => {
    expect(() => parseBaseUrl(url)).toThrow("empty path segment");
  });

  it("always resolves endpoint paths on the configured origin", async () => {
    const { endpointUrl } = await import("./http.ts");
    const endpoint = { baseUrl: new URL("http://llm:8080/v1"), timeoutMs: 1 };
    expect(endpointUrl(endpoint, "chat/completions").href).toBe("http://llm:8080/v1/chat/completions");
    expect(() => endpointUrl(endpoint, "/evil.example/x")).toThrow("invalid endpoint path");
    expect(() => endpointUrl(endpoint, "a//b")).toThrow("invalid endpoint path");
  });

  it("keeps what a failed call spent, including an earlier attempt", async () => {
    server.route("POST /v1/chat/completions", chatReply(JSON.stringify({ name: "A" })), json(503, {}));
    const error = await failure(run());
    expect(error).toMatchObject({ kind: "unavailable" });
    expect(error.call).toMatchObject({ attempts: 2, usage: { inputTokens: 10, outputTokens: 5 }, template });
  });

  it("keeps no parser message, which would quote content, in the error or its cause", async () => {
    server.route("POST /v1/chat/completions", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(`${SOURCE} {`);
    });
    const error = await failure(run());
    const { inspect } = await import("node:util");
    expect(error.kind).toBe("bad_response");
    expect(inspect(error, { depth: 5 })).not.toContain("SOURCE-TEXT");
  });

  it("refuses request options the adapter controls", async () => {
    const { parseInferenceConfig } = await import("./config.ts");
    expect(() =>
      parseInferenceConfig({
        backends: { a: { baseUrl: "http://x/v1", model: "m", requestOptions: { n: 2, grammar: "root ::= x" } } },
        stages: {},
      }),
    ).toThrow("may not set n, grammar");
  });
});

describe("streamed answers", () => {
  const chunk = (content: string) => JSON.stringify({ choices: [{ index: 0, delta: { content } }] });

  it("yields text as it arrives and records the finished answer", async () => {
    server.route(
      "POST /v1/chat/completions",
      sse([
        chunk("Brannoc "),
        chunk("sold the lantern [S4]."),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 8 } }),
        "[DONE]",
      ]),
    );
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    const chunks: string[] = [];
    for await (const text of stream) chunks.push(text);
    const answer = await stream.done;

    expect(chunks).toEqual(["Brannoc ", "sold the lantern [S4]."]);
    expect(answer.text).toBe("Brannoc sold the lantern [S4].");
    expect(answer.call).toMatchObject({ stage: "chat", attempts: 1, usage: { inputTokens: 30, outputTokens: 8 } });
    const body = server.requests[0]?.json() as Record<string, unknown>;
    expect(body["stream"]).toBe(true);
    expect(body["response_format"]).toBeUndefined();
  });

  it("sends nothing until iteration starts", async () => {
    model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.requests).toHaveLength(0);
  });

  it("fails the answer when the server reports an error part-way", async () => {
    server.route("POST /v1/chat/completions", sse([chunk("Bran"), JSON.stringify({ error: { message: SOURCE } })]));
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    const chunks: string[] = [];
    await expect(
      (async () => {
        for await (const text of stream) chunks.push(text);
      })(),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(stream.done).rejects.toBeInstanceOf(InferenceError);
    expect(chunks).toEqual(["Bran"]);
  });

  async function drain(stream: AsyncIterable<string>): Promise<string[]> {
    const chunks: string[] = [];
    for await (const text of stream) chunks.push(text);
    return chunks;
  }

  it("fails a stream that ends before the answer is finished, keeping its cost", async () => {
    server.route("POST /v1/chat/completions", sse([chunk("Brannoc sold")]));
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    await expect(drain(stream)).rejects.toMatchObject({ kind: "unavailable" });
    const error = await failure(stream.done);
    expect(error.call).toMatchObject({ stage: "chat", attempts: 1 });
  });

  it("marks an answer cut off at the token limit", async () => {
    const last = JSON.stringify({ choices: [{ index: 0, delta: { content: " and" }, finish_reason: "length" }] });
    server.route("POST /v1/chat/completions", sse([chunk("Brannoc sold"), last]));
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    await drain(stream);
    expect(await stream.done).toMatchObject({ text: "Brannoc sold and", truncated: true });
  });

  it("keeps a finished answer when the connection drops before [DONE]", async () => {
    const last = JSON.stringify({ choices: [{ index: 0, delta: { content: "." }, finish_reason: "stop" }] });
    server.route("POST /v1/chat/completions", (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${chunk("Done")}\n\ndata: ${last}\n\n`, () => setTimeout(() => res.destroy(), 20));
    });
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    await drain(stream);
    expect(await stream.done).toMatchObject({ text: "Done.", truncated: false });
  });

  it("classifies a context error sent part-way as permanent", async () => {
    server.route("POST /v1/chat/completions", sse([JSON.stringify({ error: { type: "exceed_context_size_error" } })]));
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    await expect(drain(stream)).rejects.toMatchObject({ kind: "input_too_large", retryable: false });
  });

  it("times a stream out only when it goes quiet", async () => {
    server.route("POST /v1/chat/completions", async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const word of ["a", "b", "c", "d", "e", "f"]) {
        res.write(`data: ${chunk(word)}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      res.end("data: [DONE]\n\n");
    });
    const slowButSteady = model({ stage: "chat", endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 300 } });
    const stream = slowButSteady.answer({ template, instructions: "Answer.", data: SOURCE });
    expect(await drain(stream)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("rejects done when the reader stops early", async () => {
    server.route("POST /v1/chat/completions", sse([chunk("a"), chunk("b"), "[DONE]"]));
    const stream = model({ stage: "chat" }).answer({ template, instructions: "Answer.", data: SOURCE });
    for await (const _ of stream) break;
    await expect(stream.done).rejects.toThrow("abandoned");
  });
});

describe("embeddings", () => {
  function embedder(dimensions?: number) {
    return new OpenAiCompatibleEmbedder({
      backend: "local-embed",
      endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 5_000 },
      model: "embed-small",
      languages: "any",
      cost: { unit: "tokens" },
      batchSize: 2,
      ...(dimensions === undefined ? {} : { dimensions }),
    });
  }

  it("batches requests and orders vectors by index", async () => {
    server.route(
      "POST /v1/embeddings",
      json(200, {
        model: "embed-small-v2",
        data: [
          { index: 1, embedding: [0, 1, 0] },
          { index: 0, embedding: [1, 0, 0] },
        ],
        usage: { prompt_tokens: 4, total_tokens: 4 },
      }),
      json(200, { data: [{ index: 0, embedding: [0, 0, 1] }], usage: { prompt_tokens: 2, total_tokens: 2 } }),
    );
    const result = await embedder(3).embed(["Brannoc", "Ysolde", "Carrow"]);

    expect(result.vectors.map((v) => Array.from(v))).toEqual([
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]);
    expect(result.model).toBe("embed-small-v2");
    expect(result.dimensions).toBe(3);
    expect(result.call).toMatchObject({ attempts: 2, usage: { inputTokens: 6, outputTokens: 0 }, cost: { unit: "tokens", amount: 6 } });
    expect(server.requests.map((r) => (r.json() as { input: string[] }).input)).toEqual([["Brannoc", "Ysolde"], ["Carrow"]]);
  });

  it("refuses vectors of the wrong size, so models never mix in the index", async () => {
    server.route("POST /v1/embeddings", json(200, { data: [{ index: 0, embedding: [1, 0] }] }));
    expect(await failure(embedder(3).embed(["Brannoc"]))).toMatchObject({ kind: "bad_response" });
  });

  it("refuses batches answered by different models", async () => {
    server.route(
      "POST /v1/embeddings",
      json(200, { model: "embed-a", data: [{ index: 0, embedding: [1, 0, 0] }, { index: 1, embedding: [0, 1, 0] }] }),
      json(200, { model: "embed-b", data: [{ index: 0, embedding: [0, 0, 1] }] }),
    );
    expect(await failure(embedder(3).embed(["a", "b", "c"]))).toMatchObject({ kind: "bad_response" });
  });

  it("refuses a response with the wrong number of vectors", async () => {
    server.route("POST /v1/embeddings", json(200, { data: [] }));
    expect(await failure(embedder().embed(["Brannoc"]))).toMatchObject({ kind: "bad_response" });
  });
});
