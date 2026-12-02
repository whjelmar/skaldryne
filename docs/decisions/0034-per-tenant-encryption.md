# 0034 — Encrypt all content per tenant, and search from an in-memory index built while the key is present

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 11 · **Changes, from Phase 2:** the search indexes in [0005](0005-record-storage.md) · **Serves:** `NFR-26`, `NFR-27`, `NFR-18`, `QRY-01`, `QRY-04`, `MODEL-13`

## Context

`NFR-26` (Phase 2) has the application encrypt content under keys that belong to its tenant, so that database administrators, backups, and other tenants see only ciphertext, and deleting a tenant's keys makes its content unreadable everywhere. `NFR-27` lets a customer on a managed service hold and revoke those keys.

The open question (§18.18) was how much to encrypt, because the server cannot search or embed encrypted text without decrypting it. [0005](0005-record-storage.md) keeps full-text search and `pgvector` embeddings in PostgreSQL beside the rows they describe, and [0007](0007-visibility-enforcement.md) runs search under the same row-level security as every other read. Both assume the database can read the text and the embeddings. Embeddings reveal content too, so leaving them in plain form would undo much of the protection.

## Decision

### What is encrypted

- **All campaign content is encrypted by the application under the tenant's key**, optionally under a per-campaign key: claims and their text, transcripts, evidence spans, documents, whispers, check-ins, voice profiles, media, embeddings, and backups.
- **What stays readable to the database** is what row-level security and the job queue need to work: identifiers, campaign and tenant membership, visibility levels, timestamps, foreign keys, job state, and sizes. The threat model lists this metadata explicitly (`NFR-18`).

### How search works

- **Each tenant's search index is built in memory from decrypted content, while the tenant's key is present.** It holds the full-text index and the vector index for that tenant's campaigns.
- **The database no longer holds plain-text search indexes or plain embeddings** for encrypted tenants. Embeddings are stored encrypted with the rows they describe, and are decrypted only to build the in-memory index.
- **The index proposes, row-level security decides.** A search returns candidate row ids from the index; the rows are then read through the visibility reader of [0007](0007-visibility-enforcement.md), which filters and decrypts. Nothing reaches the asker except through that reader.
- **The index is partitioned by visibility scope**, so that rankings and term statistics for an asker are computed only over rows that asker could read (`QRY-04`). A shared index filtered after ranking would let unreadable rows influence results.
- **The index never touches disk in plain form.** Its memory is excluded from swap and core dumps where the platform allows. A snapshot may be saved to speed up restarts, encrypted under the tenant's key.
- **When the key is removed or revoked**, the tenant's index is dropped from memory, and search, chat, and pipeline jobs for that tenant stop until the key is present again (`NFR-27`).

### Processing

- Pipeline jobs ([0009](0009-pipeline-execution.md)) decrypt what they need while the key is present and encrypt what they write. Jobs for a tenant whose key is absent wait.
- Content is still in plain form in memory while it is processed, and is sent to inference backends in plain form. `NFR-27` already states this limit.

## Consequences

This is the strongest of the options considered, and the most expensive. The costs are real and should be weighed before Phase 2 work starts.

- **Memory.** Every active tenant's index lives in RAM. Embeddings dominate: at 1,024 dimensions in 32-bit floats, 100,000 passages take about 400 MB before index overhead, and partitioning by visibility scope stores shared rows more than once. A multi-tenant server needs memory sized to its active tenants, and evicts idle ones.
- **Cold start.** After a restart or a key unlock, a tenant's search is unavailable until its index is rebuilt: every row decrypted and both indexes built again. For a large campaign that is minutes, not milliseconds. Encrypted snapshots shorten it but add their own code.
- **A second search implementation.** Full-text and vector search move out of PostgreSQL into the application, which means choosing and maintaining in-process libraries for both, and replacing 0005's rank fusion with our own. 0005's guarantee that search and records share one transaction is lost; the index can be momentarily behind the record, and must be updated as claims change.
- **More ways to leak.** The visibility partitioning above must be exactly right, and it is new code outside row-level security. The leak tests ([0002](0002-evaluation-fixture-sources.md), [0020](0020-quality-thresholds.md)) must cover it.
- **Scaling.** Several server processes each need the index, or one index service per tenant shard. Either is more to run than a database query.
- **What it does not protect.** The running servers and the inference backends still see plain content, and the metadata above stays readable. Protection is against database access, backups, and other tenants, not against whoever controls the running system.
- **Single-tenant self-hosting** would pay all of this for little gain, since the operator already holds the key. Whether it applies there is a follow-up.

## Alternatives considered

- **Encrypt media, files, voice profiles, whispers, check-ins and backups; keep searchable text in plain form behind row-level security.** Keeps 0005's search, at the cost of leaving claim text, transcripts and embeddings readable to anyone with database access.
- **Searchable encryption (blind indexes, encrypted keyword tokens).** Rejected: it supports exact matches at best, not ranked full-text or semantic search, and leaks access patterns.
- **Encrypt only per-campaign secrets.** Rejected: GM-private content is spread across claims, transcripts and documents, so there is no clean subset to pick.

## Follow-up

- Choose the in-memory full-text and vector libraries, and measure memory and rebuild time on reference-scale campaigns (`NFR-14`) before Phase 2 commits to dates.
- Decide whether this mode is on for single-tenant self-hosted installs, or only where tenants and customer-held keys exist.
- Design how the index is kept current as claims are written, corrected and redacted ([0006](0006-record-model.md)).
