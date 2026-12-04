/**
 * Drizzle description of what the migrations in db/migrations create (decision 0018).
 * The migrations are the source of truth; CI compares this file with the migrated catalog, so
 * every column, key, index, check and policy is declared here with the name Postgres gives it.
 */
import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").default(sql`uuidv7()`).notNull();
const tenantId = () => uuid("tenant_id").notNull();
const campaignId = () => uuid("campaign_id").notNull();
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const visibility = () => text("visibility").default("gm").notNull();
const visibilityCheck = (table: string) =>
  check(`${table}_visibility_check`, sql`visibility in ('gm', 'player', 'public')`);
const reviewState = () => text("state").default("accepted").notNull();
const reviewStateCheck = (table: string) =>
  check(`${table}_state_check`, sql`state in ('proposed', 'accepted', 'rejected')`);
/** The read policy: who may see a row. Writes have their own policies. */
const read = (using: SQL) => pgPolicy("read", { as: "permissive", for: "select", to: "public", using });
/** Campaign content: read by `using`, written by the GM alone in 0a. A FOR ALL policy would let readers delete. */
const visible = (using: SQL) => {
  const gm = sql`audience_writes(tenant_id, campaign_id)`;
  return [
    read(using),
    pgPolicy("gm_insert", { as: "permissive", for: "insert", to: "public", withCheck: gm }),
    pgPolicy("gm_update", { as: "permissive", for: "update", to: "public", using: gm, withCheck: gm }),
    pgPolicy("gm_delete", { as: "permissive", for: "delete", to: "public", using: gm }),
  ];
};
/** Tenant-level rows (tenant, people) are written only by the tenant_admin audience. */
const administered = (using: SQL, admin: SQL) => [
  read(using),
  pgPolicy("admin_insert", { as: "permissive", for: "insert", to: "public", withCheck: admin }),
  pgPolicy("admin_update", { as: "permissive", for: "update", to: "public", using: admin, withCheck: admin }),
];
const inCampaign = sql`audience_in_campaign(tenant_id, campaign_id)`;

export const tenant = pgTable(
  "tenant",
  {
    id: uuid("id").default(sql`uuidv7()`).primaryKey(),
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  () => [
    check("tenant_name_check", sql`length(name) > 0`),
    ...administered(sql`id = audience_tenant()`, sql`audience_administers(id)`),
  ],
);

export const person = pgTable(
  "person",
  {
    tenantId: tenantId(),
    id: id(),
    displayName: text("display_name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "person_pkey", columns: [t.tenantId, t.id] }),
    foreignKey({ name: "person_tenant_id_fkey", columns: [t.tenantId], foreignColumns: [tenant.id] }),
    check("person_display_name_check", sql`length(display_name) > 0`),
    ...administered(sql`tenant_id = audience_tenant()`, sql`audience_administers(tenant_id)`),
  ],
);

export const campaign = pgTable(
  "campaign",
  {
    tenantId: tenantId(),
    id: id(),
    name: text("name").notNull(),
    language: text("language").default("english").notNull(),
    rawMedia: text("raw_media").default("delete").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "campaign_pkey", columns: [t.tenantId, t.id] }),
    foreignKey({ name: "campaign_tenant_id_fkey", columns: [t.tenantId], foreignColumns: [tenant.id] }),
    check("campaign_name_check", sql`length(name) > 0`),
    check("campaign_language_check", sql`language ~ '^[a-z_]+$'`),
    check("campaign_raw_media_check", sql`raw_media in ('delete', 'retain')`),
    read(sql`tenant_id = audience_tenant() and (audience_campaign() is null or id = audience_campaign())`),
    pgPolicy("admin_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: sql`audience_administers(tenant_id)`,
    }),
    pgPolicy("admin_or_gm_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: sql`audience_administers(tenant_id) or audience_writes(tenant_id, id)`,
      withCheck: sql`audience_administers(tenant_id) or audience_writes(tenant_id, id)`,
    }),
  ],
);

export const campaignMember = pgTable(
  "campaign_member",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    personId: uuid("person_id").notNull(),
    role: text("role").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ name: "campaign_member_pkey", columns: [t.tenantId, t.campaignId, t.personId] }),
    foreignKey({
      name: "campaign_member_tenant_id_campaign_id_fkey",
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaign.tenantId, campaign.id],
    }),
    foreignKey({
      name: "campaign_member_tenant_id_person_id_fkey",
      columns: [t.tenantId, t.personId],
      foreignColumns: [person.tenantId, person.id],
    }),
    index("campaign_member_person_idx").on(t.tenantId, t.personId),
    check("campaign_member_role_check", sql`role in ('gm', 'player')`),
    ...visible(inCampaign),
  ],
);

export const playSession = pgTable(
  "play_session",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    number: integer("number").notNull(),
    title: text("title"),
    playedOn: date("played_on"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "play_session_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    unique("play_session_tenant_id_campaign_id_number_key").on(t.tenantId, t.campaignId, t.number),
    foreignKey({
      name: "play_session_tenant_id_campaign_id_fkey",
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaign.tenantId, campaign.id],
    }),
    check("play_session_number_check", sql`number > 0`),
    ...visible(inCampaign),
  ],
);

export const source = pgTable(
  "source",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    kind: text("kind").notNull(),
    journalType: text("journal_type"),
    planned: boolean("planned").default(false).notNull(),
    title: text("title").notNull(),
    visibility: visibility(),
    sessionId: uuid("session_id"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "source_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    foreignKey({
      name: "source_tenant_id_campaign_id_fkey",
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaign.tenantId, campaign.id],
    }),
    foreignKey({
      name: "source_tenant_id_campaign_id_session_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sessionId],
      foreignColumns: [playSession.tenantId, playSession.campaignId, playSession.id],
    }),
    check("source_kind_check", sql`kind in ('recording', 'document', 'journal')`),
    check(
      "source_journal_type_check",
      sql`journal_type in ('gm_prep', 'world_lore', 'player_log', 'reference')`,
    ),
    check("source_title_check", sql`length(title) > 0`),
    visibilityCheck("source"),
    check("source_journal_kind_check", sql`(kind = 'journal') = (journal_type is not null)`),
    ...visible(sql`audience_in_campaign(tenant_id, campaign_id) and audience_sees(visibility)`),
  ],
);

export const sourceVersion = pgTable(
  "source_version",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    sourceId: uuid("source_id").notNull(),
    version: integer("version").notNull(),
    contentHash: text("content_hash").notNull(),
    mediaRef: text("media_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "source_version_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    unique("source_version_tenant_id_campaign_id_source_id_version_key").on(
      t.tenantId,
      t.campaignId,
      t.sourceId,
      t.version,
    ),
    unique("source_version_tenant_id_campaign_id_source_id_content_hash_key").on(
      t.tenantId,
      t.campaignId,
      t.sourceId,
      t.contentHash,
    ),
    foreignKey({
      name: "source_version_tenant_id_campaign_id_source_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceId],
      foreignColumns: [source.tenantId, source.campaignId, source.id],
    }),
    check("source_version_version_check", sql`version > 0`),
    check("source_version_content_hash_check", sql`content_hash ~ '^sha256:[0-9a-f]{64}$'`),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and exists (select 1 from source s where s.tenant_id = source_version.tenant_id and s.campaign_id = source_version.campaign_id and s.id = source_version.source_id)`,
    ),
  ],
);

export const sourceBlock = pgTable(
  "source_block",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    sourceVersionId: uuid("source_version_id").notNull(),
    blockKey: uuid("block_key").notNull(),
    ordinal: integer("ordinal").notNull(),
    text: text("text").notNull(),
    startMs: integer("start_ms"),
    endMs: integer("end_ms"),
    speakerLabel: text("speaker_label"),
  },
  (t) => [
    primaryKey({
      name: "source_block_pkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId, t.blockKey],
    }),
    unique("source_block_tenant_id_campaign_id_source_version_id_ordina_key").on(
      t.tenantId,
      t.campaignId,
      t.sourceVersionId,
      t.ordinal,
    ),
    foreignKey({
      name: "source_block_tenant_id_campaign_id_source_version_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId],
      foreignColumns: [sourceVersion.tenantId, sourceVersion.campaignId, sourceVersion.id],
    }),
    check("source_block_ordinal_check", sql`ordinal >= 0`),
    check("source_block_start_ms_check", sql`start_ms >= 0`),
    check(
      "source_block_time_range_check",
      sql`(start_ms is null) = (end_ms is null) and (end_ms is null or end_ms >= start_ms)`,
    ),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and exists (select 1 from source_version v where v.tenant_id = source_block.tenant_id and v.campaign_id = source_block.campaign_id and v.id = source_block.source_version_id)`,
    ),
  ],
);

export const entityType = pgTable(
  "entity_type",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    builtin: boolean("builtin").default(false).notNull(),
    fields: jsonb("fields").default(sql`'[]'::jsonb`).notNull(),
  },
  (t) => [
    primaryKey({ name: "entity_type_pkey", columns: [t.tenantId, t.campaignId, t.key] }),
    foreignKey({
      name: "entity_type_tenant_id_campaign_id_fkey",
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaign.tenantId, campaign.id],
    }),
    check("entity_type_key_check", sql`key ~ '^[a-z][a-z0-9_]*$'`),
    check("entity_type_name_check", sql`length(name) > 0`),
    check("entity_type_fields_check", sql`jsonb_typeof(fields) = 'array'`),
    ...visible(inCampaign),
  ],
);

export const entity = pgTable(
  "entity",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    typeKey: text("type_key").notNull(),
    canonicalName: text("canonical_name").notNull(),
    visibility: visibility(),
    state: reviewState(),
    attributes: jsonb("attributes").default(sql`'{}'::jsonb`).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "entity_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    foreignKey({
      name: "entity_tenant_id_campaign_id_type_key_fkey",
      columns: [t.tenantId, t.campaignId, t.typeKey],
      foreignColumns: [entityType.tenantId, entityType.campaignId, entityType.key],
    }),
    index("entity_type_idx").on(t.tenantId, t.campaignId, t.typeKey),
    check("entity_canonical_name_check", sql`length(canonical_name) > 0`),
    visibilityCheck("entity"),
    reviewStateCheck("entity"),
    check("entity_attributes_check", sql`jsonb_typeof(attributes) = 'object'`),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and audience_sees(visibility) and audience_sees_state(state)`,
    ),
  ],
);

export const entityAlias = pgTable(
  "entity_alias",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    entityId: uuid("entity_id").notNull(),
    alias: text("alias").notNull(),
    normalized: text("normalized").notNull(),
    visibility: visibility(),
    state: reviewState(),
  },
  (t) => [
    primaryKey({
      name: "entity_alias_pkey",
      columns: [t.tenantId, t.campaignId, t.entityId, t.normalized],
    }),
    foreignKey({
      name: "entity_alias_tenant_id_campaign_id_entity_id_fkey",
      columns: [t.tenantId, t.campaignId, t.entityId],
      foreignColumns: [entity.tenantId, entity.campaignId, entity.id],
    }),
    index("entity_alias_lookup_idx").on(t.tenantId, t.campaignId, t.normalized),
    check("entity_alias_alias_check", sql`length(alias) > 0`),
    check("entity_alias_normalized_check", sql`length(normalized) > 0`),
    visibilityCheck("entity_alias"),
    reviewStateCheck("entity_alias"),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and audience_sees(visibility) and audience_sees_state(state) and exists (select 1 from entity e where e.tenant_id = entity_alias.tenant_id and e.campaign_id = entity_alias.campaign_id and e.id = entity_alias.entity_id)`,
    ),
  ],
);

export const claimVersion = pgTable(
  "claim_version",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    claimId: uuid("claim_id").notNull(),
    version: integer("version").notNull(),
    state: text("state").notNull(),
    change: text("change").notNull(),
    subjectId: uuid("subject_id").notNull(),
    predicate: text("predicate").notNull(),
    value: jsonb("value").notNull(),
    valueEntityId: uuid("value_entity_id"),
    visibility: visibility(),
    sessionId: uuid("session_id"),
    confidence: real("confidence"),
    signals: jsonb("signals").default(sql`'{}'::jsonb`).notNull(),
    pipelineRunId: uuid("pipeline_run_id"),
    personId: uuid("person_id"),
    reason: text("reason"),
    provenance: jsonb("provenance").default(sql`'{}'::jsonb`).notNull(),
    idempotencyKey: text("idempotency_key"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({
      name: "claim_version_pkey",
      columns: [t.tenantId, t.campaignId, t.claimId, t.version],
    }),
    foreignKey({
      name: "claim_version_tenant_id_campaign_id_fkey",
      columns: [t.tenantId, t.campaignId],
      foreignColumns: [campaign.tenantId, campaign.id],
    }),
    foreignKey({
      name: "claim_version_tenant_id_campaign_id_subject_id_fkey",
      columns: [t.tenantId, t.campaignId, t.subjectId],
      foreignColumns: [entity.tenantId, entity.campaignId, entity.id],
    }),
    foreignKey({
      name: "claim_version_tenant_id_campaign_id_value_entity_id_fkey",
      columns: [t.tenantId, t.campaignId, t.valueEntityId],
      foreignColumns: [entity.tenantId, entity.campaignId, entity.id],
    }),
    foreignKey({
      name: "claim_version_tenant_id_campaign_id_session_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sessionId],
      foreignColumns: [playSession.tenantId, playSession.campaignId, playSession.id],
    }),
    foreignKey({
      name: "claim_version_tenant_id_person_id_fkey",
      columns: [t.tenantId, t.personId],
      foreignColumns: [person.tenantId, person.id],
    }),
    index("claim_version_subject_idx").on(t.tenantId, t.campaignId, t.subjectId),
    uniqueIndex("claim_version_idempotency_idx")
      .on(t.tenantId, t.campaignId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
    check("claim_version_version_check", sql`version > 0`),
    check("claim_version_state_check", sql`state in ('proposed', 'rejected', 'accepted', 'retracted')`),
    check("claim_version_change_check", sql`change in ('extraction', 'review', 'correction')`),
    check("claim_version_predicate_check", sql`length(predicate) > 0`),
    visibilityCheck("claim_version"),
    check("claim_version_confidence_check", sql`confidence >= 0 and confidence <= 1`),
    check("claim_version_signals_check", sql`jsonb_typeof(signals) = 'object'`),
    check("claim_version_provenance_check", sql`jsonb_typeof(provenance) = 'object'`),
    check("claim_version_actor_check", sql`(pipeline_run_id is null) <> (person_id is null)`),
    check("claim_version_extraction_check", sql`change <> 'extraction' or state = 'proposed'`),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and audience_sees(visibility) and audience_sees_state(state) and exists (select 1 from entity e where e.tenant_id = claim_version.tenant_id and e.campaign_id = claim_version.campaign_id and e.id = claim_version.subject_id) and (value_entity_id is null or exists (select 1 from entity e where e.tenant_id = claim_version.tenant_id and e.campaign_id = claim_version.campaign_id and e.id = claim_version.value_entity_id)) and (audience_kind() = 'gm' or exists (select 1 from claim_current cc where cc.tenant_id = claim_version.tenant_id and cc.campaign_id = claim_version.campaign_id and cc.claim_id = claim_version.claim_id))`,
    ),
  ],
);

export const claimCurrent = pgTable(
  "claim_current",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    claimId: uuid("claim_id").notNull(),
    version: integer("version").notNull(),
    subjectId: uuid("subject_id").notNull(),
    predicate: text("predicate").notNull(),
    value: jsonb("value").notNull(),
    valueEntityId: uuid("value_entity_id"),
    visibility: text("visibility").notNull(),
    sessionId: uuid("session_id"),
    confidence: real("confidence"),
  },
  (t) => [
    primaryKey({ name: "claim_current_pkey", columns: [t.tenantId, t.campaignId, t.claimId] }),
    foreignKey({
      name: "claim_current_tenant_id_campaign_id_claim_id_version_fkey",
      columns: [t.tenantId, t.campaignId, t.claimId, t.version],
      foreignColumns: [claimVersion.tenantId, claimVersion.campaignId, claimVersion.claimId, claimVersion.version],
    }).onDelete("cascade"),
    index("claim_current_subject_idx").on(t.tenantId, t.campaignId, t.subjectId),
    index("claim_current_value_entity_idx")
      .on(t.tenantId, t.campaignId, t.valueEntityId)
      .where(sql`value_entity_id is not null`),
    visibilityCheck("claim_current"),
    // Written only by claim_current_refresh: a read policy and no write policy.
    read(
      sql`audience_in_campaign(tenant_id, campaign_id) and audience_sees(visibility) and exists (select 1 from entity e where e.tenant_id = claim_current.tenant_id and e.campaign_id = claim_current.campaign_id and e.id = claim_current.subject_id) and (value_entity_id is null or exists (select 1 from entity e where e.tenant_id = claim_current.tenant_id and e.campaign_id = claim_current.campaign_id and e.id = claim_current.value_entity_id))`,
    ),
  ],
);

export const evidence = pgTable(
  "evidence",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    claimId: uuid("claim_id").notNull(),
    claimVersion: integer("claim_version").notNull(),
    ordinal: integer("ordinal").notNull(),
    sourceVersionId: uuid("source_version_id").notNull(),
    blockKey: uuid("block_key"),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    startMs: integer("start_ms"),
    endMs: integer("end_ms"),
  },
  (t) => [
    primaryKey({
      name: "evidence_pkey",
      columns: [t.tenantId, t.campaignId, t.claimId, t.claimVersion, t.ordinal],
    }),
    foreignKey({
      name: "evidence_tenant_id_campaign_id_claim_id_claim_version_fkey",
      columns: [t.tenantId, t.campaignId, t.claimId, t.claimVersion],
      foreignColumns: [claimVersion.tenantId, claimVersion.campaignId, claimVersion.claimId, claimVersion.version],
    }),
    foreignKey({
      name: "evidence_tenant_id_campaign_id_source_version_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId],
      foreignColumns: [sourceVersion.tenantId, sourceVersion.campaignId, sourceVersion.id],
    }),
    foreignKey({
      name: "evidence_tenant_id_campaign_id_source_version_id_block_key_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId, t.blockKey],
      foreignColumns: [sourceBlock.tenantId, sourceBlock.campaignId, sourceBlock.sourceVersionId, sourceBlock.blockKey],
    }),
    index("evidence_source_idx").on(t.tenantId, t.campaignId, t.sourceVersionId, t.blockKey),
    check("evidence_ordinal_check", sql`ordinal >= 0`),
    check("evidence_start_offset_check", sql`start_offset >= 0`),
    check("evidence_start_ms_check", sql`start_ms >= 0`),
    check(
      "evidence_range_check",
      sql`(block_key is not null and start_offset is not null and end_offset > start_offset and start_ms is null and end_ms is null) or (block_key is null and start_offset is null and end_offset is null and start_ms is not null and end_ms > start_ms)`,
    ),
    ...visible(
      sql`audience_in_campaign(tenant_id, campaign_id) and exists (select 1 from claim_version c where c.tenant_id = evidence.tenant_id and c.campaign_id = evidence.campaign_id and c.claim_id = evidence.claim_id and c.version = evidence.claim_version) and exists (select 1 from source_version v where v.tenant_id = evidence.tenant_id and v.campaign_id = evidence.campaign_id and v.id = evidence.source_version_id)`,
    ),
  ],
);

export const redaction = pgTable(
  "redaction",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    sourceId: uuid("source_id").notNull(),
    sourceVersionId: uuid("source_version_id"),
    blockKey: uuid("block_key"),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    startMs: integer("start_ms"),
    endMs: integer("end_ms"),
    personId: uuid("person_id").notNull(),
    redactedAt: timestamp("redacted_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ name: "redaction_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    foreignKey({
      name: "redaction_tenant_id_campaign_id_source_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceId],
      foreignColumns: [source.tenantId, source.campaignId, source.id],
    }),
    foreignKey({
      name: "redaction_tenant_id_person_id_fkey",
      columns: [t.tenantId, t.personId],
      foreignColumns: [person.tenantId, person.id],
    }),
    ...visible(sql`audience_in_campaign(tenant_id, campaign_id) and audience_kind() = 'gm'`),
  ],
);

// Pipeline execution (decision 0009). The GM's alone: prompts and model output derived from sources.
const gmOnly = () => visible(sql`audience_writes(tenant_id, campaign_id)`);
const inputHashCheck = (table: string) =>
  check(`${table}_input_hash_check`, sql`input_hash ~ '^sha256:[0-9a-f]{64}$'`);

export const pipelineRun = pgTable(
  "pipeline_run",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    sourceVersionId: uuid("source_version_id").notNull(),
    status: text("status").default("running").notNull(),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "pipeline_run_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    foreignKey({
      name: "pipeline_run_tenant_id_campaign_id_source_version_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId],
      foreignColumns: [sourceVersion.tenantId, sourceVersion.campaignId, sourceVersion.id],
    }).onDelete("cascade"),
    index("pipeline_run_source_version_idx").on(t.tenantId, t.campaignId, t.sourceVersionId),
    check("pipeline_run_status_check", sql`status in ('running', 'paused', 'cancelled', 'failed', 'succeeded')`),
    ...gmOnly(),
  ],
);

export const pipelineJob = pgTable(
  "pipeline_job",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    runId: uuid("run_id").notNull(),
    stage: text("stage").notNull(),
    status: text("status").default("queued").notNull(),
    slot: text("slot"),
    attempts: integer("attempts").default(0).notNull(),
    runAfter: timestamp("run_after", { withTimezone: true }).defaultNow().notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    worker: text("worker"),
    inputHash: text("input_hash"),
    failure: jsonb("failure"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "pipeline_job_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    unique("pipeline_job_tenant_id_campaign_id_run_id_stage_key").on(t.tenantId, t.campaignId, t.runId, t.stage),
    foreignKey({
      name: "pipeline_job_tenant_id_campaign_id_run_id_fkey",
      columns: [t.tenantId, t.campaignId, t.runId],
      foreignColumns: [pipelineRun.tenantId, pipelineRun.campaignId, pipelineRun.id],
    }).onDelete("cascade"),
    index("pipeline_job_ready_idx").on(t.runAfter).where(sql`status in ('queued', 'running')`),
    check(
      "pipeline_job_stage_check",
      sql`stage in ('ingest', 'transcribe', 'diarize', 'segment', 'extract', 'verify', 'resolve', 'diff')`,
    ),
    check("pipeline_job_status_check", sql`status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')`),
    check("pipeline_job_attempts_check", sql`attempts >= 0`),
    inputHashCheck("pipeline_job"),
    check("pipeline_job_failure_check", sql`jsonb_typeof(failure) = 'object'`),
    ...gmOnly(),
  ],
);

export const stageOutput = pgTable(
  "stage_output",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    sourceVersionId: uuid("source_version_id").notNull(),
    stage: text("stage").notNull(),
    inputHash: text("input_hash").notNull(),
    output: jsonb("output").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: "stage_output_pkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId, t.stage, t.inputHash],
    }),
    foreignKey({
      name: "stage_output_tenant_id_campaign_id_source_version_id_fkey",
      columns: [t.tenantId, t.campaignId, t.sourceVersionId],
      foreignColumns: [sourceVersion.tenantId, sourceVersion.campaignId, sourceVersion.id],
    }).onDelete("cascade"),
    check("stage_output_stage_check", sql`stage ~ '^[a-z][a-z_]*$'`),
    inputHashCheck("stage_output"),
    ...gmOnly(),
  ],
);

export const modelCall = pgTable(
  "model_call",
  {
    tenantId: tenantId(),
    campaignId: campaignId(),
    id: id(),
    runId: uuid("run_id").notNull(),
    stage: text("stage").notNull(),
    backend: text("backend").notNull(),
    model: text("model").notNull(),
    costUnit: text("cost_unit").notNull(),
    estimate: doublePrecision("estimate").notNull(),
    cost: doublePrecision("cost").notNull(),
    durationMs: doublePrecision("duration_ms").notNull(),
    attempts: integer("attempts").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    templateId: text("template_id"),
    templateVersion: text("template_version"),
    prompt: jsonb("prompt"),
    failed: boolean("failed").default(false).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ name: "model_call_pkey", columns: [t.tenantId, t.campaignId, t.id] }),
    foreignKey({
      name: "model_call_tenant_id_campaign_id_run_id_fkey",
      columns: [t.tenantId, t.campaignId, t.runId],
      foreignColumns: [pipelineRun.tenantId, pipelineRun.campaignId, pipelineRun.id],
    }).onDelete("cascade"),
    index("model_call_run_idx").on(t.tenantId, t.campaignId, t.runId),
    check("model_call_cost_unit_check", sql`cost_unit in ('usd', 'tokens', 'seconds')`),
    check("model_call_attempts_check", sql`attempts >= 0`),
    check("model_call_prompt_check", sql`jsonb_typeof(prompt) = 'array'`),
    ...gmOnly(),
  ],
);
