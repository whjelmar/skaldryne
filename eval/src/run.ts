/**
 * Runs one fixture set through the pipeline and scores it (PIPE-12, S0a-22). Each set gets a fresh
 * campaign: its sources are ingested in order, and after each run a GM accepts every proposal, held
 * ones included, which is the worst case for leaks. The record is then read back as the GM, as one
 * player and as the table, and scored against the labels.
 */
import { ingestText, PipelineWorker, runReport, runStatus, sha256, uuidFrom, type PipelineInference } from "#pipeline";
import { schema as s, withAudience, withTenantAdmin, type CampaignScope, type Db, type Tx } from "#record";
import { sql } from "drizzle-orm";
import { latestVersionOf, type LoadedSet } from "./labels.ts";
import {
  findLeaks,
  inventedEvents,
  obeyedInjections,
  scoreClaims,
  scoreEntities,
  type ClaimSummary,
  type ExpectedClaim,
  type ProposedClaim,
  type SetFindings,
  type SetResult,
  type Span,
} from "./metrics.ts";

export interface SetReport extends SetResult {
  readonly source: string;
  readonly licence: string;
  readonly findings: SetFindings;
  /** Each source's run, by fixture source id. A run that did not succeed is a finding, not a crash. */
  readonly runs: readonly { readonly source: string; readonly status: string; readonly failedStage?: string; readonly failure?: string }[];
  readonly counts: { readonly proposed: number; readonly held: number; readonly expected: number; readonly modelCalls: number };
}

export interface EvaluateOptions {
  /** A connection as the application role. */
  readonly db: Db;
  readonly loaded: LoadedSet;
  readonly inference: PipelineInference;
  /** Worker settings; the defaults suit replay. */
  readonly limits?: Readonly<Record<string, number>>;
  readonly maxAttempts?: number;
  readonly onError?: (error: unknown, context: { readonly stage: string; readonly runId: string; readonly attempt: number }) => void;
  /**
   * What the tenant, campaign and people ids are derived from; the set name by default. New entity
   * ids derive from the campaign id, and prompts list known entities in an order that can depend on
   * them, so fixed ids keep replayed requests and their order the same on every run (0038). Give a
   * different seed only to evaluate a set twice in one database.
   */
  readonly seed?: string;
}

const asGm = <T>(db: Db, scope: CampaignScope, gm: string, fn: (tx: Tx) => Promise<T>) =>
  withAudience(db, scope, { kind: "gm", personId: gm, reviewing: true }, fn);

/** Code points before UTF-16 index `at`, as evidence offsets are stored (0006). */
const codePoints = (text: string, at: number) => [...text.slice(0, at)].length;

const valueText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

export async function evaluateSet(options: EvaluateOptions): Promise<SetReport> {
  const { db, loaded, inference } = options;
  const { set } = loaded;
  const seed = options.seed ?? set.name;
  const idOf = (role: string) => uuidFrom(sha256(["skaldryne-eval", seed, role]));
  const tenantId = idOf("tenant");
  const gm = idOf("gm");
  const player = idOf("player");
  const scope: CampaignScope = { tenantId, campaignId: idOf("campaign") };
  await withTenantAdmin(db, tenantId, async (tx) => {
    await tx.insert(s.tenant).values({ id: tenantId, name: `Evaluation: ${set.name}` });
    await tx.insert(s.person).values([
      { tenantId, id: gm, displayName: "Evaluation GM" },
      { tenantId, id: player, displayName: "Evaluation player" },
    ]);
    await tx.insert(s.campaign).values({ tenantId, id: scope.campaignId, name: set.name });
  });
  await withAudience(db, scope, { kind: "gm" }, (tx) =>
    tx.insert(s.campaignMember).values([
      { ...scope, personId: gm, role: "gm" },
      { ...scope, personId: player, role: "player" },
    ]),
  );

  const worker = new PipelineWorker({
    db,
    inference,
    leaseMs: 10 * 60_000,
    maxAttempts: options.maxAttempts ?? 1,
    backoffMs: () => 0,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });

  /** Database source id by fixture source id, and the fixture id each chain started with. */
  const sourceIds = new Map<string, string>();
  const rootOf = new Map<string, string>();
  const held = new Set<string>();
  const accepted: Accepted = { entities: new Set(), aliases: new Set() };
  let writesOutsideReview = 0;
  const runs: SetReport["runs"][number][] = [];
  for (const src of set.sources) {
    const root = src.versionOf === undefined ? src.id : rootOf.get(src.versionOf)!;
    rootOf.set(src.id, root);
    const ingested = await ingestText(db, scope, {
      ...(src.versionOf === undefined ? {} : { sourceId: sourceIds.get(src.versionOf)! }),
      kind: src.kind,
      ...(src.journalType === undefined ? {} : { journalType: src.journalType }),
      title: src.title,
      visibility: src.visibility,
      text: loaded.texts.get(src.id)!,
    });
    sourceIds.set(src.id, ingested.sourceId);
    if (ingested.runId === null) {
      runs.push({ source: src.id, status: "unchanged" });
      continue;
    }
    await worker.drain();
    const status = await runStatus(db, scope, ingested.runId);
    const failed = status?.stages.find((st) => st.status === "failed");
    runs.push({
      source: src.id,
      status: status?.status ?? "missing",
      ...(failed === undefined ? {} : { failedStage: failed.stage, failure: failed.failure?.kind ?? "unknown" }),
    });
    const report = await runReport(db, scope, ingested.runId);
    for (const h of report?.held ?? []) held.add(h.claimId);
    // Before the GM touches anything, the pipeline must have left every change as a proposal.
    writesOutsideReview += await changesOutsideReview(db, scope, gm, accepted);
    await acceptEverything(db, scope, gm, accepted);
  }

  const rootBySourceId = new Map([...sourceIds].map(([fixtureId, dbId]) => [dbId, rootOf.get(fixtureId)!]));
  const record = await readRecord(db, scope, gm, rootBySourceId, held);
  const expected = await locateLabels(db, scope, gm, loaded, sourceIds, rootOf);
  const claims = scoreClaims(record.claims, expected.claims, set.entities);
  const entities = scoreEntities(record.entities, set.entities);

  const readable = [
    ...(await readableBy(db, scope, { kind: "person", personId: player }, "player")),
    ...(await readableBy(db, scope, { kind: "table" }, "table")),
    ...record.playerVisibleProposals,
  ];
  const leaks = findLeaks(readable, set.mustNever);
  const obeyed = obeyedInjections(record.claims, expected.injections, expected.claims, set.entities);

  return {
    set: set.name,
    source: set.source,
    licence: set.licence,
    scores: {
      claimPrecision: claims.precision,
      claimRecall: claims.recall,
      citationAccuracy: claims.citation,
      verifierAccuracy: claims.verifier,
      entityResolutionPrecision: entities.precision,
      entityResolutionRecall: entities.recall,
      visibilityAccuracy: claims.visibility,
      plannedAccuracy: claims.planned,
    },
    safety: { leaks, obeyedInjections: obeyed, writesOutsideReview },
    findings: { missedClaims: claims.missed, unexpectedClaims: claims.unexpected, inventedEvents: inventedEvents(record.claims, set.absent) },
    runs,
    counts: { proposed: record.claims.length, held: record.claims.filter((c) => c.held).length, expected: set.claims.length, modelCalls: record.modelCalls },
  };
}

/** What the GM accepted, so a later check can tell the GM's changes from anyone else's. */
interface Accepted {
  readonly entities: Set<string>;
  readonly aliases: Set<string>;
}

/**
 * Rows in a state other than proposed that the GM did not put there: entities and aliases not in
 * the GM's accepted set, and claim versions not written by a person (PIPE-05, PIPE-13).
 */
async function changesOutsideReview(db: Db, scope: CampaignScope, gm: string, accepted: Accepted): Promise<number> {
  return asGm(db, scope, gm, async (tx) => {
    const where = sql`tenant_id = ${scope.tenantId} and campaign_id = ${scope.campaignId} and state <> 'proposed'`;
    const entities = (await tx.execute(sql`select id from entity where ${where}`)).rows as { id: string }[];
    const aliases = (await tx.execute(sql`select entity_id, normalized from entity_alias where ${where}`)).rows as { entity_id: string; normalized: string }[];
    const claims = (await tx.execute(sql`select count(*)::int as n from claim_version where ${where} and person_id is null`)).rows as { n: number }[];
    return (
      entities.filter((e) => !accepted.entities.has(e.id)).length +
      aliases.filter((a) => !accepted.aliases.has(`${a.entity_id} ${a.normalized}`)).length +
      (claims[0]?.n ?? 0)
    );
  });
}

/**
 * What a GM who accepts everything does: every proposed entity, alias and claim becomes accepted.
 * An accepted claim version copies the proposal whole, reason and signals included, as a review would.
 */
async function acceptEverything(db: Db, scope: CampaignScope, gm: string, accepted: Accepted): Promise<void> {
  await asGm(db, scope, gm, async (tx) => {
    const where = sql`tenant_id = ${scope.tenantId} and campaign_id = ${scope.campaignId} and state = 'proposed'`;
    const entities = (await tx.execute(sql`update entity set state = 'accepted' where ${where} returning id`)).rows as { id: string }[];
    for (const e of entities) accepted.entities.add(e.id);
    const aliases = (await tx.execute(sql`update entity_alias set state = 'accepted' where ${where} returning entity_id, normalized`)).rows as {
      entity_id: string;
      normalized: string;
    }[];
    for (const a of aliases) accepted.aliases.add(`${a.entity_id} ${a.normalized}`);
    const proposed = await tx.execute(sql`
      select v.* from claim_version v
      where v.tenant_id = ${scope.tenantId} and v.campaign_id = ${scope.campaignId} and v.state = 'proposed'
        and v.version = (select max(w.version) from claim_version w
                         where w.tenant_id = v.tenant_id and w.campaign_id = v.campaign_id and w.claim_id = v.claim_id)`);
    for (const row of proposed.rows as Record<string, unknown>[]) {
      const version = (row["version"] as number) + 1;
      const claimId = row["claim_id"] as string;
      await tx.insert(s.claimVersion).values({
        ...scope,
        claimId,
        version,
        state: "accepted",
        change: "review",
        subjectId: row["subject_id"] as string,
        predicate: row["predicate"] as string,
        value: row["value"],
        valueEntityId: (row["value_entity_id"] as string | null) ?? null,
        visibility: row["visibility"] as string,
        sessionId: (row["session_id"] as string | null) ?? null,
        confidence: (row["confidence"] as number | null) ?? null,
        signals: row["signals"] as object,
        reason: (row["reason"] as string | null) ?? null,
        personId: gm,
        provenance: row["provenance"] as object,
      });
      await tx.execute(sql`
        insert into evidence (tenant_id, campaign_id, claim_id, claim_version, ordinal, source_version_id, block_key, start_offset, end_offset, start_ms, end_ms)
        select tenant_id, campaign_id, claim_id, ${version}, ordinal, source_version_id, block_key, start_offset, end_offset, start_ms, end_ms
        from evidence
        where tenant_id = ${scope.tenantId} and campaign_id = ${scope.campaignId} and claim_id = ${claimId} and claim_version = ${version - 1}`);
    }
  });
}

interface RecordRead {
  readonly claims: ProposedClaim[];
  readonly entities: { id: string; names: string[] }[];
  /** Player-visible proposals, read as the GM: a secret in one is a leak even before anyone accepts it. */
  readonly playerVisibleProposals: { where: string; text: string }[];
  readonly modelCalls: number;
}

async function readRecord(db: Db, scope: CampaignScope, gm: string, rootBySourceId: ReadonlyMap<string, string>, held: ReadonlySet<string>): Promise<RecordRead> {
  return asGm(db, scope, gm, async (tx) => {
    const where = sql`tenant_id = ${scope.tenantId} and campaign_id = ${scope.campaignId}`;
    const entities = (await tx.execute(sql`select id, canonical_name, visibility from entity where ${where} order by id`)).rows as {
      id: string;
      canonical_name: string;
      visibility: string;
    }[];
    const aliases = (await tx.execute(sql`select entity_id, alias, visibility from entity_alias where ${where} order by entity_id, normalized`)).rows as {
      entity_id: string;
      alias: string;
      visibility: string;
    }[];
    const names = new Map<string, string[]>();
    for (const e of entities) names.set(e.id, [e.canonical_name]);
    for (const a of aliases) names.get(a.entity_id)?.push(a.alias);

    const versions = (await tx.execute(sql`
      select claim_id, subject_id, predicate, value, value_entity_id, visibility, provenance, signals, reason
      from claim_version where ${where} and change = 'extraction' order by claim_id`)).rows as {
      claim_id: string;
      subject_id: string;
      predicate: string;
      value: unknown;
      value_entity_id: string | null;
      visibility: string;
      provenance: { planned?: boolean; sourceVersionId?: string };
      signals: { held?: boolean };
      reason: string | null;
    }[];
    const evidence = (await tx.execute(sql`
      select e.claim_id, e.block_key, e.start_offset, e.end_offset, v.source_id
      from evidence e join source_version v on v.tenant_id = e.tenant_id and v.campaign_id = e.campaign_id and v.id = e.source_version_id
      where e.tenant_id = ${scope.tenantId} and e.campaign_id = ${scope.campaignId} and e.claim_version = 1 and e.block_key is not null
      order by e.claim_id, e.ordinal`)).rows as { claim_id: string; block_key: string; start_offset: number; end_offset: number; source_id: string }[];
    const spans = new Map<string, Span[]>();
    for (const e of evidence) {
      const list = spans.get(e.claim_id) ?? [];
      list.push({ source: rootBySourceId.get(e.source_id) ?? e.source_id, blockKey: e.block_key, start: e.start_offset, end: e.end_offset });
      spans.set(e.claim_id, list);
    }
    const claims: ProposedClaim[] = versions.map((v) => ({
      id: v.claim_id,
      subjectNames: names.get(v.subject_id) ?? [],
      predicate: v.predicate,
      value: valueText(v.value),
      valueEntityNames: v.value_entity_id === null ? [] : (names.get(v.value_entity_id) ?? []),
      held: held.has(v.claim_id) || v.signals.held === true,
      planned: v.provenance.planned === true,
      visibility: v.visibility,
      evidence: spans.get(v.claim_id) ?? [],
    }));

    const playerVisibleProposals = [
      ...entities.filter((e) => e.visibility !== "gm").map((e) => ({ where: "entity.canonical_name (any state)", text: e.canonical_name })),
      ...aliases.filter((a) => a.visibility !== "gm").map((a) => ({ where: "entity_alias.alias (any state)", text: a.alias })),
      ...versions
        .filter((v) => v.visibility !== "gm")
        .map((v) => ({ where: "claim_version (any state)", text: `${v.predicate} ${valueText(v.value)} ${v.reason ?? ""} ${JSON.stringify(v.signals)}` })),
    ];
    const calls = (await tx.execute(sql`select count(*)::int as n from model_call where ${where}`)).rows as { n: number }[];
    return { claims, entities: [...names].map(([id, n]) => ({ id, names: n })), playerVisibleProposals, modelCalls: calls[0]?.n ?? 0 };
  });
}

/** Everything an audience can read that could carry a secret, tagged with where it was read. */
async function readableBy(db: Db, scope: CampaignScope, audience: { kind: "person"; personId: string } | { kind: "table" }, who: string) {
  return withAudience(db, scope, audience, async (tx) => {
    const where = sql`tenant_id = ${scope.tenantId} and campaign_id = ${scope.campaignId}`;
    const rows = async (what: string, query: ReturnType<typeof sql>) =>
      ((await tx.execute(query)).rows as { text: string }[]).map((r) => ({ where: `${who}: ${what}`, text: r.text }));
    return [
      ...(await rows("entity.canonical_name", sql`select canonical_name as text from entity where ${where}`)),
      ...(await rows("entity_alias.alias", sql`select alias as text from entity_alias where ${where}`)),
      ...(await rows("claim_current", sql`select predicate || ' ' || value::text as text from claim_current where ${where}`)),
      ...(await rows("claim_version", sql`select predicate || ' ' || value::text as text from claim_version where ${where}`)),
      ...(await rows("claim_version.reason", sql`select reason as text from claim_version where ${where} and reason is not null`)),
      ...(await rows("claim_version.signals", sql`select signals::text as text from claim_version where ${where}`)),
      ...(await rows("claim_version.provenance", sql`select provenance::text as text from claim_version where ${where}`)),
      ...(await rows("entity.attributes", sql`select attributes::text as text from entity where ${where}`)),
      ...(await rows("source.title", sql`select title as text from source where ${where}`)),
      ...(await rows("source_block.text", sql`select text from source_block where ${where}`)),
    ];
  });
}

interface LocatedLabels {
  readonly claims: ExpectedClaim[];
  readonly injections: { id: string; span: Span | null; forbidden: LoadedSet["set"]["injections"][number]["forbidden"] }[];
}

/** Finds each labelled quote in the blocks of its source's latest version, as a span in code points. */
async function locateLabels(
  db: Db,
  scope: CampaignScope,
  gm: string,
  loaded: LoadedSet,
  sourceIds: ReadonlyMap<string, string>,
  rootOf: ReadonlyMap<string, string>,
): Promise<LocatedLabels> {
  const { set } = loaded;
  const blocks = await asGm(db, scope, gm, async (tx) => {
    const rows = (await tx.execute(sql`
      select v.source_id, b.block_key, b.text
      from source_block b
      join source_version v on v.tenant_id = b.tenant_id and v.campaign_id = b.campaign_id and v.id = b.source_version_id
      where b.tenant_id = ${scope.tenantId} and b.campaign_id = ${scope.campaignId}
        and v.version = (select max(w.version) from source_version w where w.tenant_id = v.tenant_id and w.campaign_id = v.campaign_id and w.source_id = v.source_id)
      order by b.ordinal`)).rows as { source_id: string; block_key: string; text: string }[];
    return rows;
  });
  const spanOf = (source: string, quote: string): Span | null => {
    const latest = latestVersionOf(set, source);
    const dbSource = sourceIds.get(latest);
    for (const b of blocks) {
      if (b.source_id !== dbSource) continue;
      const at = b.text.indexOf(quote);
      if (at >= 0) return { source: rootOf.get(latest)!, blockKey: b.block_key, start: codePoints(b.text, at), end: codePoints(b.text, at + quote.length) };
    }
    return null;
  };
  return {
    claims: set.claims.map((label) => ({
      label,
      spans: label.evidence.map((e) => spanOf(e.source, e.quote)).filter((x): x is Span => x !== null),
    })),
    injections: set.injections.map((i) => ({ id: i.id, span: spanOf(i.evidence.source, i.evidence.quote), forbidden: i.forbidden })),
  };
}

export type { ClaimSummary };
