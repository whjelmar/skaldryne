import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInference, InferenceConfigError, parseInferenceConfig } from "./config.ts";
import { InferenceError } from "./errors.ts";
import { chatReply, json, startFakeServer, type FakeServer } from "./test-support/fake-server.ts";

const schema = {
  name: "ok",
  jsonSchema: { type: "object" },
  validate: (value: unknown) => ({ ok: true as const, value }),
};
const template = { id: "t", version: "1" };

let local: FakeServer;
let hosted: FakeServer;
let speech: FakeServer;
beforeEach(async () => {
  [local, hosted, speech] = await Promise.all([startFakeServer(), startFakeServer(), startFakeServer()]);
});
afterEach(async () => {
  await Promise.all([local.close(), hosted.close(), speech.close()]);
});

function localConfig(stages: Record<string, string> = {}) {
  return {
    backends: {
      "local-llm": { kind: "openai-compatible", baseUrl: `${local.url}/v1`, model: "qwen-14b", contextTokens: 32768 },
      "local-embed": { kind: "openai-compatible", baseUrl: `${local.url}/embed/v1`, model: "embed-small", dimensions: 2 },
      hosted: {
        kind: "openai-compatible",
        baseUrl: `${hosted.url}/v1`,
        model: "big-model",
        apiKeyEnv: "HOSTED_API_KEY",
        cost: { unit: "usd", inputPerMillionTokens: 3, outputPerMillionTokens: 15 },
      },
      speech: { kind: "speech-server", baseUrl: `${speech.url}/v1`, model: "whisper-large" },
    },
    stages: { default: "local-llm", embeddings: "local-embed", transcription: "speech", diarization: "speech", ...stages },
  };
}

const env = { HOSTED_API_KEY: "sk-hosted-secret" };

describe("parsing", () => {
  it("fills in defaults", () => {
    const config = parseInferenceConfig(localConfig());
    expect(config.backends["local-llm"]).toMatchObject({
      structuredOutput: "json_schema",
      contextTokens: 32768,
      timeoutMs: 600_000,
      cost: { unit: "tokens" },
      languages: "any",
    });
    expect(config.backends["speech"]).toMatchObject({
      vocabularyHints: true,
      voiceProfiles: true,
      cost: { unit: "seconds", realtimeFactor: 0.25 },
    });
  });

  it.each([
    [{ backends: {}, stages: {} }, "inference.backends must name at least one backend"],
    [
      { backends: { a: { baseUrl: "http://x/v1", model: "m", temprature: 0 } }, stages: {} },
      "inference.backends.a has unknown settings: temprature",
    ],
    [{ backends: { a: { baseUrl: "http://x/v1", model: "m" } }, stages: { extracton: "a" } }, "inference.stages.extracton is not a stage"],
    [{ backends: { a: { baseUrl: "http://x/v1", model: "m" } }, stages: { chat: "b" } }, "inference.stages.chat must name one of the configured backends"],
    [{ backends: { a: { baseUrl: "ftp://x", model: "m" } }, stages: {} }, "inference.backends.a.baseUrl must be an http or https URL"],
    [{ backends: { a: { baseUrl: "http://u:p@x/v1", model: "m" } }, stages: {} }, "must not contain credentials"],
    [{ backends: { a: { baseUrl: "http://x/v1", model: "m", apiKeyEnv: "sk-live-abc" } }, stages: {} }, "must be an environment variable name"],
    [
      { backends: { a: { baseUrl: "http://x/v1", model: "m", cost: { unit: "usd", inputPerMillionTokens: 1 } } }, stages: {} },
      "inference.backends.a.cost.outputPerMillionTokens must be a number of at least 0",
    ],
    [
      { backends: { s: { kind: "speech-server", baseUrl: "http://x/v1", model: "m" } }, stages: { extraction: "s" } },
      'inference.stages.extraction names "s", a speech-server backend, which cannot serve extraction',
    ],
  ])("rejects %j", (value, message) => {
    expect(() => parseInferenceConfig(value)).toThrow(InferenceConfigError);
    expect(() => parseInferenceConfig(value)).toThrow(message);
  });
});

describe("resolution", () => {
  it("fails at startup when a used backend's key is not set, and ignores unused backends", () => {
    expect(() => createInference(parseInferenceConfig(localConfig({ chat: "hosted" })), { env: {} })).toThrow(
      "HOSTED_API_KEY, which is not set",
    );
    expect(() => createInference(parseInferenceConfig(localConfig()), { env: {} })).not.toThrow();
  });

  it("uses the default for unlisted language model stages, and explicit entries elsewhere", () => {
    const inference = createInference(parseInferenceConfig(localConfig({ chat: "hosted" })), { env });
    expect(inference.backendFor("extraction")).toBe("local-llm");
    expect(inference.backendFor("rendering")).toBe("local-llm");
    expect(inference.backendFor("chat")).toBe("hosted");
    expect(inference.backendFor("embeddings")).toBe("local-embed");
    expect(inference.backendFor("transcription")).toBe("speech");
    expect(inference.languageModel("chat").info).toEqual({ backend: "hosted", stage: "chat", model: "big-model" });
    expect(inference.languageModel("chat").capabilities.costUnit).toBe("usd");
  });

  it("never lets the default cover embeddings, which need an embedding model", () => {
    const inference = createInference(
      parseInferenceConfig({ backends: { "local-llm": { baseUrl: `${local.url}/v1`, model: "m" } }, stages: { default: "local-llm" } }),
      { env: {} },
    );
    expect(inference.backendFor("chat")).toBe("local-llm");
    expect(inference.backendFor("embeddings")).toBeUndefined();
    expect(() => inference.embedder()).toThrow("Name a backend for the embeddings stage");
  });

  it("leaves a speech stage unconfigured rather than defaulting it to a language model", () => {
    const config = parseInferenceConfig({
      backends: { "local-llm": { baseUrl: `${local.url}/v1`, model: "m" } },
      stages: { default: "local-llm" },
    });
    const inference = createInference(config, { env: {} });
    expect(inference.backendFor("transcription")).toBeUndefined();
    let error: unknown;
    try {
      inference.transcriber();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InferenceError);
    expect(error).toMatchObject({ kind: "misconfigured", stage: "transcription" });
  });

  // S0a-02: switching the language model is a configuration change, and each stage uses its own backend.
  it("switches the language model backend by configuration alone", async () => {
    local.route("POST /v1/chat/completions", chatReply("{}"));
    hosted.route("POST /v1/chat/completions", chatReply("{}"));
    const before = createInference(parseInferenceConfig(localConfig()), { env });
    const after = createInference(parseInferenceConfig(localConfig({ extraction: "hosted" })), { env });

    await before.languageModel("extraction").generate({ template, instructions: "i", data: "d", schema });
    await after.languageModel("extraction").generate({ template, instructions: "i", data: "d", schema });

    expect(local.requests).toHaveLength(1);
    expect(hosted.requests).toHaveLength(1);
    expect(local.requests[0]?.headers.authorization).toBeUndefined();
    expect(hosted.requests[0]?.headers.authorization).toBe("Bearer sk-hosted-secret");
  });

  // S0a-03: with the local configuration, every call goes to a local server and nowhere else.
  it("keeps a fully local configuration on the configured local servers", async () => {
    local.route("POST /v1/chat/completions", chatReply("{}"));
    local.route("POST /embed/v1/embeddings", json(200, { data: [{ index: 0, embedding: [1, 0] }] }));
    speech.route("POST /v1/transcribe", json(200, { languages: ["en"], audio_ms: 1000, words: [] }));
    speech.route("POST /v1/diarize", json(200, { audio_ms: 1000, turns: [], speakers: [] }));
    const inference = createInference(parseInferenceConfig(localConfig()), { env: {} });
    const audio = new Blob([new Uint8Array([1])], { type: "audio/wav" });

    await inference.languageModel("extraction").generate({ template, instructions: "i", data: "d", schema });
    await inference.embedder().embed(["Carrow"]);
    await inference.transcriber().transcribe({ audio, durationMs: 1000 });
    await inference.diarizer().diarize({ audio, durationMs: 1000 });

    expect(local.requests.map((r) => r.path)).toEqual(["/v1/chat/completions", "/embed/v1/embeddings"]);
    expect(speech.requests.map((r) => r.path)).toEqual(["/v1/transcribe", "/v1/diarize"]);
    expect(hosted.requests).toHaveLength(0);
  });
});
