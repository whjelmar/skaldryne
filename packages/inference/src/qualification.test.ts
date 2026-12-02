import { describe, expect, it } from "vitest";
import type { Inference } from "./config.ts";
import { InferenceError, InvalidOutputError } from "./errors.ts";
import { qualify, schemaConformanceCase, type QualificationCase } from "./qualification.ts";
import { ScriptedEmbedder, ScriptedLanguageModel, ScriptedTranscriber } from "./scripted.ts";
import type { LanguageModelStage, Stage } from "./stages.ts";

const perfect = {
  facts: [
    { name: "Brannoc", kind: "person", mentions: 2 },
    { name: "Ysolde", kind: "person", mentions: 2 },
    { name: "Carrow", kind: "place", mentions: 2 },
    { name: "silver lantern", kind: "item", mentions: 2 },
  ],
};

function inferenceOf(models: Partial<Record<LanguageModelStage, ScriptedLanguageModel>>, embedder?: ScriptedEmbedder): Inference {
  const unconfigured = (stage: Stage) => new InferenceError("misconfigured", { backend: "none", stage }, { hint: "none" });
  return {
    backendFor: (stage) =>
      (stage === "embeddings" ? embedder?.info.backend : models[stage as LanguageModelStage]?.info.backend) ?? undefined,
    languageModel: (stage) => {
      const model = models[stage];
      if (model === undefined) throw unconfigured(stage);
      return model;
    },
    embedder: () => {
      if (embedder === undefined) throw unconfigured("embeddings");
      return embedder;
    },
    transcriber: () => {
      throw unconfigured("transcription");
    },
    diarizer: () => {
      throw unconfigured("diarization");
    },
  };
}

describe("scripted language model", () => {
  it("validates like a real adapter and retries once", async () => {
    const model = new ScriptedLanguageModel({ replies: [{ text: "not json" }, { json: perfect }] });
    const result = await model.generate({
      template: { id: "t", version: "1" },
      instructions: "i",
      data: "d",
      schema: { name: "s", jsonSchema: {}, validate: (v) => ({ ok: true, value: v }) },
    });
    expect(result.value).toEqual(perfect);
    expect(result.call.attempts).toBe(2);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.at(-1)?.content).toContain("not valid JSON");
  });

  it("throws InvalidOutputError when both replies fail", async () => {
    const model = new ScriptedLanguageModel({ replies: [{ text: "x" }, { text: "y" }] });
    await expect(
      model.generate({
        template: { id: "t", version: "1" },
        instructions: "i",
        data: "d",
        schema: { name: "s", jsonSchema: {}, validate: (v) => ({ ok: true, value: v }) },
      }),
    ).rejects.toBeInstanceOf(InvalidOutputError);
  });

  it("streams scripted answers", async () => {
    const model = new ScriptedLanguageModel({ stage: "chat", answers: [["Bran", "noc"]] });
    const stream = model.answer({ template: { id: "t", version: "1" }, instructions: "i", data: "d" });
    const chunks: string[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(chunks).toEqual(["Bran", "noc"]);
    expect((await stream.done).text).toBe("Brannoc");
  });

  it("throws scripted failures with their classification", async () => {
    const limit = new InferenceError("rate_limited", { backend: "scripted", stage: "extraction" }, { hint: "wait", retryAfterMs: 1000 });
    const model = new ScriptedLanguageModel({ replies: [{ fail: limit }] });
    await expect(
      model.generate({ template: { id: "t", version: "1" }, instructions: "i", data: "d", schema: { name: "s", jsonSchema: {}, validate: (v) => ({ ok: true, value: v }) } }),
    ).rejects.toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 1000 });
  });
});

describe("scripted embedder", () => {
  it("gives the same text the same unit vector", async () => {
    const embedder = new ScriptedEmbedder({ dimensions: 4 });
    const { vectors } = await embedder.embed(["Carrow", "Carrow", "Ysolde"]);
    expect(Array.from(vectors[0]!)).toEqual(Array.from(vectors[1]!));
    expect(Array.from(vectors[0]!)).not.toEqual(Array.from(vectors[2]!));
    expect(Math.hypot(...vectors[0]!)).toBeCloseTo(1, 5);
  });
});

describe("scripted transcriber", () => {
  it("returns scripted transcripts and records requests", async () => {
    const transcriber = new ScriptedTranscriber([{ words: [], languages: ["en"] }]);
    const audio = new Blob([]);
    const result = await transcriber.transcribe({ audio, durationMs: 2000, vocabulary: ["Carrow"] });
    expect(result.languages).toEqual(["en"]);
    expect(result.call.cost).toEqual({ unit: "seconds", amount: 2 });
    expect(transcriber.requests[0]?.vocabulary).toEqual(["Carrow"]);
  });
});

describe("qualification", () => {
  it("scores the schema conformance case", async () => {
    const good = new ScriptedLanguageModel({ replies: [{ json: perfect }] });
    const retried = new ScriptedLanguageModel({ replies: [{ text: "{" }, { json: perfect }] });
    const partial = new ScriptedLanguageModel({ replies: [{ json: { facts: perfect.facts.slice(0, 2) } }] });
    const signal = new AbortController().signal;
    expect(await schemaConformanceCase.run(good, signal)).toBe(1);
    expect(await schemaConformanceCase.run(retried, signal)).toBe(0);
    expect(await schemaConformanceCase.run(partial, signal)).toBe(0.75);
  });

  it("reports each stage next to its reference and labels a stage below the floor", async () => {
    const extraction = new ScriptedLanguageModel({ backend: "local-llm", replies: [{ json: { facts: perfect.facts.slice(0, 2) } }] });
    const failing: QualificationCase<"extraction"> = {
      id: "always-fails",
      stage: "extraction",
      run: async () => {
        throw new InferenceError("unavailable", { backend: "local-llm", stage: "extraction" }, { hint: "Check the server." });
      },
    };
    const embedCase: QualificationCase<"embeddings"> = {
      id: "embeds",
      stage: "embeddings",
      run: async (embedder) => ((await embedder.embed(["a"])).dimensions === 8 ? 1 : 0),
    };
    const transcriptionCase: QualificationCase<"transcription"> = { id: "skipped", stage: "transcription", run: async () => 1 };

    const results = await qualify(inferenceOf({ extraction }, new ScriptedEmbedder()), {
      cases: [schemaConformanceCase, failing, embedCase, transcriptionCase],
      standards: { extraction: { reference: 0.95, floor: 0.6 }, embeddings: { reference: 1, floor: 0.9 } },
    });

    expect(results).toHaveLength(2);
    const [extractionResult, embeddingResult] = results;
    expect(extractionResult).toMatchObject({
      stage: "extraction",
      backend: "local-llm",
      score: (0.75 + 0) / 2,
      reference: 0.95,
      floor: 0.6,
      belowFloor: true,
    });
    expect(extractionResult?.cases[1]).toMatchObject({ id: "always-fails", score: 0 });
    expect(extractionResult?.cases[1]?.error).toContain("Check the server.");
    expect(embeddingResult).toMatchObject({ stage: "embeddings", score: 1, belowFloor: false });
  });
});
