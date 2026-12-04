/** Pipeline stages and jobs (decision 0009). */
export { matchBlocks, splitBlocks, type BlockChange, type BlockMatch, type MatchedBlock, type PreviousBlock } from "./blocks.ts";
export { canonicalJson, sha256 } from "./hash.ts";
export { confidence, isHeld, type Signals, type Verdict } from "./confidence.ts";
export {
  cancelRun,
  ingestText,
  pauseRun,
  PipelineWorker,
  reprocess,
  resumeRun,
  retryRun,
  runCosts,
  runReport,
  runStatus,
  TEXT_STAGES,
  type CostLine,
  type Ingested,
  type JobFailure,
  type PipelineInference,
  type RunCosts,
  type RunReport,
  type RunStatus,
  type TextSourceInput,
  type TextStage,
  type WorkerOptions,
  type WorkOutcome,
} from "./run.ts";
export { extract, extractionWindows, resolve, uuidFrom, verify, type StageIO } from "./stages.ts";
