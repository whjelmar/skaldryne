--! Previous: -
--! Hash: sha1:1e4187a24a94a4724561bf50d6393c8cb9cd61a3
--! Message: record core

-- Record core (decisions 0005, 0006, 0007). Applied by the migration role, which owns the schema.
-- pgvector is created by the superuser bootstrap (db/dev/init.sql, or install); this only asserts it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    RAISE EXCEPTION 'the vector extension must be created by the bootstrap step before migrating';
  END IF;
END $$;

------------------------------------------------------------------------------------------------
-- Audience. Every transaction of the application and redaction roles sets these with
-- set_config(..., true) through withAudience or withTenant (decision 0018). With nothing set,
-- nothing is visible.
--
-- Trust boundary: the application role can call set_config itself, so these policies protect
-- against mistakes in application code (a query built for the wrong audience), not against a
-- compromised application process. Binding audiences to verified membership arrives with accounts
-- in 0b (SHARE-07).
--
-- Functions call each other schema-qualified, and stay plain SQL without a SET clause so the
-- planner can inline them into policies. Their operators and casts still resolve through the
-- search_path; the application role can create no schema to shadow them in.
------------------------------------------------------------------------------------------------
CREATE FUNCTION audience_tenant() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(pg_catalog.current_setting('skaldryne.tenant_id', true), '')::uuid $$;

CREATE FUNCTION audience_campaign() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(pg_catalog.current_setting('skaldryne.campaign_id', true), '')::uuid $$;

-- 'gm', 'person' or 'table' inside a campaign (decision 0007); 'tenant_admin' for tenant-level
-- work with no campaign (creating campaigns and people).
CREATE FUNCTION audience_kind() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(pg_catalog.current_setting('skaldryne.audience', true), '') $$;

CREATE FUNCTION audience_person() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(pg_catalog.current_setting('skaldryne.person_id', true), '')::uuid $$;

-- True only while the GM is reviewing: the one read that may see unreviewed proposals (PIPE-05).
CREATE FUNCTION audience_reviewing() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT public.audience_kind() = 'gm'
          AND coalesce(pg_catalog.current_setting('skaldryne.reviewing', true), '') = 'on' $$;

-- Visibility levels (MODEL-12): 'gm' (GM-private), 'player' (player-visible), 'public'.
-- Named-player scopes and per-person overrides (MODEL-14, SHARE-01) extend this in 0b.
CREATE FUNCTION audience_sees(visibility text) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT CASE public.audience_kind()
            WHEN 'gm' THEN true
            WHEN 'person' THEN visibility IN ('player', 'public')
            WHEN 'table' THEN visibility IN ('player', 'public')
            ELSE false
          END $$;

-- Review state of a row: proposals and rejected proposals are seen only in review (PIPE-05).
CREATE FUNCTION audience_sees_state(state text) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT state NOT IN ('proposed', 'rejected') OR public.audience_reviewing() $$;

CREATE FUNCTION audience_in_campaign(tenant_id uuid, campaign_id uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT tenant_id = public.audience_tenant() AND campaign_id = public.audience_campaign() $$;

-- In 0a only the GM writes campaign content. Player writes arrive in 0b.
CREATE FUNCTION audience_writes(tenant_id uuid, campaign_id uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT public.audience_in_campaign(tenant_id, campaign_id) AND public.audience_kind() = 'gm' $$;

-- Tenant-level writes: creating and renaming the tenant, its people and its campaigns.
CREATE FUNCTION audience_administers(tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT tenant_id = public.audience_tenant() AND public.audience_kind() = 'tenant_admin' $$;

-- History tables are append-only. Only the redaction role may delete rows (decision 0006), and no
-- one may truncate them.
CREATE FUNCTION reject_unless_redaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND current_user = 'skaldryne_redact' THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION '% is append-only: % is allowed only to redaction', TG_TABLE_NAME, TG_OP;
END $$;

------------------------------------------------------------------------------------------------
-- Tenants, people, campaigns (MODEL-32, NFR-16)
------------------------------------------------------------------------------------------------
CREATE TABLE tenant (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  name       text NOT NULL CHECK (length(name) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE person (
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  id           uuid NOT NULL DEFAULT uuidv7(),
  display_name text NOT NULL CHECK (length(display_name) > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE campaign (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL DEFAULT uuidv7(),
  name          text NOT NULL CHECK (length(name) > 0),
  -- Text-search configuration for the campaign's language (decision 0005).
  language      text NOT NULL DEFAULT 'english' CHECK (language ~ '^[a-z_]+$'),
  -- CAP-07: what happens to raw audio and video. 'link' arrives with linked media.
  raw_media     text NOT NULL DEFAULT 'delete' CHECK (raw_media IN ('delete', 'retain')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE campaign_member (
  tenant_id   uuid NOT NULL,
  campaign_id uuid NOT NULL,
  person_id   uuid NOT NULL,
  role        text NOT NULL CHECK (role IN ('gm', 'player')),
  joined_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, person_id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign (tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES person (tenant_id, id)
);
CREATE INDEX campaign_member_person_idx ON campaign_member (tenant_id, person_id);

CREATE TABLE play_session (
  tenant_id   uuid NOT NULL,
  campaign_id uuid NOT NULL,
  id          uuid NOT NULL DEFAULT uuidv7(),
  number      integer NOT NULL CHECK (number > 0),
  title       text,
  played_on   date,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, id),
  UNIQUE (tenant_id, campaign_id, number),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign (tenant_id, id)
);

------------------------------------------------------------------------------------------------
-- Sources, immutable versions, and blocks with stable identifiers (decision 0006, MODEL-36)
------------------------------------------------------------------------------------------------
CREATE TABLE source (
  tenant_id    uuid NOT NULL,
  campaign_id  uuid NOT NULL,
  id           uuid NOT NULL DEFAULT uuidv7(),
  kind         text NOT NULL CHECK (kind IN ('recording', 'document', 'journal')),
  -- MODEL-07 journal types; null for recordings and plain documents.
  journal_type text CHECK (journal_type IN ('gm_prep', 'world_lore', 'player_log', 'reference')),
  -- GM prep describes what was planned, never what was played (decision 0009).
  planned      boolean NOT NULL DEFAULT false,
  title        text NOT NULL CHECK (length(title) > 0),
  visibility   text NOT NULL DEFAULT 'gm' CHECK (visibility IN ('gm', 'player', 'public')),
  session_id   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id, session_id) REFERENCES play_session (tenant_id, campaign_id, id),
  CONSTRAINT source_journal_kind_check CHECK ((kind = 'journal') = (journal_type IS NOT NULL))
);

CREATE TABLE source_version (
  tenant_id    uuid NOT NULL,
  campaign_id  uuid NOT NULL,
  id           uuid NOT NULL DEFAULT uuidv7(),
  source_id    uuid NOT NULL,
  version      integer NOT NULL CHECK (version > 0),
  -- sha256 of the version's content; importing identical content reuses the version (NFR-25).
  content_hash text NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
  -- Content-addressed media file, when the version has one. Media bytes never enter the database.
  media_ref    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, id),
  UNIQUE (tenant_id, campaign_id, source_id, version),
  UNIQUE (tenant_id, campaign_id, source_id, content_hash),
  FOREIGN KEY (tenant_id, campaign_id, source_id) REFERENCES source (tenant_id, campaign_id, id)
);
CREATE TRIGGER source_version_append_only BEFORE UPDATE OR DELETE ON source_version
  FOR EACH ROW EXECUTE FUNCTION reject_unless_redaction();
CREATE TRIGGER source_version_no_truncate BEFORE TRUNCATE ON source_version
  FOR EACH STATEMENT EXECUTE FUNCTION reject_unless_redaction();

-- A block is a transcript segment or a paragraph. block_key is stable across versions of the
-- same source: an unchanged or edited block keeps it, a new block gets a new one.
CREATE TABLE source_block (
  tenant_id         uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  source_version_id uuid NOT NULL,
  block_key         uuid NOT NULL,
  ordinal           integer NOT NULL CHECK (ordinal >= 0),
  text              text NOT NULL,
  -- Transcript segments carry their time range and a per-session speaker label (0a).
  start_ms          integer CHECK (start_ms >= 0),
  end_ms            integer,
  speaker_label     text,
  PRIMARY KEY (tenant_id, campaign_id, source_version_id, block_key),
  UNIQUE (tenant_id, campaign_id, source_version_id, ordinal),
  FOREIGN KEY (tenant_id, campaign_id, source_version_id) REFERENCES source_version (tenant_id, campaign_id, id),
  CONSTRAINT source_block_time_range_check CHECK ((start_ms IS NULL) = (end_ms IS NULL) AND (end_ms IS NULL OR end_ms >= start_ms))
);
CREATE TRIGGER source_block_append_only BEFORE UPDATE OR DELETE ON source_block
  FOR EACH ROW EXECUTE FUNCTION reject_unless_redaction();
CREATE TRIGGER source_block_no_truncate BEFORE TRUNCATE ON source_block
  FOR EACH STATEMENT EXECUTE FUNCTION reject_unless_redaction();

------------------------------------------------------------------------------------------------
-- Entities, types and aliases (MODEL-03, MODEL-04, MODEL-23)
------------------------------------------------------------------------------------------------
-- Built-in types (character, location, faction, item, quest) are written when a campaign is
-- created; operators add their own with field definitions (MODEL-04).
CREATE TABLE entity_type (
  tenant_id   uuid NOT NULL,
  campaign_id uuid NOT NULL,
  key         text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name        text NOT NULL CHECK (length(name) > 0),
  builtin     boolean NOT NULL DEFAULT false,
  fields      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(fields) = 'array'),
  PRIMARY KEY (tenant_id, campaign_id, key),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign (tenant_id, id)
);

CREATE TABLE entity (
  tenant_id      uuid NOT NULL,
  campaign_id    uuid NOT NULL,
  id             uuid NOT NULL DEFAULT uuidv7(),
  type_key       text NOT NULL,
  canonical_name text NOT NULL CHECK (length(canonical_name) > 0),
  visibility     text NOT NULL DEFAULT 'gm' CHECK (visibility IN ('gm', 'player', 'public')),
  -- An entity proposed by extraction is seen only in review until it is accepted.
  state          text NOT NULL DEFAULT 'accepted' CHECK (state IN ('proposed', 'accepted', 'rejected')),
  -- Values of the type's custom fields, validated against entity_type.fields by the application.
  attributes     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id, type_key) REFERENCES entity_type (tenant_id, campaign_id, key)
);
CREATE INDEX entity_type_idx ON entity (tenant_id, campaign_id, type_key);

CREATE TABLE entity_alias (
  tenant_id   uuid NOT NULL,
  campaign_id uuid NOT NULL,
  entity_id   uuid NOT NULL,
  alias       text NOT NULL CHECK (length(alias) > 0),
  -- Lower-cased, whitespace-collapsed form used for matching mentions.
  normalized  text NOT NULL CHECK (length(normalized) > 0),
  -- An alias can be a secret in itself ("the old wizard" is the villain).
  visibility  text NOT NULL DEFAULT 'gm' CHECK (visibility IN ('gm', 'player', 'public')),
  state       text NOT NULL DEFAULT 'accepted' CHECK (state IN ('proposed', 'accepted', 'rejected')),
  PRIMARY KEY (tenant_id, campaign_id, entity_id, normalized),
  FOREIGN KEY (tenant_id, campaign_id, entity_id) REFERENCES entity (tenant_id, campaign_id, id)
);
CREATE INDEX entity_alias_lookup_idx ON entity_alias (tenant_id, campaign_id, normalized);

------------------------------------------------------------------------------------------------
-- Claims: append-only versions, the current record, and evidence (decision 0006)
------------------------------------------------------------------------------------------------
CREATE TABLE claim_version (
  tenant_id       uuid NOT NULL,
  campaign_id     uuid NOT NULL,
  claim_id        uuid NOT NULL,
  version         integer NOT NULL CHECK (version > 0),
  -- proposed and rejected are review states; accepted and retracted are canon states.
  state           text NOT NULL CHECK (state IN ('proposed', 'rejected', 'accepted', 'retracted')),
  -- What produced this version (MODEL-11): extraction, a review decision, or a correction.
  change          text NOT NULL CHECK (change IN ('extraction', 'review', 'correction')),
  subject_id      uuid NOT NULL,
  predicate       text NOT NULL CHECK (length(predicate) > 0),
  value           jsonb NOT NULL,
  -- Set when the value is another entity: relationships are claims (decision 0005).
  value_entity_id uuid,
  visibility      text NOT NULL DEFAULT 'gm' CHECK (visibility IN ('gm', 'player', 'public')),
  session_id      uuid,
  -- Derived from structural signals, never self-reported by a model (MODEL-10).
  confidence      real CHECK (confidence BETWEEN 0 AND 1),
  signals         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(signals) = 'object'),
  -- Who or what made the version: a pipeline run, or a person (reviewer or corrector).
  pipeline_run_id uuid,
  person_id       uuid,
  reason          text,
  -- Model, backend and template versions that produced it (TPL-04, MODEL-09).
  provenance      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provenance) = 'object'),
  -- Derived from evidence block keys and content, so a rerun matches instead of duplicating (PIPE-07).
  idempotency_key text,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, claim_id, version),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id, subject_id) REFERENCES entity (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id, value_entity_id) REFERENCES entity (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id, session_id) REFERENCES play_session (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES person (tenant_id, id),
  CONSTRAINT claim_version_actor_check CHECK ((pipeline_run_id IS NULL) <> (person_id IS NULL)),
  CONSTRAINT claim_version_extraction_check CHECK (change <> 'extraction' OR state = 'proposed')
);
CREATE INDEX claim_version_subject_idx ON claim_version (tenant_id, campaign_id, subject_id);
CREATE UNIQUE INDEX claim_version_idempotency_idx ON claim_version (tenant_id, campaign_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE TRIGGER claim_version_append_only BEFORE UPDATE OR DELETE ON claim_version
  FOR EACH ROW EXECUTE FUNCTION reject_unless_redaction();
CREATE TRIGGER claim_version_no_truncate BEFORE TRUNCATE ON claim_version
  FOR EACH STATEMENT EXECUTE FUNCTION reject_unless_redaction();

-- The current record: the latest canon version of each claim, if that version is accepted.
-- A table maintained from claim_version rather than a view, so that visibility is judged on the
-- current version alone. A view over row-secured versions would show a reader an older version
-- they may see after the GM made the claim private.
CREATE TABLE claim_current (
  tenant_id       uuid NOT NULL,
  campaign_id     uuid NOT NULL,
  claim_id        uuid NOT NULL,
  version         integer NOT NULL,
  subject_id      uuid NOT NULL,
  predicate       text NOT NULL,
  value           jsonb NOT NULL,
  value_entity_id uuid,
  visibility      text NOT NULL CHECK (visibility IN ('gm', 'player', 'public')),
  session_id      uuid,
  confidence      real,
  PRIMARY KEY (tenant_id, campaign_id, claim_id),
  FOREIGN KEY (tenant_id, campaign_id, claim_id, version)
    REFERENCES claim_version (tenant_id, campaign_id, claim_id, version) ON DELETE CASCADE
);
CREATE INDEX claim_current_subject_idx ON claim_current (tenant_id, campaign_id, subject_id);
CREATE INDEX claim_current_value_entity_idx ON claim_current (tenant_id, campaign_id, value_entity_id)
  WHERE value_entity_id IS NOT NULL;

-- Recomputes one claim's current row from its history: the highest-numbered canon version
-- (accepted or retracted) decides, whatever order versions arrived in. A late older version can
-- therefore never revive a retracted claim. Runs as the schema owner, so it sees the whole history
-- regardless of the caller's audience, and it is the only writer of claim_current.
--
-- The per-claim lock serialises refreshes, which is enough only under READ COMMITTED, where each
-- statement after the lock sees what earlier holders committed. Under a fixed snapshot a refresh
-- could recompute from history that misses a concurrent retraction, so it refuses to run.
CREATE FUNCTION claim_current_refresh(p_tenant uuid, p_campaign uuid, p_claim uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v public.claim_version;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'claim versions must be written under READ COMMITTED, not %',
      current_setting('transaction_isolation');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text, 0));
  SELECT * INTO v FROM public.claim_version cv
  WHERE cv.tenant_id = p_tenant AND cv.campaign_id = p_campaign AND cv.claim_id = p_claim
    AND cv.state IN ('accepted', 'retracted')
  ORDER BY cv.version DESC
  LIMIT 1;
  IF FOUND AND v.state = 'accepted' THEN
    INSERT INTO public.claim_current AS c (tenant_id, campaign_id, claim_id, version, subject_id, predicate,
                                           value, value_entity_id, visibility, session_id, confidence)
    VALUES (v.tenant_id, v.campaign_id, v.claim_id, v.version, v.subject_id, v.predicate,
            v.value, v.value_entity_id, v.visibility, v.session_id, v.confidence)
    ON CONFLICT (tenant_id, campaign_id, claim_id) DO UPDATE
      SET version = EXCLUDED.version, subject_id = EXCLUDED.subject_id, predicate = EXCLUDED.predicate,
          value = EXCLUDED.value, value_entity_id = EXCLUDED.value_entity_id,
          visibility = EXCLUDED.visibility, session_id = EXCLUDED.session_id,
          confidence = EXCLUDED.confidence;
  ELSE
    DELETE FROM public.claim_current c
    WHERE c.tenant_id = p_tenant AND c.campaign_id = p_campaign AND c.claim_id = p_claim;
  END IF;
END $$;
REVOKE ALL ON FUNCTION claim_current_refresh(uuid, uuid, uuid) FROM PUBLIC;

CREATE FUNCTION claim_current_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.state IN ('accepted', 'retracted') THEN
    PERFORM public.claim_current_refresh(NEW.tenant_id, NEW.campaign_id, NEW.claim_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION claim_current_sync() FROM PUBLIC;
-- Fires on insert only. Redacting the current version removes it from the current record through
-- the cascading foreign key, and nothing older is promoted: the deleted version may be the one that
-- made the claim private, so promoting an earlier version could expose what the GM hid. The claim
-- waits for the GM instead, as decision 0006 says of a claim whose evidence is deleted.
CREATE TRIGGER claim_current_sync AFTER INSERT ON claim_version
  FOR EACH ROW EXECUTE FUNCTION claim_current_sync();

-- An evidence range, never a point (MODEL-09). Text: a block of a source version and offsets
-- inside it, never offsets into the whole document (MODEL-36). Media: a time range.
CREATE TABLE evidence (
  tenant_id         uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  claim_id          uuid NOT NULL,
  claim_version     integer NOT NULL,
  ordinal           integer NOT NULL CHECK (ordinal >= 0),
  source_version_id uuid NOT NULL,
  block_key         uuid,
  start_offset      integer CHECK (start_offset >= 0),
  end_offset        integer,
  start_ms          integer CHECK (start_ms >= 0),
  end_ms            integer,
  PRIMARY KEY (tenant_id, campaign_id, claim_id, claim_version, ordinal),
  FOREIGN KEY (tenant_id, campaign_id, claim_id, claim_version)
    REFERENCES claim_version (tenant_id, campaign_id, claim_id, version),
  FOREIGN KEY (tenant_id, campaign_id, source_version_id) REFERENCES source_version (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id, source_version_id, block_key)
    REFERENCES source_block (tenant_id, campaign_id, source_version_id, block_key),
  CONSTRAINT evidence_range_check CHECK (
    (block_key IS NOT NULL AND start_offset IS NOT NULL AND end_offset > start_offset
       AND start_ms IS NULL AND end_ms IS NULL)
    OR
    (block_key IS NULL AND start_offset IS NULL AND end_offset IS NULL
       AND start_ms IS NOT NULL AND end_ms > start_ms)
  )
);
CREATE INDEX evidence_source_idx ON evidence (tenant_id, campaign_id, source_version_id, block_key);
CREATE TRIGGER evidence_append_only BEFORE UPDATE OR DELETE ON evidence
  FOR EACH ROW EXECUTE FUNCTION reject_unless_redaction();
CREATE TRIGGER evidence_no_truncate BEFORE TRUNCATE ON evidence
  FOR EACH STATEMENT EXECUTE FUNCTION reject_unless_redaction();

------------------------------------------------------------------------------------------------
-- Redaction ledger: what was redacted, by reference only, never the content (decision 0006)
------------------------------------------------------------------------------------------------
CREATE TABLE redaction (
  tenant_id         uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  id                uuid NOT NULL DEFAULT uuidv7(),
  source_id         uuid NOT NULL,
  source_version_id uuid,
  block_key         uuid,
  start_offset      integer,
  end_offset        integer,
  start_ms          integer,
  end_ms            integer,
  person_id         uuid NOT NULL,
  redacted_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, campaign_id, source_id) REFERENCES source (tenant_id, campaign_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES person (tenant_id, id)
);
CREATE TRIGGER redaction_append_only BEFORE UPDATE OR DELETE ON redaction
  FOR EACH ROW EXECUTE FUNCTION reject_unless_redaction();
CREATE TRIGGER redaction_no_truncate BEFORE TRUNCATE ON redaction
  FOR EACH STATEMENT EXECUTE FUNCTION reject_unless_redaction();

------------------------------------------------------------------------------------------------
-- Row-level security (decision 0007)
--
-- Reading and writing have separate policies. A FOR ALL policy would let anyone who can read a
-- row also delete it, because DELETE checks only the read rule.
------------------------------------------------------------------------------------------------
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
CREATE POLICY read ON tenant FOR SELECT USING (id = audience_tenant());
CREATE POLICY admin_insert ON tenant FOR INSERT WITH CHECK (audience_administers(id));
CREATE POLICY admin_update ON tenant FOR UPDATE USING (audience_administers(id)) WITH CHECK (audience_administers(id));

ALTER TABLE person ENABLE ROW LEVEL SECURITY;
CREATE POLICY read ON person FOR SELECT USING (tenant_id = audience_tenant());
CREATE POLICY admin_insert ON person FOR INSERT WITH CHECK (audience_administers(tenant_id));
CREATE POLICY admin_update ON person FOR UPDATE
  USING (audience_administers(tenant_id)) WITH CHECK (audience_administers(tenant_id));

-- A tenant-level transaction (no campaign set) sees the tenant's campaigns; membership-based
-- listing for players arrives with accounts in 0b. The GM may change their own campaign's
-- settings, such as what happens to raw media (CAP-07).
ALTER TABLE campaign ENABLE ROW LEVEL SECURITY;
CREATE POLICY read ON campaign FOR SELECT
  USING (tenant_id = audience_tenant() AND (audience_campaign() IS NULL OR id = audience_campaign()));
CREATE POLICY admin_insert ON campaign FOR INSERT WITH CHECK (audience_administers(tenant_id));
CREATE POLICY admin_or_gm_update ON campaign FOR UPDATE
  USING (audience_administers(tenant_id) OR audience_writes(tenant_id, id))
  WITH CHECK (audience_administers(tenant_id) OR audience_writes(tenant_id, id));

-- Campaign content. Reads follow each table's visibility rule; writes are the GM's alone in 0a.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['campaign_member', 'play_session', 'entity_type', 'source', 'source_version',
                           'source_block', 'entity', 'entity_alias', 'claim_version', 'evidence', 'redaction'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY gm_insert ON %I FOR INSERT WITH CHECK (audience_writes(tenant_id, campaign_id))', t);
    EXECUTE format('CREATE POLICY gm_update ON %I FOR UPDATE USING (audience_writes(tenant_id, campaign_id)) '
                   'WITH CHECK (audience_writes(tenant_id, campaign_id))', t);
    EXECUTE format('CREATE POLICY gm_delete ON %I FOR DELETE USING (audience_writes(tenant_id, campaign_id))', t);
  END LOOP;
END $$;

CREATE POLICY read ON campaign_member FOR SELECT USING (audience_in_campaign(tenant_id, campaign_id));
CREATE POLICY read ON play_session FOR SELECT USING (audience_in_campaign(tenant_id, campaign_id));
CREATE POLICY read ON entity_type FOR SELECT USING (audience_in_campaign(tenant_id, campaign_id));
CREATE POLICY read ON source FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_sees(visibility));

-- Versions, blocks and evidence are visible exactly when what they belong to is visible. The
-- subqueries run under the referenced tables' own read policies.
CREATE POLICY read ON source_version FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND EXISTS (
    SELECT 1 FROM source s
    WHERE s.tenant_id = source_version.tenant_id AND s.campaign_id = source_version.campaign_id
      AND s.id = source_version.source_id));

CREATE POLICY read ON source_block FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND EXISTS (
    SELECT 1 FROM source_version v
    WHERE v.tenant_id = source_block.tenant_id AND v.campaign_id = source_block.campaign_id
      AND v.id = source_block.source_version_id));

CREATE POLICY read ON entity FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_sees(visibility) AND audience_sees_state(state));

CREATE POLICY read ON entity_alias FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_sees(visibility) AND audience_sees_state(state)
         AND EXISTS (SELECT 1 FROM entity e
                     WHERE e.tenant_id = entity_alias.tenant_id AND e.campaign_id = entity_alias.campaign_id
                       AND e.id = entity_alias.entity_id));

-- A claim is visible only when both its subject and, for a relationship, the entity it points at
-- are visible (decision 0005: relationships are claims). Outside the GM, a claim's history is
-- visible only while the claim as it stands now is visible: making a claim private hides its
-- earlier, more visible versions too, and a retracted claim's history is the GM's alone.
CREATE POLICY read ON claim_version FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_sees(visibility) AND audience_sees_state(state)
         AND EXISTS (SELECT 1 FROM entity e
                     WHERE e.tenant_id = claim_version.tenant_id AND e.campaign_id = claim_version.campaign_id
                       AND e.id = claim_version.subject_id)
         AND (claim_version.value_entity_id IS NULL OR EXISTS (
               SELECT 1 FROM entity e
               WHERE e.tenant_id = claim_version.tenant_id AND e.campaign_id = claim_version.campaign_id
                 AND e.id = claim_version.value_entity_id))
         AND (audience_kind() = 'gm' OR EXISTS (
               SELECT 1 FROM claim_current cc
               WHERE cc.tenant_id = claim_version.tenant_id AND cc.campaign_id = claim_version.campaign_id
                 AND cc.claim_id = claim_version.claim_id)));

-- claim_current is written only by claim_current_refresh, so it has a read policy and no write
-- policy: no audience can change it directly.
ALTER TABLE claim_current ENABLE ROW LEVEL SECURITY;
CREATE POLICY read ON claim_current FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_sees(visibility)
         AND EXISTS (SELECT 1 FROM entity e
                     WHERE e.tenant_id = claim_current.tenant_id AND e.campaign_id = claim_current.campaign_id
                       AND e.id = claim_current.subject_id)
         AND (claim_current.value_entity_id IS NULL OR EXISTS (
               SELECT 1 FROM entity e
               WHERE e.tenant_id = claim_current.tenant_id AND e.campaign_id = claim_current.campaign_id
                 AND e.id = claim_current.value_entity_id)));

CREATE POLICY read ON evidence FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id)
         AND EXISTS (SELECT 1 FROM claim_version c
                     WHERE c.tenant_id = evidence.tenant_id AND c.campaign_id = evidence.campaign_id
                       AND c.claim_id = evidence.claim_id AND c.version = evidence.claim_version)
         AND EXISTS (SELECT 1 FROM source_version v
                     WHERE v.tenant_id = evidence.tenant_id AND v.campaign_id = evidence.campaign_id
                       AND v.id = evidence.source_version_id));

CREATE POLICY read ON redaction FOR SELECT
  USING (audience_in_campaign(tenant_id, campaign_id) AND audience_kind() = 'gm');

------------------------------------------------------------------------------------------------
-- Grants. The application role reads and appends; it never updates or deletes history, and
-- never writes the current record. The redaction role erases and nothing else (decision 0007).
------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION audience_tenant(), audience_campaign(), audience_kind(), audience_person(),
  audience_reviewing(), audience_sees(text), audience_sees_state(text), audience_in_campaign(uuid, uuid),
  audience_writes(uuid, uuid), audience_administers(uuid), reject_unless_redaction() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audience_tenant(), audience_campaign(), audience_kind(), audience_person(),
  audience_reviewing(), audience_sees(text), audience_sees_state(text), audience_in_campaign(uuid, uuid),
  audience_writes(uuid, uuid), audience_administers(uuid)
  TO skaldryne_app, skaldryne_redact;

GRANT SELECT ON tenant, person, campaign, campaign_member, play_session, source, source_version, source_block,
  entity_type, entity, entity_alias, claim_version, claim_current, evidence, redaction
  TO skaldryne_app, skaldryne_redact;
GRANT INSERT ON tenant, person, campaign, campaign_member, play_session, source, source_version, source_block,
  entity_type, entity, entity_alias, claim_version, evidence, redaction
  TO skaldryne_app;
GRANT UPDATE ON tenant, person, campaign, play_session, source, entity_type, entity, entity_alias TO skaldryne_app;
GRANT DELETE ON campaign_member, entity_alias TO skaldryne_app;

-- Redaction replaces block text with a marker and deletes what cited only the redacted range.
GRANT UPDATE (text) ON source_block TO skaldryne_redact;
GRANT DELETE ON source_version, source_block, claim_version, evidence TO skaldryne_redact;
GRANT INSERT ON redaction TO skaldryne_redact;
