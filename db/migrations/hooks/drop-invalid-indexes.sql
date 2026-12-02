-- beforeAllMigrations hook (decision 0018): drop every invalid index in schema public. An invalid
-- index is what a killed CREATE INDEX CONCURRENTLY leaves behind; dropping it lets the migration's
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS build it again instead of skipping it.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT i.indexrelid::regclass AS idx
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE NOT i.indisvalid AND n.nspname = 'public' LOOP
    EXECUTE 'DROP INDEX ' || r.idx;
  END LOOP;
END $$;
