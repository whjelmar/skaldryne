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
| [0020](0020-quality-thresholds.md) | Quality thresholds: baseline first, then ratchet, with zero-tolerance safety scores | Accepted | Open decision 2 | 0a |
| [0021](0021-citation-verification.md) | Cite-then-check is always on, and the verifier may be a smaller model | Accepted | §18.2 | 0a |
| [0022](0022-authentication-library.md) | Better Auth for authentication and single sign-on, with our own tables as the source of truth for people | Accepted | — | 0b |
| [0023](0023-tls-certificates.md) | TLS through a bundled Caddy: automatic certificates by default, an operator's certificate, or an explicit own-proxy mode | Accepted | — | 0b |
| [0024](0024-raw-media-retention-window.md) | Raw audio and video are deleted seven days after review, and never later than thirty days after processing | Accepted | Open decision 5 | 0b |
| [0025](0025-recording-consent-guidance.md) | One plain explainer on recording consent, with guidance on minors | Accepted | §18.5 | 0b |
| [0026](0026-delivery-channels.md) | Discord, email and web push are bundled; SMS is a plugin; the next chat platform comes from beta feedback | Accepted | Open decision 6 | 1a |
| [0027](0027-anonymous-check-in-minimums.md) | Anonymous check-ins need four players present and three answers | Accepted | Open decision 7 | 1a |
| [0028](0028-published-material-on-public-pages.md) | Published material stays off public pages as quotation, and appears only as paraphrase | Accepted | §18.6 | 1b |
| [0029](0029-public-pages-from-third-party-media.md) | Public pages are off by default for campaigns built from someone else's media | Accepted | §18.10 | 1b |
| [0030](0030-media-storage.md) | Media stays on the local disk; operators who need more mount a larger volume | Accepted | — | 1c |
| [0031](0031-plugin-registry-and-signing.md) | An official plugin registry signed by the project, with manifest installs at the operator's own risk | Accepted | Open decision 8 | 1d |
| [0032](0032-bundled-game-systems.md) | Bundled game systems: system-agnostic, D&D 5e from SRD 5.2, and Pathfinder 2e from the ORC-licensed remaster | Accepted | Open decision 9 | 1d |
| [0033](0033-managed-hosting.md) | No managed hosting for now; revisit after Phase 1 against stated criteria | Accepted | Open decision 10 | Phase 2 |
| [0034](0034-per-tenant-encryption.md) | Encrypt all content per tenant, and search from an in-memory index built while the key is present | Accepted | Open decision 11 | Phase 2 |
| [0035](0035-image-generation.md) | Core ships no image generation; a plugin may add it, labelled and off by default | Accepted | Open decision 12 | Phase 2 |
| [0036](0036-schema-check-command.md) | An operator command runs the schema catalog comparison against a deployed database | Accepted | — | — |
| [0037](0037-output-validation-library.md) | Zod 4 for output schemas and validation | Accepted | — | 0a |
| [0038](0038-recorded-model-answers-in-ci.md) | CI scores the evaluation suite on recorded model answers | Accepted | — | 0a |

## Not yet decided

Every question that was listed here is now answered: quality thresholds by [0020](0020-quality-thresholds.md), authentication by [0022](0022-authentication-library.md), TLS certificates by [0023](0023-tls-certificates.md), the raw-media retention window by [0024](0024-raw-media-retention-window.md), and media storage by [0030](0030-media-storage.md). Open follow-ups are listed in the records that raised them.
