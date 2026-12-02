# 0033 — No managed hosting for now; revisit after Phase 1 against stated criteria

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 10 · **Serves:** `NFR-16`, `NFR-27`

## Context

The licence ([LICENSING.md](../../LICENSING.md)) reserves competing hosted services to commercial terms. `NFR-16` builds tenant boundaries from the start whether or not anyone hosts. So nothing in Phase 0 or Phase 1 depends on whether the project offers managed hosting, and deciding now would be deciding without evidence.

## Decision

- **The project does not offer managed hosting now**, and plans for none.
- **The question is revisited after Phase 1**, in a new record, against these criteria:
  - the self-hosted product is stable: releases upgrade cleanly and the open defect rate is low;
  - people are asking for hosting, in numbers that suggest it would be used;
  - someone is willing to be on call for it.
- **`NFR-16` stays in force.** Tenant boundaries, per-tenant encryption ([0034](0034-per-tenant-encryption.md)), and customer-held keys (`NFR-27`) are built as specified, so a later yes does not need a redesign.

## Consequences

- No hosting work, cost, or on-call duty in Phases 0 and 1.
- The commercial-licence question stays open until the revisit.
- Some hosting-only concerns (object storage, [0030](0030-media-storage.md); multi-machine deployment, [0010](0010-deployment.md)) stay deferred with it.

## Alternatives considered

- **Commit to hosting now.** Rejected: no evidence of demand, and no one to run it.
- **Rule hosting out.** Rejected: it would close an option that the tenant work keeps open at little extra cost.
