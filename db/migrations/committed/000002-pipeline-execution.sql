--! Previous: sha1:1e4187a24a94a4724561bf50d6393c8cb9cd61a3
--! Hash: sha1:7d4e45e160332d898f83e5b3550f897af96299e1
--! Message: pipeline execution

-- Pipeline execution (decision 0009): runs, their stage jobs, stage outputs addressed by the hash
-- of their inputs, and a record of every model call (INF-05, TPL-04).
--
-- All four tables are the GM's alone: they hold prompts and model output derived from source
-- content. Each hangs off a source version and is deleted with it. Redacting part of a version
-- also deletes its stored stage outputs and clears the prompts of its model calls, keeping their
-- costs (decision 0006).

CREATE TABLE pipeline_run (
  tenant_id           uuid NOT NULL,
  campaign_id         uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT uuidv7(),
  source_version_id   uuid NOT NULL,
  status              text NOT NULL DEFAULT 'running',
  created_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz,
  CONSTRAINT pipeline_run_pkey PRIMARY KEY (tenant_id, campaign_id, id),
  CONSTRAINT pipeline_run_tenant_id_campaign_id_source_version_id_fkey
    FOREIGN KEY (tenant_id, campaign_id, source_version_id)
    REFERENCES source_version (tenant_id, campaign_id, id) ON DELETE CASCADE,
  CONSTRAINT pipeline_run_status_check
    CHECK (status IN ('running', 'paused', 'cancelled', 'failed', 'succeeded'))
);
CREATE INDEX pipeline_run_source_version_idx ON pipeline_run (tenant_id, campaign_id, source_version_id);

-- One job per stage of a run. A retry reuses the row; `attempts` counts claims of it.
CREATE TABLE pipeline_job (
  tenant_id   uuid NOT NULL,
  campaign_id uuid NOT NULL,
  id          uuid NOT NULL DEFAULT uuidv7(),
  run_id      uuid NOT NULL,
  stage       text NOT NULL,
  status      text NOT NULL DEFAULT 'queued',
  -- The concurrency slot the job needs: its backend, or a shared GPU group. Null needs none.
  slot        text,
  attempts    integer NOT NULL DEFAULT 0,
  run_after   timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  worker      text,
  -- The hash of the inputs whose output this job stored; the next stage reads it.
  input_hash  text,
  -- The last failure: kind, retryable, stage, backend, hint, and when the next attempt is.
  failure     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT pipeline_job_pkey PRIMARY KEY (tenant_id, campaign_id, id),
  CONSTRAINT pipeline_job_tenant_id_campaign_id_run_id_stage_key UNIQUE (tenant_id, campaign_id, run_id, stage),
  CONSTRAINT pipeline_job_tenant_id_campaign_id_run_id_fkey
    FOREIGN KEY (tenant_id, campaign_id, run_id) REFERENCES pipeline_run (tenant_id, campaign_id, id) ON DELETE CASCADE,
  CONSTRAINT pipeline_job_stage_check
    CHECK (stage IN ('ingest', 'transcribe', 'diarize', 'segment', 'extract', 'verify', 'resolve', 'diff')),
  CONSTRAINT pipeline_job_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT pipeline_job_attempts_check CHECK (attempts >= 0),
  CONSTRAINT pipeline_job_input_hash_check CHECK (input_hash ~ '^sha256:[0-9a-f]{64}$'),
  CONSTRAINT pipeline_job_failure_check CHECK (jsonb_typeof(failure) = 'object')
);
CREATE INDEX pipeline_job_ready_idx ON pipeline_job (run_after) WHERE status IN ('queued', 'running');

-- A stage's output, stored before the next stage starts, addressed by the hash of everything that
-- determined it. A rerun with the same inputs reuses it (decision 0009). Long stages also store one
-- row per window, so a failure loses one window.
CREATE TABLE stage_output (
  tenant_id         uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  source_version_id uuid NOT NULL,
  stage             text NOT NULL,
  input_hash        text NOT NULL,
  output            jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stage_output_pkey PRIMARY KEY (tenant_id, campaign_id, source_version_id, stage, input_hash),
  CONSTRAINT stage_output_tenant_id_campaign_id_source_version_id_fkey
    FOREIGN KEY (tenant_id, campaign_id, source_version_id)
    REFERENCES source_version (tenant_id, campaign_id, id) ON DELETE CASCADE,
  CONSTRAINT stage_output_stage_check CHECK (stage ~ '^[a-z][a-z_]*$'),
  CONSTRAINT stage_output_input_hash_check CHECK (input_hash ~ '^sha256:[0-9a-f]{64}$')
);

-- One row per model call (INF-05): cost in the backend's own unit, its estimate, duration and
-- attempts, the template, and the exact prompt sent (TPL-04). Failed calls are recorded too.
CREATE TABLE model_call (
  tenant_id        uuid NOT NULL,
  campaign_id      uuid NOT NULL,
  id               uuid NOT NULL DEFAULT uuidv7(),
  run_id           uuid NOT NULL,
  stage            text NOT NULL,
  backend          text NOT NULL,
  model            text NOT NULL,
  cost_unit        text NOT NULL,
  estimate         double precision NOT NULL,
  cost             double precision NOT NULL,
  duration_ms      double precision NOT NULL,
  attempts         integer NOT NULL,
  input_tokens     integer,
  output_tokens    integer,
  template_id      text,
  template_version text,
  prompt           jsonb,
  failed           boolean NOT NULL DEFAULT false,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_call_pkey PRIMARY KEY (tenant_id, campaign_id, id),
  CONSTRAINT model_call_tenant_id_campaign_id_run_id_fkey
    FOREIGN KEY (tenant_id, campaign_id, run_id) REFERENCES pipeline_run (tenant_id, campaign_id, id) ON DELETE CASCADE,
  CONSTRAINT model_call_cost_unit_check CHECK (cost_unit IN ('usd', 'tokens', 'seconds')),
  CONSTRAINT model_call_attempts_check CHECK (attempts >= 0),
  CONSTRAINT model_call_prompt_check CHECK (jsonb_typeof(prompt) = 'array')
);
CREATE INDEX model_call_run_idx ON model_call (tenant_id, campaign_id, run_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pipeline_run', 'pipeline_job', 'stage_output', 'model_call'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY read ON %I FOR SELECT USING (audience_writes(tenant_id, campaign_id))', t);
    EXECUTE format('CREATE POLICY gm_insert ON %I FOR INSERT WITH CHECK (audience_writes(tenant_id, campaign_id))', t);
    EXECUTE format('CREATE POLICY gm_update ON %I FOR UPDATE USING (audience_writes(tenant_id, campaign_id)) '
                   'WITH CHECK (audience_writes(tenant_id, campaign_id))', t);
    EXECUTE format('CREATE POLICY gm_delete ON %I FOR DELETE USING (audience_writes(tenant_id, campaign_id))', t);
  END LOOP;
END $$;

-- Claims the next runnable job of any campaign for a worker (decision 0009), and returns only its
-- address; the worker then reads and writes the campaign as its GM. A job is runnable when it is
-- queued and due, or running with an expired lease (its worker died), its run is running, and its
-- slot has a free place under the limits the worker passes. Slots are named by the worker that
-- queues a job, as "llm:<backend>", so every worker of a deployment shares one inference
-- configuration; limits look like {"llm:local": 1}. A slot with no limit given has one place.
-- Claims are serialised, so two workers cannot both take a slot's last place.
--
-- A job whose lease expired after its last allowed attempt is not handed out again: its worker
-- died running it, perhaps because of it, so it and its run are marked failed. A job left running
-- in a cancelled run is ended once its lease expires. Limits are whole numbers below 10^9.
CREATE FUNCTION pipeline_claim_job(p_worker text, p_lease interval, p_limits jsonb, p_max_attempts integer)
RETURNS TABLE (tenant_id uuid, campaign_id uuid, job_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'jobs must be claimed under READ COMMITTED, not %', current_setting('transaction_isolation');
  END IF;
  IF p_lease IS NULL OR p_lease <= interval '0' OR p_max_attempts IS NULL OR p_max_attempts < 1
     OR jsonb_typeof(p_limits) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_each(p_limits) l
                WHERE jsonb_typeof(l.value) <> 'number' OR l.value::text !~ '^[0-9]{1,9}$') THEN
    RAISE EXCEPTION 'invalid lease, attempts or limits';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('skaldryne.pipeline_claim_job', 0));
  -- Jobs whose worker's lease ran out: in a cancelled run they end with it; on their last attempt
  -- they fail, and so does their run. Their runs are locked before the jobs, as everywhere else.
  PERFORM 1 FROM public.pipeline_run r
  WHERE EXISTS (SELECT 1 FROM public.pipeline_job d
                WHERE d.tenant_id = r.tenant_id AND d.campaign_id = r.campaign_id AND d.run_id = r.id
                  AND d.status = 'running' AND d.lease_until <= now()
                  AND (r.status = 'cancelled' OR d.attempts >= p_max_attempts))
  ORDER BY r.tenant_id, r.campaign_id, r.id
  FOR UPDATE OF r;
  UPDATE public.pipeline_job d
  SET status = 'cancelled', lease_until = NULL, finished_at = now()
  FROM public.pipeline_run r
  WHERE r.tenant_id = d.tenant_id AND r.campaign_id = d.campaign_id AND r.id = d.run_id
    AND r.status = 'cancelled' AND d.status = 'running' AND d.lease_until <= now();
  WITH dead AS (
    UPDATE public.pipeline_job d
    SET status = 'failed', lease_until = NULL, finished_at = now(),
        failure = jsonb_build_object('kind', 'worker_lost', 'retryable', false, 'backend', NULL,
                                     'hint', 'The worker stopped while running this stage on its last attempt.')
    WHERE d.status = 'running' AND d.lease_until <= now() AND d.attempts >= p_max_attempts
    RETURNING d.tenant_id, d.campaign_id, d.run_id
  )
  UPDATE public.pipeline_run r SET status = 'failed'
  FROM dead
  WHERE r.tenant_id = dead.tenant_id AND r.campaign_id = dead.campaign_id AND r.id = dead.run_id
    AND r.status IN ('running', 'paused');
  RETURN QUERY
  WITH busy AS (
    SELECT b.slot, count(*) AS n
    FROM public.pipeline_job b
    WHERE b.status = 'running' AND b.lease_until > now() AND b.slot IS NOT NULL
    GROUP BY b.slot
  ), candidate AS (
    SELECT j.tenant_id, j.campaign_id, j.id
    FROM public.pipeline_job j
    JOIN public.pipeline_run r
      ON r.tenant_id = j.tenant_id AND r.campaign_id = j.campaign_id AND r.id = j.run_id
    WHERE r.status = 'running'
      AND ((j.status = 'queued' AND j.run_after <= now()) OR (j.status = 'running' AND j.lease_until <= now()))
      AND (j.slot IS NULL OR coalesce((SELECT busy.n FROM busy WHERE busy.slot = j.slot), 0)
                             < coalesce((p_limits ->> j.slot)::integer, 1))
    ORDER BY j.run_after, j.created_at
    LIMIT 1
    FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE public.pipeline_job j
  SET status = 'running', attempts = j.attempts + 1, lease_until = now() + p_lease, worker = p_worker
  FROM candidate c
  WHERE j.tenant_id = c.tenant_id AND j.campaign_id = c.campaign_id AND j.id = c.id
  RETURNING j.tenant_id, j.campaign_id, j.id;
END $$;
REVOKE ALL ON FUNCTION pipeline_claim_job(text, interval, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pipeline_claim_job(text, interval, jsonb, integer) TO skaldryne_app;

GRANT SELECT, INSERT, UPDATE ON pipeline_run, pipeline_job TO skaldryne_app;
GRANT SELECT, INSERT ON stage_output, model_call TO skaldryne_app;
GRANT SELECT ON pipeline_run, pipeline_job, stage_output, model_call TO skaldryne_redact;
GRANT DELETE ON stage_output TO skaldryne_redact;
GRANT UPDATE (prompt) ON model_call TO skaldryne_redact;
