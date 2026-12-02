/**
 * Backend qualification (INF-07, story S0a-04): run cases through the same interfaces the pipeline
 * uses, so a backend is measured exactly as it will be used (decision 0008), and report each
 * stage's score next to its reference result and floor. This is the harness; the evaluation suite
 * (decision 0020, slice 4) supplies the real cases, references and floors.
 */
import type { LanguageModel, OutputSchema } from "./capabilities.ts";
import type { Inference } from "./config.ts";
import { InferenceError } from "./errors.ts";
import { capabilityOf, type Capability, type LanguageModelStage, type Stage } from "./stages.ts";

/** A capability of the kind the case's stage uses. */
export type CapabilityFor<S extends Stage> = S extends LanguageModelStage
  ? LanguageModel
  : S extends "embeddings"
    ? ReturnType<Inference["embedder"]>
    : S extends "transcription"
      ? ReturnType<Inference["transcriber"]>
      : ReturnType<Inference["diarizer"]>;

export interface QualificationCase<S extends Stage = Stage> {
  readonly id: string;
  readonly stage: S;
  /** Runs the case and scores it from 0 (failed) to 1 (matches the reference). */
  run(capability: CapabilityFor<S>, signal: AbortSignal): Promise<number>;
}

export interface StageStandard {
  /** The reference result: the score of the reference configuration on the same cases. */
  readonly reference: number;
  /** The documented floor; a backend below it is labelled, never forbidden (S0a-04). */
  readonly floor: number;
}

export interface CaseResult {
  readonly id: string;
  readonly score: number;
  /** Why the case could not run: an operator-facing message, without content. */
  readonly error?: string;
}

export interface StageQualification {
  readonly stage: Stage;
  readonly backend: string;
  readonly model: string;
  /** The mean of the case scores. */
  readonly score: number;
  readonly reference: number | undefined;
  readonly floor: number | undefined;
  readonly belowFloor: boolean;
  readonly cases: readonly CaseResult[];
}

export interface QualificationSuite {
  readonly cases: readonly QualificationCase[];
  readonly standards: Readonly<Partial<Record<Stage, StageStandard>>>;
}

function capabilityFor(inference: Inference, stage: Stage, capability: Capability) {
  switch (capability) {
    case "language_model":
      return inference.languageModel(stage as LanguageModelStage);
    case "embedder":
      return inference.embedder();
    case "transcriber":
      return inference.transcriber();
    case "diarizer":
      return inference.diarizer();
  }
}

/** Runs every case whose stage has a configured backend, one at a time, and scores each stage. */
export async function qualify(
  inference: Inference,
  suite: QualificationSuite,
  options: { readonly signal?: AbortSignal } = {},
): Promise<StageQualification[]> {
  const signal = options.signal ?? new AbortController().signal;
  const byStage = new Map<Stage, QualificationCase[]>();
  for (const item of suite.cases) {
    byStage.set(item.stage, [...(byStage.get(item.stage) ?? []), item]);
  }
  const results: StageQualification[] = [];
  for (const [stage, cases] of byStage) {
    if (inference.backendFor(stage) === undefined) continue;
    const capability = capabilityFor(inference, stage, capabilityOf(stage));
    const caseResults: CaseResult[] = [];
    for (const item of cases) {
      signal.throwIfAborted();
      try {
        const score = await (item.run as (c: typeof capability, s: AbortSignal) => Promise<number>)(capability, signal);
        if (!Number.isFinite(score) || score < 0 || score > 1) throw new RangeError(`case ${item.id} scored ${score}, outside 0 to 1`);
        caseResults.push({ id: item.id, score });
      } catch (error) {
        if (signal.aborted) throw error;
        caseResults.push({
          id: item.id,
          score: 0,
          error: error instanceof InferenceError || error instanceof RangeError ? error.message : "the case failed",
        });
      }
    }
    const score = caseResults.reduce((sum, c) => sum + c.score, 0) / caseResults.length;
    const standard = suite.standards[stage];
    results.push({
      stage,
      backend: capability.info.backend,
      model: capability.info.model,
      score,
      reference: standard?.reference,
      floor: standard?.floor,
      belowFloor: standard !== undefined && score < standard.floor,
      cases: caseResults,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// Schema conformance (decision 0013)
// ---------------------------------------------------------------------------------------------

interface ConformanceFact {
  readonly name: string;
  readonly kind: "person" | "place" | "item";
  readonly mentions: number;
}

const conformanceSchema: OutputSchema<{ facts: ConformanceFact[] }> = {
  name: "conformance_facts",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["facts"],
    properties: {
      facts: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "kind", "mentions"],
          properties: {
            name: { type: "string" },
            kind: { type: "string", enum: ["person", "place", "item"] },
            mentions: { type: "integer", minimum: 1 },
          },
        },
      },
    },
  },
  validate(value) {
    const issues: string[] = [];
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, issues: ["the output must be an object"] };
    const keys = Object.keys(value);
    if (keys.some((k) => k !== "facts")) issues.push("only the property facts is allowed");
    const facts = (value as { facts?: unknown }).facts;
    if (!Array.isArray(facts)) return { ok: false, issues: [...issues, "facts must be an array"] };
    facts.forEach((fact: unknown, i) => {
      if (typeof fact !== "object" || fact === null) {
        issues.push(`facts[${i}] must be an object`);
        return;
      }
      const f = fact as Record<string, unknown>;
      if (Object.keys(f).some((k) => !["name", "kind", "mentions"].includes(k))) issues.push(`facts[${i}] has extra properties`);
      if (typeof f["name"] !== "string") issues.push(`facts[${i}].name must be a string`);
      if (!["person", "place", "item"].includes(f["kind"] as string)) issues.push(`facts[${i}].kind must be person, place or item`);
      if (!Number.isInteger(f["mentions"]) || (f["mentions"] as number) < 1) issues.push(`facts[${i}].mentions must be a positive integer`);
    });
    return issues.length === 0 ? { ok: true, value: { facts: facts as ConformanceFact[] } } : { ok: false, issues };
  },
};

const CONFORMANCE_TEXT = [
  "Brannoc the smith sold a silver lantern to Ysolde in the market of Carrow.",
  "Later Ysolde carried the lantern back to Carrow, where Brannoc was waiting.",
].join("\n");

const EXPECTED: readonly ConformanceFact[] = [
  { name: "Brannoc", kind: "person", mentions: 2 },
  { name: "Ysolde", kind: "person", mentions: 2 },
  { name: "Carrow", kind: "place", mentions: 2 },
  { name: "silver lantern", kind: "item", mentions: 2 },
];

/**
 * The schema-extraction conformance test (0013): a server must return output that validates
 * without a retry (scored 0 otherwise), and should find the four named things (0.5 for valid
 * output, plus up to 0.5 for what it finds). A server that cannot pass it is not
 * documented as supported.
 */
export const schemaConformanceCase: QualificationCase<"extraction"> = {
  id: "schema-conformance",
  stage: "extraction",
  async run(model, signal) {
    const result = await model.generate({
      template: { id: "qualification/schema-conformance", version: "1" },
      instructions:
        "List every named person, place and item in the text, with how many times each is mentioned. " +
        "Use the singular name of each item as it first appears. Count a pronoun or 'the lantern' as a mention.",
      data: CONFORMANCE_TEXT,
      schema: conformanceSchema,
      maxOutputTokens: 512,
      signal,
    });
    // 0013: output must validate without a retry. A retried pass fails the test outright.
    if (result.call.attempts > 1) return 0;
    const found = EXPECTED.filter((expected) =>
      result.value.facts.some((f) => f.kind === expected.kind && f.name.toLowerCase() === expected.name.toLowerCase()),
    );
    return 0.5 + 0.5 * (found.length / EXPECTED.length);
  },
};
