-- Development and CI bootstrap, run once by the superuser when the dev database is created.
-- Install (decision 0010) does the same with generated passwords.
--
-- Three roles: the application role cannot bypass row-level security; the migration role owns
-- the schema; the redaction role is the only one allowed to delete from append-only tables.
CREATE ROLE skaldryne_migrate LOGIN PASSWORD 'dev-migrate' CREATEDB;
CREATE ROLE skaldryne_app LOGIN PASSWORD 'dev-app' NOBYPASSRLS;
CREATE ROLE skaldryne_redact LOGIN PASSWORD 'dev-redact' NOBYPASSRLS;

-- Every database the migration role creates (the main one, the shadow, test copies) starts from
-- template1, so the extension is created there once and inherited. pgvector needs a superuser.
\connect template1
CREATE EXTENSION IF NOT EXISTS vector;

\connect postgres
CREATE DATABASE skaldryne OWNER skaldryne_migrate;
