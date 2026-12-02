/**
 * Runs of the pipeline over text sources (decision 0009): ingest, the job queue and its worker,
 * the record-writing diff stage, and what a GM sees of a run (status, costs, report).
 *
 * Every database step is a short transaction as the campaign's GM while reviewing. Model calls run
 * outside any transaction; their outputs and call records are stored as soon as they return, so a
 * failure loses at most the call in flight (PIPE-08).
 */
import { InferenceError, type CallRecord, type LanguageModel, type LanguageModelStage } from "#inference";
import { schema as s, withAudience, type Audience, type CampaignScope, type Db, type Tx } from "#record";
import { citationCheck, extraction } from "#templates";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { matchBlocks, splitBlocks, type BlockChange } from "./blocks.ts";
import { sha256 } from "./hash.ts";
import {
  claimKey,
  ENTITY_TYPE_NAMES,
  extract,
  resolve,
  verify,
  type ExtractOutput,
  type KnownEntity,
  type Passage,
  type ResolveOutput,
  type StageIO,
  type VerifiedClaim,
} from "./stages.ts";
import { normalizeName, outOfCharacter } from "./text.ts";

const GM: Audience = { kind: "gm", reviewing: true };
const asGm = <T>(db: Db, scope: CampaignScope, fn: (tx: Tx) => Promise<T>) => withAudience(db, scope, GM, fn);

/** The stages of a text run, in order. Audio stages arrive with recordings. */
export const TEXT_STAGES = ["segment", "extract", "verify", "resolve", "diff"] as const;
export type TextStage = (typeof TEXT_STAGES)[number];

/** The language-model stage each pipeline stage calls, for slots and costs. */
const MODEL_STAGE: Partial<Record<TextStage, LanguageModelStage>> = { extract: "extraction", verify: "citation_check" };

// ---------------------------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------------------------

export type JournalType = "gm_prep" | "world_lore" | "player_log" | "reference";
export type Visibility = "gm" | "player" | "public";

export interface TextSourceInput {
  /** A new version of this source; omit to create a source. */
  readonly sourceId?: string;
  readonly kind?: "document" | "journal";
  readonly journalType?: JournalType;
  readonly title?: string;
  readonly visibility?: Visibility;
  readonly sessionId?: string;
  /** Planned material, never proposed as played. GM prep is planned unless this says otherwise. */
  readonly planned?: boolean;
  readonly text: string;
}

export interface Ingested {
  readonly sourceId: string;
  readonly sourceVersionId: string;
  readonly version: number;
  /** The run that processes the new version; null when the text was already ingested. */
  readonly runId: string | null;
  /** True when this exact text is already a version of the source: nothing was written (NFR-25). */
  readonly reused: boolean;
}

/**
 * Writes a text source version split into blocks, matched against the previous version's blocks,
 * and queues its run (decision 0009). Identical text is recognised by its hash and not stored or
 * processed twice.
 */
export async function ingestText(db: Db, scope: CampaignScope, input: TextSourceInput): Promise<Ingested> {
  const paragraphs = splitBlocks(input.text);
  if (paragraphs.length === 0) throw new TypeError("the text has no paragraphs to ingest");
  const contentHash = sha256(input.text);
  return asGm(db, scope, async (tx) => {
    let sourceId = input.sourceId;
    if (sourceId === undefined) {
      const kind = input.kind ?? (input.journalType === undefined ? "document" : "journal");
      if (input.title === undefined) throw new TypeError("a new source needs a title");
      const [row] = await tx
        .insert(s.source)
        .values({
          tenantId: scope.tenantId,
          campaignId: scope.campaignId,
          kind,
          journalType: input.journalType ?? null,
          planned: input.planned ?? input.journalType === "gm_prep",
          title: input.title,
          visibility: input.visibility ?? "gm",
          sessionId: input.sessionId ?? null,
        })
        .returning({ id: s.source.id });
      sourceId = row!.id;
    } else {
      const [found] = await tx.select({ id: s.source.id }).from(s.source).where(and(...inCampaign(s.source, scope), eq(s.source.id, sourceId)));
      if (found === undefined) throw new TypeError("no such source in this campaign");
    }

    const [same] = await tx
      .select({ id: s.sourceVersion.id, version: s.sourceVersion.version })
      .from(s.sourceVersion)
      .where(and(...inCampaign(s.sourceVersion, scope), eq(s.sourceVersion.sourceId, sourceId), eq(s.sourceVersion.contentHash, contentHash)));
    const [previous] = await tx
      .select({ id: s.sourceVersion.id, version: s.sourceVersion.version })
      .from(s.sourceVersion)
      .where(and(...inCampaign(s.sourceVersion, scope), eq(s.sourceVersion.sourceId, sourceId)))
      .orderBy(desc(s.sourceVersion.version))
      .limit(1);
    if (same !== undefined) {
      if (same.version === previous?.version) return { sourceId, sourceVersionId: same.id, version: same.version, runId: null, reused: true };
      // Versions are unique by content, so going back to an earlier text cannot be stored as a new
      // version yet. Refuse rather than report it as already ingested while a later version stands.
      throw new TypeError(`this text is version ${same.version} of the source; reverting to an earlier version is not supported yet`);
    }
    const previousBlocks =
      previous === undefined
        ? []
        : await tx
            .select({ key: s.sourceBlock.blockKey, text: s.sourceBlock.text })
            .from(s.sourceBlock)
            .where(and(...inCampaign(s.sourceBlock, scope), eq(s.sourceBlock.sourceVersionId, previous.id)))
            .orderBy(asc(s.sourceBlock.ordinal));
    const { blocks } = matchBlocks(previousBlocks, paragraphs);

    const version = (previous?.version ?? 0) + 1;
    const [created] = await tx
      .insert(s.sourceVersion)
      .values({ tenantId: scope.tenantId, campaignId: scope.campaignId, sourceId, version, contentHash })
      .returning({ id: s.sourceVersion.id });
    const sourceVersionId = created!.id;
    await tx.insert(s.sourceBlock).values(
      blocks.map((b) => ({
        tenantId: scope.tenantId,
        campaignId: scope.campaignId,
        sourceVersionId,
        blockKey: b.key,
        ordinal: b.ordinal,
        text: b.text,
      })),
    );
    const runId = await startRun(tx, scope, sourceVersionId);
    return { sourceId, sourceVersionId, version, runId, reused: false };
  });
}

/** Queues a new run over an existing source version: reprocessing (PIPE-07). Stored outputs are reused. */
export function reprocess(db: Db, scope: CampaignScope, sourceVersionId: string): Promise<string> {
  return asGm(db, scope, (tx) => startRun(tx, scope, sourceVersionId));
}

async function startRun(tx: Tx, scope: CampaignScope, sourceVersionId: string): Promise<string> {
  const [run] = await tx
    .insert(s.pipelineRun)
    .values({ tenantId: scope.tenantId, campaignId: scope.campaignId, sourceVersionId })
    .returning({ id: s.pipelineRun.id });
  await tx.insert(s.pipelineJob).values({ tenantId: scope.tenantId, campaignId: scope.campaignId, runId: run!.id, stage: "segment" });
  return run!.id;
}

function inCampaign(t: { tenantId: AnyPgColumn; campaignId: AnyPgColumn }, scope: CampaignScope) {
  return [eq(t.tenantId, scope.tenantId), eq(t.campaignId, scope.campaignId)];
}

// ---------------------------------------------------------------------------------------------
// Run control and status
// ---------------------------------------------------------------------------------------------

async function setRunStatus(db: Db, scope: CampaignScope, runId: string, to: string, from: readonly string[]): Promise<boolean> {
  return asGm(db, scope, async (tx) => {
    const rows = await tx
      .update(s.pipelineRun)
      .set({ status: to, ...(to === "cancelled" ? { finishedAt: sql`now()` } : {}) })
      .where(and(...inCampaign(s.pipelineRun, scope), eq(s.pipelineRun.id, runId), inArray(s.pipelineRun.status, [...from])))
      .returning({ id: s.pipelineRun.id });
    if (rows.length > 0 && to === "cancelled") {
      await tx
        .update(s.pipelineJob)
        .set({ status: "cancelled", finishedAt: sql`now()` })
        .where(
          and(
            ...inCampaign(s.pipelineJob, scope),
            eq(s.pipelineJob.runId, runId),
            sql`(${s.pipelineJob.status} = 'queued' or (${s.pipelineJob.status} = 'running' and ${s.pipelineJob.leaseUntil} <= now()))`,
          ),
        );
    }
    return rows.length > 0;
  });
}

/** Pauses a run. The stage in progress finishes; the next one waits (decision 0009). */
export const pauseRun = (db: Db, scope: CampaignScope, runId: string) => setRunStatus(db, scope, runId, "paused", ["running"]);
export const resumeRun = (db: Db, scope: CampaignScope, runId: string) => setRunStatus(db, scope, runId, "running", ["paused"]);
/** Cancels a run. Outputs already stored stay, and a later run reuses them. */
export const cancelRun = (db: Db, scope: CampaignScope, runId: string) =>
  setRunStatus(db, scope, runId, "cancelled", ["running", "paused", "failed"]);

/** Retries a failed run from the stage that failed; earlier stages are not run again (S0a-13). */
export async function retryRun(db: Db, scope: CampaignScope, runId: string): Promise<boolean> {
  return asGm(db, scope, async (tx) => {
    const rows = await tx
      .update(s.pipelineRun)
      .set({ status: "running", finishedAt: null })
      .where(and(...inCampaign(s.pipelineRun, scope), eq(s.pipelineRun.id, runId), eq(s.pipelineRun.status, "failed")))
      .returning({ id: s.pipelineRun.id });
    if (rows.length === 0) return false;
    await tx
      .update(s.pipelineJob)
      .set({ status: "queued", attempts: 0, runAfter: sql`now()`, leaseUntil: null, worker: null, finishedAt: null })
      .where(and(...inCampaign(s.pipelineJob, scope), eq(s.pipelineJob.runId, runId), eq(s.pipelineJob.status, "failed")));
    return true;
  });
}

/** Why a job last failed, safe to show: no content, only the kind, stage, backend and a hint. */
export interface JobFailure {
  readonly kind: string;
  readonly retryable: boolean;
  readonly backend: string | null;
  readonly hint: string;
  /** When the job retries on its own; absent when it will not. */
  readonly nextAttemptAt?: string;
}

export interface RunStatus {
  readonly id: string;
  readonly sourceVersionId: string;
  readonly status: string;
  readonly stages: readonly {
    readonly stage: string;
    readonly status: string;
    readonly attempts: number;
    readonly failure: JobFailure | null;
  }[];
}

/** Which stage a run is at, and for a failed or retrying stage why and whether it retries (S0a-13). */
export async function runStatus(db: Db, scope: CampaignScope, runId: string): Promise<RunStatus | null> {
  return asGm(db, scope, async (tx) => {
    const [run] = await tx.select().from(s.pipelineRun).where(and(...inCampaign(s.pipelineRun, scope), eq(s.pipelineRun.id, runId)));
    if (run === undefined) return null;
    const jobs = await tx
      .select()
      .from(s.pipelineJob)
      .where(and(...inCampaign(s.pipelineJob, scope), eq(s.pipelineJob.runId, runId)));
    const order = (stage: string) => TEXT_STAGES.indexOf(stage as TextStage);
    return {
      id: run.id,
      sourceVersionId: run.sourceVersionId,
      status: run.status,
      stages: jobs
        .sort((a, b) => order(a.stage) - order(b.stage))
        .map((j) => ({ stage: j.stage, status: j.status, attempts: j.attempts, failure: (j.failure as JobFailure | null) ?? null })),
    };
  });
}

export interface CostLine {
  readonly stage: string;
  readonly backend: string;
  readonly unit: string;
  readonly calls: number;
  readonly failedCalls: number;
  readonly estimate: number;
  readonly cost: number;
  readonly durationMs: number;
}

export interface RunCosts {
  /** Every stage and backend, in each backend's own unit (INF-05). */
  readonly lines: readonly CostLine[];
  /** The overhead of checking citations, shown on its own (S0a-14). */
  readonly citationOverhead: readonly CostLine[];
}

/** What a run cost, by stage and backend, in each backend's unit: never a money figure of zero for local work. */
export async function runCosts(db: Db, scope: CampaignScope, runId: string): Promise<RunCosts> {
  const c = s.modelCall;
  const lines = await asGm(db, scope, (tx) =>
    tx
      .select({
        stage: c.stage,
        backend: c.backend,
        unit: c.costUnit,
        calls: sql<number>`count(*)::int`,
        failedCalls: sql<number>`(count(*) filter (where ${c.failed}))::int`,
        estimate: sql<number>`sum(${c.estimate})::float8`,
        cost: sql<number>`sum(${c.cost})::float8`,
        durationMs: sql<number>`sum(${c.durationMs})::float8`,
      })
      .from(c)
      .where(and(...inCampaign(c, scope), eq(c.runId, runId)))
      .groupBy(c.stage, c.backend, c.costUnit)
      .orderBy(c.stage, c.backend, c.costUnit),
  );
  return { lines, citationOverhead: lines.filter((l) => l.stage === "verify") };
}

// ---------------------------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------------------------

export interface PipelineInference {
  languageModel(stage: LanguageModelStage): LanguageModel;
}

export interface WorkerOptions {
  /** A connection as the application role. */
  readonly db: Db;
  readonly inference: PipelineInference;
  readonly id?: string;
  /** How long a claimed job is held before another worker may take it over; renewed while it runs. */
  readonly leaseMs?: number;
  /** Concurrent jobs per slot across all workers, such as {"llm:local": 1}. A slot not listed has 1. */
  readonly limits?: Readonly<Record<string, number>>;
  /** Claims of a job before a retryable failure stops the run. */
  readonly maxAttempts?: number;
  /** Delay before retry `attempt` (1-based); a backend's Retry-After wins when longer. */
  readonly backoffMs?: (attempt: number) => number;
  /** Most target characters per extraction window. */
  readonly windowChars?: number;
  /**
   * Told of every failure with its stage, for the operator's logs. Stored failures keep only safe
   * fields (NFR-04); the error itself may quote content, so log it only where content may go.
   */
  readonly onError?: (error: unknown, context: { readonly stage: TextStage; readonly runId: string; readonly attempt: number }) => void;
}

export type WorkOutcome = "idle" | "succeeded" | "retrying" | "failed" | "released" | "lost";

interface Claimed {
  readonly scope: CampaignScope;
  readonly jobId: string;
  readonly runId: string;
  readonly stage: TextStage;
  readonly attempts: number;
  readonly sourceVersionId: string;
}

/** Diff's account of what a run changed (S0a-15, decision 0009). */
export interface RunReport {
  readonly added: readonly string[];
  readonly changed: readonly { readonly claimId: string; readonly current: readonly string[] }[];
  readonly confirmed: readonly string[];
  readonly alreadyProposed: number;
  readonly held: readonly { readonly claimId: string; readonly reason: string }[];
  readonly newEntities: readonly string[];
  /** Current claims citing blocks this version edited (shown as cited and as now written) or deleted (to review). */
  readonly affectedByEdits: readonly { readonly claimId: string; readonly blockKey: string; readonly change: "edited" | "deleted" }[];
  readonly dropped: ExtractOutput["dropped"];
}

interface SegmentOutput {
  readonly passages: readonly Passage[];
  readonly deleted: readonly string[];
  readonly source: { readonly id: string; readonly version: number };
  /** The version blocks were compared with: the latest earlier one a run finished, if any. */
  readonly baselineVersion: number | null;
}

const SEGMENT_VERSION = "2";

export class PipelineWorker {
  readonly id: string;
  readonly #db: Db;
  readonly #inference: PipelineInference;
  readonly #leaseMs: number;
  readonly #limits: Readonly<Record<string, number>>;
  readonly #maxAttempts: number;
  readonly #backoffMs: (attempt: number) => number;
  readonly #windowChars: number;
  readonly #onError: WorkerOptions["onError"];

  constructor(options: WorkerOptions) {
    this.id = options.id ?? `worker-${crypto.randomUUID()}`;
    this.#db = options.db;
    this.#inference = options.inference;
    this.#leaseMs = options.leaseMs ?? 10 * 60_000;
    this.#limits = options.limits ?? {};
    this.#maxAttempts = options.maxAttempts ?? 5;
    this.#backoffMs = options.backoffMs ?? ((n) => Math.min(30_000 * 2 ** (n - 1), 30 * 60_000));
    this.#windowChars = options.windowChars ?? 12_000;
    this.#onError = options.onError;
    if (!(this.#leaseMs >= 1000)) throw new RangeError("leaseMs must be at least 1000");
    if (!Number.isInteger(this.#maxAttempts) || this.#maxAttempts < 1) throw new RangeError("maxAttempts must be a positive integer");
    for (const [slot, n] of Object.entries(this.#limits)) {
      if (!Number.isInteger(n) || n < 0 || n > 2_147_483_647) throw new RangeError(`the limit of slot "${slot}" must be a whole number`);
    }
  }

  /** The concurrency slot of a stage: the backend its model runs on, or none. */
  slotFor(stage: TextStage): string | null {
    const modelStage = MODEL_STAGE[stage];
    return modelStage === undefined ? null : `llm:${this.#inference.languageModel(modelStage).info.backend}`;
  }

  /** Runs jobs until none is ready. Returns how many ran. */
  async drain(signal?: AbortSignal): Promise<number> {
    let n = 0;
    while (!signal?.aborted && (await this.runOnce(signal)) !== "idle") n++;
    return n;
  }

  /** Claims one ready job of any campaign and runs it. */
  async runOnce(signal?: AbortSignal): Promise<WorkOutcome> {
    const job = await this.#claim();
    if (job === null) return "idle";
    const lease = setInterval(() => void this.#renew(job).catch(() => {}), Math.max(this.#leaseMs / 3, 250));
    lease.unref?.();
    try {
      const inputHash = await this.#run(job, signal);
      return await this.#complete(job, inputHash);
    } catch (error) {
      if (signal?.aborted && !(error instanceof InferenceError && error.kind !== "timeout")) return await this.#release(job);
      return await this.#fail(job, error);
    } finally {
      clearInterval(lease);
    }
  }

  async #claim(): Promise<Claimed | null> {
    const result = await this.#db.execute(
      sql`select tenant_id, campaign_id, job_id from pipeline_claim_job(${this.id}, make_interval(secs => ${this.#leaseMs / 1000}), ${JSON.stringify(this.#limits)}::jsonb, ${this.#maxAttempts}::integer)`,
    );
    const row = result.rows[0] as { tenant_id: string; campaign_id: string; job_id: string } | undefined;
    if (row === undefined) return null;
    const scope = { tenantId: row.tenant_id, campaignId: row.campaign_id };
    return asGm(this.#db, scope, async (tx) => {
      const [j] = await tx
        .select({
          runId: s.pipelineJob.runId,
          stage: s.pipelineJob.stage,
          attempts: s.pipelineJob.attempts,
          sourceVersionId: s.pipelineRun.sourceVersionId,
        })
        .from(s.pipelineJob)
        .innerJoin(
          s.pipelineRun,
          and(eq(s.pipelineRun.tenantId, s.pipelineJob.tenantId), eq(s.pipelineRun.campaignId, s.pipelineJob.campaignId), eq(s.pipelineRun.id, s.pipelineJob.runId)),
        )
        .where(and(...inCampaign(s.pipelineJob, scope), eq(s.pipelineJob.id, row.job_id)));
      if (j === undefined) throw new Error("claimed job is not visible to the campaign's GM");
      return { scope, jobId: row.job_id, ...j, stage: j.stage as TextStage };
    });
  }

  /** Only the claim this worker holds may renew, complete or fail the job. */
  #owned(job: Claimed) {
    return and(
      ...inCampaign(s.pipelineJob, job.scope),
      eq(s.pipelineJob.id, job.jobId),
      eq(s.pipelineJob.worker, this.id),
      eq(s.pipelineJob.attempts, job.attempts),
      eq(s.pipelineJob.status, "running"),
    );
  }

  async #renew(job: Claimed): Promise<void> {
    await asGm(this.#db, job.scope, (tx) =>
      tx
        .update(s.pipelineJob)
        .set({ leaseUntil: sql`now() + make_interval(secs => ${this.#leaseMs / 1000})` })
        .where(this.#owned(job)),
    );
  }

  async #complete(job: Claimed, inputHash: string): Promise<WorkOutcome> {
    return asGm(this.#db, job.scope, async (tx) => {
      const status = await this.#lockRun(tx, job);
      const done = await tx
        .update(s.pipelineJob)
        .set({ status: "succeeded", inputHash, finishedAt: sql`now()`, leaseUntil: null, failure: null })
        .where(this.#owned(job))
        .returning({ id: s.pipelineJob.id });
      if (done.length === 0) return "lost";
      const next = TEXT_STAGES[TEXT_STAGES.indexOf(job.stage) + 1];
      if (status === undefined || status === "cancelled") return "succeeded";
      if (next === undefined) {
        await tx
          .update(s.pipelineRun)
          .set({ status: "succeeded", finishedAt: sql`now()` })
          .where(and(...inCampaign(s.pipelineRun, job.scope), eq(s.pipelineRun.id, job.runId)));
      } else {
        await tx
          .insert(s.pipelineJob)
          .values({ ...job.scope, runId: job.runId, stage: next, slot: this.slotFor(next) })
          .onConflictDoNothing();
      }
      return "succeeded";
    });
  }

  /**
   * Locks the job's run and returns its status. Every transaction that changes a job locks its run
   * first, as cancelling does, so the two can never deadlock.
   */
  async #lockRun(tx: Tx, job: Claimed): Promise<string | undefined> {
    const [run] = await tx
      .select({ status: s.pipelineRun.status })
      .from(s.pipelineRun)
      .where(and(...inCampaign(s.pipelineRun, job.scope), eq(s.pipelineRun.id, job.runId)))
      .for("update");
    return run?.status;
  }

  async #release(job: Claimed): Promise<WorkOutcome> {
    await asGm(this.#db, job.scope, async (tx) => {
      const cancelled = (await this.#lockRun(tx, job)) === "cancelled";
      await tx
        .update(s.pipelineJob)
        .set(
          cancelled
            ? { status: "cancelled", leaseUntil: null, finishedAt: sql`now()` }
            : { status: "queued", attempts: sql`greatest(${s.pipelineJob.attempts} - 1, 0)`, leaseUntil: null, worker: null, runAfter: sql`now()` },
        )
        .where(this.#owned(job));
    });
    return "released";
  }

  async #fail(job: Claimed, error: unknown): Promise<WorkOutcome> {
    try {
      this.#onError?.(error, { stage: job.stage, runId: job.runId, attempt: job.attempts });
    } catch {
      // A failing logger must not stop the failure from being recorded.
    }
    const inference = error instanceof InferenceError ? error : null;
    const retry = inference !== null && inference.retryable && job.attempts < this.#maxAttempts;
    const delay = retry ? Math.max(this.#backoffMs(job.attempts), inference.retryAfterMs ?? 0) : 0;
    const base = {
      kind: inference?.kind ?? "internal",
      retryable: retry,
      backend: inference?.backend ?? null,
      // An internal error's message may quote content (NFR-04): keep only its name.
      hint: inference?.hint ?? `The ${job.stage} stage failed with ${error instanceof Error ? error.name : "an error"}.`,
    };
    return asGm(this.#db, job.scope, async (tx) => {
      if ((await this.#lockRun(tx, job)) === "cancelled") {
        // The run was cancelled while this stage ran: the job ends with it, never queued again.
        const [row] = await tx
          .update(s.pipelineJob)
          .set({ status: "cancelled", leaseUntil: null, finishedAt: sql`now()`, failure: { ...base, retryable: false } })
          .where(this.#owned(job))
          .returning({ id: s.pipelineJob.id });
        return row === undefined ? "lost" : "failed";
      }
      if (retry) {
        const [row] = await tx
          .update(s.pipelineJob)
          .set({
            status: "queued",
            leaseUntil: null,
            worker: null,
            runAfter: sql`now() + make_interval(secs => ${delay / 1000})`,
            failure: sql`jsonb_build_object('kind', ${base.kind}::text, 'retryable', true, 'backend', ${base.backend}::text, 'hint', ${base.hint}::text, 'nextAttemptAt', to_json(now() + make_interval(secs => ${delay / 1000})))`,
          })
          .where(this.#owned(job))
          .returning({ id: s.pipelineJob.id });
        return row === undefined ? "lost" : "retrying";
      }
      const [row] = await tx
        .update(s.pipelineJob)
        .set({ status: "failed", leaseUntil: null, finishedAt: sql`now()`, failure: base })
        .where(this.#owned(job))
        .returning({ id: s.pipelineJob.id });
      if (row === undefined) return "lost";
      await tx
        .update(s.pipelineRun)
        .set({ status: "failed" })
        .where(and(...inCampaign(s.pipelineRun, job.scope), eq(s.pipelineRun.id, job.runId), inArray(s.pipelineRun.status, ["running", "paused"])));
      return "failed";
    });
  }

  #io(job: Claimed, signal: AbortSignal | undefined): StageIO {
    const db = this.#db;
    const { scope } = job;
    return {
      ...(signal === undefined ? {} : { signal }),
      async cached<T>(stage: string, inputHash: string, compute: () => Promise<T>): Promise<T> {
        const where = and(
          ...inCampaign(s.stageOutput, scope),
          eq(s.stageOutput.sourceVersionId, job.sourceVersionId),
          eq(s.stageOutput.stage, stage),
          eq(s.stageOutput.inputHash, inputHash),
        );
        const [hit] = await asGm(db, scope, (tx) => tx.select({ output: s.stageOutput.output }).from(s.stageOutput).where(where));
        if (hit !== undefined) return hit.output as T;
        const output = await compute();
        await asGm(db, scope, (tx) =>
          tx
            .insert(s.stageOutput)
            .values({ ...scope, sourceVersionId: job.sourceVersionId, stage, inputHash, output })
            .onConflictDoNothing(),
        );
        return output;
      },
      async record(call: CallRecord, failed: boolean): Promise<void> {
        await asGm(db, scope, (tx) =>
          tx.insert(s.modelCall).values({
            ...scope,
            runId: job.runId,
            stage: job.stage,
            backend: call.backend,
            model: call.model,
            costUnit: call.cost.unit,
            estimate: call.estimate.amount,
            cost: call.cost.amount,
            durationMs: call.durationMs,
            attempts: call.attempts,
            inputTokens: call.usage?.inputTokens ?? null,
            outputTokens: call.usage?.outputTokens ?? null,
            templateId: call.template?.id ?? null,
            templateVersion: call.template?.version ?? null,
            prompt: call.prompt ?? null,
            failed,
          }),
        );
      },
    };
  }

  /** The output a finished earlier stage of the same run stored. */
  async #outputOf<T>(job: Claimed, stage: TextStage): Promise<{ hash: string; output: T }> {
    return asGm(this.#db, job.scope, async (tx) => {
      const [row] = await tx
        .select({ hash: s.stageOutput.inputHash, output: s.stageOutput.output })
        .from(s.pipelineJob)
        .innerJoin(
          s.stageOutput,
          and(
            eq(s.stageOutput.tenantId, s.pipelineJob.tenantId),
            eq(s.stageOutput.campaignId, s.pipelineJob.campaignId),
            eq(s.stageOutput.sourceVersionId, job.sourceVersionId),
            eq(s.stageOutput.stage, s.pipelineJob.stage),
            eq(s.stageOutput.inputHash, s.pipelineJob.inputHash),
          ),
        )
        .where(and(...inCampaign(s.pipelineJob, job.scope), eq(s.pipelineJob.runId, job.runId), eq(s.pipelineJob.stage, stage)));
      if (row === undefined) throw new Error(`the ${stage} output of this run is missing`);
      return { hash: row.hash, output: row.output as T };
    });
  }

  /** Runs one stage and returns the input hash its output is stored under. */
  async #run(job: Claimed, signal: AbortSignal | undefined): Promise<string> {
    const io = this.#io(job, signal);
    const model = (stage: LanguageModelStage) => this.#inference.languageModel(stage);
    switch (job.stage) {
      case "segment": {
        const hash = sha256({ stage: "segment", version: SEGMENT_VERSION, sourceVersionId: job.sourceVersionId });
        await io.cached("segment", hash, () => this.#segment(job));
        return hash;
      }
      case "extract": {
        const segment = await this.#outputOf<SegmentOutput>(job, "segment");
        const known = await this.#known(job.scope, ["accepted"]);
        const m = model("extraction");
        const hash = sha256({
          stage: "extract",
          template: [extraction.id, extraction.version],
          model: [m.info.backend, m.info.model],
          windowChars: this.#windowChars,
          segment: segment.hash,
          known,
        });
        await io.cached("extract", hash, () => extract(io, m, segment.output.passages, known, { windowChars: this.#windowChars }));
        return hash;
      }
      case "verify": {
        const segment = await this.#outputOf<SegmentOutput>(job, "segment");
        const extracted = await this.#outputOf<ExtractOutput>(job, "extract");
        const m = model("citation_check");
        const hash = sha256({ stage: "verify", template: [citationCheck.id, citationCheck.version], model: [m.info.backend, m.info.model], extract: extracted.hash });
        await io.cached("verify", hash, () => verify(io, m, segment.output.passages, extracted.output.claims));
        return hash;
      }
      case "resolve": {
        const extracted = await this.#outputOf<ExtractOutput>(job, "extract");
        const verified = await this.#outputOf<VerifiedClaim[]>(job, "verify");
        const known = await this.#known(job.scope, ["accepted", "proposed", "rejected"]);
        const hash = sha256({ stage: "resolve", version: "1", verify: verified.hash, known });
        await io.cached("resolve", hash, async () => resolve(job.scope.campaignId, extracted.output.entities, verified.output, known));
        return hash;
      }
      case "diff": {
        const segment = await this.#outputOf<SegmentOutput>(job, "segment");
        const extracted = await this.#outputOf<ExtractOutput>(job, "extract");
        const resolved = await this.#outputOf<ResolveOutput>(job, "resolve");
        // The report belongs to this run, so its address includes the run. It is stored in the same
        // transaction as the writes it describes, so a retry after a crash never rewrites it as empty.
        const hash = sha256({ stage: "diff", run: job.runId, resolve: resolved.hash });
        await this.#diff(job, hash, segment.output, resolved.output, extracted.output.dropped);
        return hash;
      }
    }
  }

  async #segment(job: Claimed): Promise<SegmentOutput> {
    return asGm(this.#db, job.scope, async (tx) => {
      const [version] = await tx
        .select({ sourceId: s.sourceVersion.sourceId, version: s.sourceVersion.version })
        .from(s.sourceVersion)
        .where(and(...inCampaign(s.sourceVersion, job.scope), eq(s.sourceVersion.id, job.sourceVersionId)));
      if (version === undefined) throw new Error("the run's source version is missing");
      const blocksOf = (sourceVersionId: string) =>
        tx
          .select({ key: s.sourceBlock.blockKey, ordinal: s.sourceBlock.ordinal, text: s.sourceBlock.text, speaker: s.sourceBlock.speakerLabel })
          .from(s.sourceBlock)
          .where(and(...inCampaign(s.sourceBlock, job.scope), eq(s.sourceBlock.sourceVersionId, sourceVersionId)))
          .orderBy(asc(s.sourceBlock.ordinal));
      // Compare with the latest earlier version whose run finished, not merely the one before: edits
      // in a version whose run failed or was cancelled are then still extracted now (decision 0009).
      const [previous] = await tx
        .select({ id: s.sourceVersion.id, version: s.sourceVersion.version })
        .from(s.sourceVersion)
        .where(
          and(
            ...inCampaign(s.sourceVersion, job.scope),
            eq(s.sourceVersion.sourceId, version.sourceId),
            lt(s.sourceVersion.version, version.version),
            sql`exists (select 1 from pipeline_run r where r.tenant_id = ${s.sourceVersion.tenantId} and r.campaign_id = ${s.sourceVersion.campaignId} and r.source_version_id = ${s.sourceVersion.id} and r.status = 'succeeded')`,
          ),
        )
        .orderBy(desc(s.sourceVersion.version))
        .limit(1);
      const before = new Map((previous === undefined ? [] : await blocksOf(previous.id)).map((b) => [b.key, b.text]));
      const blocks = await blocksOf(job.sourceVersionId);
      const passages: Passage[] = blocks.map((b) => {
        const old = before.get(b.key);
        const change: BlockChange = old === undefined ? "new" : old === b.text ? "unchanged" : "edited";
        return { key: b.key, ordinal: b.ordinal, text: b.text, change, speaker: b.speaker, ooc: outOfCharacter(b.text) };
      });
      const kept = new Set(blocks.map((b) => b.key));
      return {
        passages,
        deleted: [...before.keys()].filter((k) => !kept.has(k)),
        source: { id: version.sourceId, version: version.version },
        baselineVersion: previous?.version ?? null,
      };
    });
  }

  /**
   * Entities already in the campaign in the given states, with their names. Extraction is given
   * accepted entities only, so a run's own earlier proposals do not change its input and a rerun
   * reuses its stored output (PIPE-07). Resolve also matches proposals, so two sources naming one new
   * entity propose it once, and rejected entities, so a claim about one is held rather than quietly
   * attached to it.
   */
  async #known(scope: CampaignScope, states: readonly ("accepted" | "proposed" | "rejected")[]): Promise<KnownEntity[]> {
    return asGm(this.#db, scope, async (tx) => {
      const entities = await tx
        .select({ id: s.entity.id, type: s.entity.typeKey, name: s.entity.canonicalName, state: s.entity.state })
        .from(s.entity)
        .where(and(...inCampaign(s.entity, scope), inArray(s.entity.state, [...states])))
        .orderBy(asc(s.entity.id));
      const aliases = await tx
        .select({ entityId: s.entityAlias.entityId, alias: s.entityAlias.alias })
        .from(s.entityAlias)
        .where(and(...inCampaign(s.entityAlias, scope), inArray(s.entityAlias.state, ["accepted", "proposed"])))
        .orderBy(asc(s.entityAlias.entityId), asc(s.entityAlias.normalized));
      return entities.map((e) => ({ ...e, state: e.state as NonNullable<KnownEntity["state"]>, aliases: aliases.filter((a) => a.entityId === e.id).map((a) => a.alias) }));
    });
  }

  /**
   * Writes the run's proposals to the record in one transaction (PIPE-05: never accepted, always
   * proposed) and reports what changed. A claim with the same idempotency key is not proposed again
   * (PIPE-07); one that restates a current claim exactly is reported as confirmed.
   */
  async #diff(job: Claimed, hash: string, segment: SegmentOutput, resolved: ResolveOutput, dropped: ExtractOutput["dropped"]): Promise<void> {
    const { scope } = job;
    const passages = new Map(segment.passages.map((p) => [p.key, p]));
    const extractionModel = this.#inference.languageModel("extraction").info;
    const checkModel = this.#inference.languageModel("citation_check").info;
    await asGm(this.#db, scope, async (tx) => {
      // One diff per source version at a time: a reprocess racing the original run waits its turn.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"skaldryne.diff:" + job.sourceVersionId}, 0))`);
      const reportAt = and(
        ...inCampaign(s.stageOutput, scope),
        eq(s.stageOutput.sourceVersionId, job.sourceVersionId),
        eq(s.stageOutput.stage, "diff"),
        eq(s.stageOutput.inputHash, hash),
      );
      if ((await tx.select({ hash: s.stageOutput.inputHash }).from(s.stageOutput).where(reportAt)).length > 0) return;
      // The source's settings as they are now, not as they were when an earlier stage ran.
      const [source] = await tx
        .select({ planned: s.source.planned, visibility: s.source.visibility, sessionId: s.source.sessionId })
        .from(s.source)
        .where(and(...inCampaign(s.source, scope), eq(s.source.id, segment.source.id)));
      if (source === undefined) throw new Error("the run's source is missing");
      const types = [...new Set(resolved.entities.filter((e) => !e.existing).map((e) => e.type))];
      if (types.length > 0) {
        await tx
          .insert(s.entityType)
          .values(types.map((key) => ({ ...scope, key, name: ENTITY_TYPE_NAMES[key as keyof typeof ENTITY_TYPE_NAMES] ?? key, builtin: true })))
          .onConflictDoNothing();
      }
      const newEntities: string[] = [];
      for (const e of resolved.entities) {
        if (!e.existing) {
          const inserted = await tx
            .insert(s.entity)
            .values({ ...scope, id: e.id, typeKey: e.type, canonicalName: e.name, visibility: source.visibility, state: "proposed" })
            .onConflictDoNothing()
            .returning({ id: s.entity.id });
          if (inserted.length > 0) newEntities.push(e.id);
        }
        const aliases = [...new Map(e.aliases.map((a) => [normalizeName(a), a])).entries()].filter(([n]) => n !== "");
        if (aliases.length > 0) {
          await tx
            .insert(s.entityAlias)
            .values(aliases.map(([normalized, alias]) => ({ ...scope, entityId: e.id, alias, normalized, visibility: source.visibility, state: "proposed" })))
            .onConflictDoNothing();
        }
      }

      const report = {
        added: [] as string[],
        changed: [] as { claimId: string; current: string[] }[],
        confirmed: [] as string[],
        alreadyProposed: 0,
        held: [] as { claimId: string; reason: string }[],
      };
      for (const c of resolved.claims) {
        const key = claimKey(scope.campaignId, c, passages);
        const [existing] = await tx
          .select({ id: s.claimVersion.claimId })
          .from(s.claimVersion)
          .where(and(...inCampaign(s.claimVersion, scope), eq(s.claimVersion.idempotencyKey, key)));
        if (existing !== undefined) {
          report.alreadyProposed++;
          continue;
        }
        const current = await tx
          .select({ claimId: s.claimCurrent.claimId, value: s.claimCurrent.value, valueEntityId: s.claimCurrent.valueEntityId })
          .from(s.claimCurrent)
          .where(and(...inCampaign(s.claimCurrent, scope), eq(s.claimCurrent.subjectId, c.subjectId), eq(s.claimCurrent.predicate, c.predicate)));
        const same = current.find((k) => k.value === c.value && k.valueEntityId === c.valueEntityId);
        if (same !== undefined && !c.held) {
          report.confirmed.push(same.claimId);
          continue;
        }
        const claimId = crypto.randomUUID();
        const reason = c.held ? (c.holdReason ?? c.signals.verificationReason ?? "The citation check did not support this claim.") : null;
        const inserted = await tx.insert(s.claimVersion).values({
          ...scope,
          claimId,
          version: 1,
          state: "proposed",
          change: "extraction",
          subjectId: c.subjectId,
          predicate: c.predicate,
          value: c.value,
          valueEntityId: c.valueEntityId,
          visibility: source.visibility,
          sessionId: source.sessionId,
          confidence: c.confidence,
          signals: { ...c.signals, held: c.held },
          pipelineRunId: job.runId,
          reason,
          provenance: {
            sourceVersionId: job.sourceVersionId,
            planned: source.planned,
            extraction: { template: extraction.id, templateVersion: extraction.version, backend: extractionModel.backend, model: extractionModel.model },
            verification: { template: citationCheck.id, templateVersion: citationCheck.version, backend: checkModel.backend, model: checkModel.model },
          },
          idempotencyKey: key,
        })
          // Another writer of the same proposal (a run that held the job before this one) got there first.
          .onConflictDoNothing({
            target: [s.claimVersion.tenantId, s.claimVersion.campaignId, s.claimVersion.idempotencyKey],
            where: sql`idempotency_key is not null`,
          })
          .returning({ id: s.claimVersion.claimId });
        if (inserted.length === 0) {
          report.alreadyProposed++;
          continue;
        }
        await tx.insert(s.evidence).values(
          c.evidence.map((e, ordinal) => {
            const text = passages.get(e.blockKey)!.text;
            return {
              ...scope,
              claimId,
              claimVersion: 1,
              ordinal,
              sourceVersionId: job.sourceVersionId,
              blockKey: e.blockKey,
              startOffset: codePoints(text, e.start),
              endOffset: codePoints(text, e.end),
            };
          }),
        );
        if (c.held) report.held.push({ claimId, reason: reason! });
        else if (current.length > 0) report.changed.push({ claimId, current: current.map((k) => k.claimId) });
        else report.added.push(claimId);
      }

      const edited = segment.passages.filter((p) => p.change === "edited").map((p) => p.key);
      const touched = [...edited, ...segment.deleted];
      const affected =
        touched.length === 0
          ? []
          : ((
              await tx.execute(sql`
                select distinct e.claim_id, e.block_key
                from evidence e
                join claim_current cc on cc.tenant_id = e.tenant_id and cc.campaign_id = e.campaign_id and cc.claim_id = e.claim_id
                join source_version v on v.tenant_id = e.tenant_id and v.campaign_id = e.campaign_id and v.id = e.source_version_id
                where e.tenant_id = ${scope.tenantId} and e.campaign_id = ${scope.campaignId}
                  and v.source_id = ${segment.source.id} and v.version < ${segment.source.version}
                  and e.block_key in ${touched}
                order by e.claim_id, e.block_key`)
            ).rows as { claim_id: string; block_key: string }[]);
      const editedSet = new Set(edited);
      const output: RunReport = {
        ...report,
        newEntities,
        affectedByEdits: affected.map((r) => ({ claimId: r.claim_id, blockKey: r.block_key, change: editedSet.has(r.block_key) ? "edited" : "deleted" })),
        dropped,
      };
      await tx.insert(s.stageOutput).values({ ...scope, sourceVersionId: job.sourceVersionId, stage: "diff", inputHash: hash, output });
    });
  }
}

/** The report of a finished run, or null while it is unfinished. */
export async function runReport(db: Db, scope: CampaignScope, runId: string): Promise<RunReport | null> {
  return asGm(db, scope, async (tx) => {
    const [row] = await tx
      .select({ output: s.stageOutput.output })
      .from(s.pipelineJob)
      .innerJoin(s.pipelineRun, and(eq(s.pipelineRun.tenantId, s.pipelineJob.tenantId), eq(s.pipelineRun.campaignId, s.pipelineJob.campaignId), eq(s.pipelineRun.id, s.pipelineJob.runId)))
      .innerJoin(
        s.stageOutput,
        and(
          eq(s.stageOutput.tenantId, s.pipelineJob.tenantId),
          eq(s.stageOutput.campaignId, s.pipelineJob.campaignId),
          eq(s.stageOutput.sourceVersionId, s.pipelineRun.sourceVersionId),
          eq(s.stageOutput.stage, s.pipelineJob.stage),
          eq(s.stageOutput.inputHash, s.pipelineJob.inputHash),
        ),
      )
      .where(and(...inCampaign(s.pipelineJob, scope), eq(s.pipelineJob.runId, runId), eq(s.pipelineJob.stage, "diff"), eq(s.pipelineJob.status, "succeeded")));
    return (row?.output as RunReport | undefined) ?? null;
  });
}

/** Converts a UTF-16 index into the code-point offset Postgres uses for text (evidence offsets). */
function codePoints(text: string, utf16: number): number {
  let n = 0;
  for (let i = 0; i < utf16; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdbff || i + 1 >= utf16) n++;
    else {
      n++;
      i++;
    }
  }
  return n;
}
