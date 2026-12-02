# Decision Records

Each file here records one decision: what was decided, why, what else was considered, and what it costs. The [PRD](../../PRD.md) says what Skaldryne must do. These records say how, and which product questions the PRD left open have been answered.

## How a record works

- **One decision per file**, numbered in the order it was written: `NNNN-short-title.md`. Numbers are never reused.
- **Status** is one of:
  - **Open:** the options and a recommendation are written up, but no one has decided.
  - **Proposed:** written and waiting for a maintainer's approval.
  - **Accepted:** approved; the work follows it.
  - **Superseded by NNNN:** replaced by a later record, and kept for history.
  - **Rejected:** considered and declined, and kept so the question is not reopened without new information.
- **A record is not edited once accepted**, except to change its status. Changing a decision means writing a new record that supersedes it.
- **Every record links the requirements it serves** by ID, and names the PRD open decision it answers, if any (PRD §18).
- **Sections:** Context, Decision, Consequences, and Alternatives considered. Add a Follow-up section when the decision leaves work or a later decision behind it.

## Index

| # | Decision | Status | Answers | Needed by |
| --- | --- | --- | --- | --- |
| [0001](0001-default-inference-configuration.md) | Local models by default, with setup suggesting a hosted provider on weak hardware | Accepted | Open decision 1 | 0a |
| [0002](0002-evaluation-fixture-sources.md) | Evaluation fixtures come from five sources, reported separately | Accepted | Open decision 3 | 0a |
| [0003](0003-local-reference-hardware.md) | One reference machine with a 16 GB GPU, and two unpromised profiles | Accepted | Open decision 4 | 0a |
| [0004](0004-language-runtime-and-repository.md) | TypeScript on Node.js, in one repository | Superseded by [0019](0019-single-package-repository.md) | — | 0a |
| [0005](0005-record-storage.md) | PostgreSQL holds the record, the search indexes, and the job queue | Accepted | — | 0a |
| [0006](0006-record-model.md) | Append-only claim versions, evidence anchored to stable source blocks, redaction as the one erasure | Accepted | — | 0a |
| [0007](0007-visibility-enforcement.md) | Row-level security on every read, and one reader that builds model context as the GM, one person, or the whole table | Accepted | — | 0a |
| [0008](0008-inference-backend-interface.md) | One interface per model capability, with our own adapters chosen per stage by configuration | Accepted | — | 0a |
| [0009](0009-pipeline-execution.md) | Sessions and documents run as chains of durable, resumable jobs on the database queue, limited per backend | Accepted | — | 0a |
| [0010](0010-deployment.md) | One-command container composition, with migrations as their own step and `local` and `external` model profiles | Accepted | — | 0a |
| [0011](0011-http-framework.md) | Hono on Node.js for the HTTP server | Accepted | — | 0a |
| [0012](0012-web-interface.md) | A React single-page app on Vite, served by the API server | Accepted | — | 0a |
| [0013](0013-local-language-model-server.md) | llama.cpp server as the bundled local model server | Accepted | — | 0a |
| [0014](0014-local-speech-server.md) | Our own speech server, on faster-whisper and pyannote | Accepted | — | 0a |
| [0017](0017-database-tooling.md) | Drizzle ORM for queries; graphile-migrate, with a hook that drops invalid indexes, for migrations | Superseded by [0018](0018-database-tooling-after-follow-ups.md) | — | 0a |
| [0018](0018-database-tooling-after-follow-ups.md) | Drizzle ORM for queries; graphile-migrate with `IF NOT EXISTS` index files and the invalid-index hook; two CI schema checks, with every index declared in the Drizzle schema | Accepted | — | 0a |
| [0019](0019-single-package-repository.md) | TypeScript on Node.js, in one repository and one package, with `#` subpath imports instead of workspaces | Accepted | — | 0a |
| [0037](0037-output-validation-library.md) | Zod 4 for output schemas and validation | Accepted | — | 0a |

## Not yet decided

These are needed later and are deliberately left open until then.

| Question | Needed by | Notes |
| --- | --- | --- |
| Quality thresholds and the backend qualification floor (PRD open decision 2) | 0a exit | Set from a baseline run on the fixtures of [0002](0002-evaluation-fixture-sources.md), not guessed in advance. |
| Authentication and single sign-on library | 0b | Needed for `SHARE-07`. |
| How TLS certificates are provided | 0b | Bundled reverse proxy with automatic certificates, operator-provided certificates, or both ([0010](0010-deployment.md)). |
| Default retention window for raw audio (PRD open decision 5) | 0b | |
| Object storage beyond the local disk | 1c | Video makes media storage large enough to matter (`NFR-11`). |
