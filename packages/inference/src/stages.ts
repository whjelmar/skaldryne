/**
 * The pipeline stages and query modes that call a model. Configuration names a backend for each
 * (decision 0008); the capability a stage needs is fixed here.
 */
export const LANGUAGE_MODEL_STAGES = ["extraction", "citation_check", "rendering", "chat"] as const;
export const STAGES = [...LANGUAGE_MODEL_STAGES, "embeddings", "transcription", "diarization"] as const;

export type LanguageModelStage = (typeof LANGUAGE_MODEL_STAGES)[number];
export type Stage = (typeof STAGES)[number];

export type Capability = "language_model" | "embedder" | "transcriber" | "diarizer";

export function capabilityOf(stage: Stage): Capability {
  switch (stage) {
    case "embeddings":
      return "embedder";
    case "transcription":
      return "transcriber";
    case "diarization":
      return "diarizer";
    default:
      return "language_model";
  }
}

export function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}
