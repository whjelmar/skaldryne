# 0036 — An operator command runs the schema catalog comparison against a deployed database

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** a follow-up in [0018](0018-database-tooling-after-follow-ups.md) · **Serves:** `NFR-01`, `NFR-24`

## Context

[0018](0018-database-tooling-after-follow-ups.md) compares the migrated schema's catalog with the Drizzle schema in continuous integration. It left open whether to run that comparison against deployed databases too, which would catch an index or constraint changed outside the migrations, such as by hand during an incident.

## Decision

- **An operator command, `skaldryne doctor`,** runs the catalog comparison against the instance's database and reports any difference in plain words: what was expected, what was found, and which migration or manual step would fix it.
- **The upgrade step runs it too.** `migrate` ([0010](0010-deployment.md)) runs the comparison before applying migrations and stops with the report if the schema has drifted, so an upgrade never builds on a schema it does not expect.
- **It is not run on every start.** The existing schema-version check on start is enough for ordinary restarts.
- **It reads the catalog only**, as the migration role, and changes nothing.

## Consequences

- Drift is found where it happens, and before an upgrade could make it worse.
- An operator who changed the schema by hand cannot upgrade until the difference is fixed or explained, which is the point, but will sometimes be an obstacle during an incident.
- `doctor` is a natural home for other installation checks later (encrypted storage, certificate expiry, free space for `NFR-11`).

## Alternatives considered

- **Run it on every start.** Rejected: slower starts, for drift that only appears after someone changes the database by hand.
- **CI only.** Rejected: CI never sees a deployed database.
