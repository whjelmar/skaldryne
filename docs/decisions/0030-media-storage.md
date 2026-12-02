# 0030 — Media stays on the local disk; operators who need more mount a larger volume

**Status:** Accepted · **Date:** 2026-12-01 · **Serves:** `NFR-11`, `CAP-07`, `CAP-23`

## Context

[0010](0010-deployment.md) keeps media on a volume of its own. In 1c, video makes retained media large enough to matter (`NFR-11`). The question was whether Skaldryne should store media somewhere other than the local disk, such as an S3-compatible object store.

## Decision

- **Media is stored on the local media volume only.** Skaldryne adds no object-storage driver in 1c.
- **Operators who need more space mount a larger volume or a network share** at the media volume's location. The documentation describes how, and what a network share needs (enough throughput for video, and file locking that works).
- **`NFR-11` applies unchanged:** storage per hour is documented, and the operator is warned before a retention setting would exceed the space available.
- **Revisit when operators ask for it.** Feedback that local and mounted storage are not enough is the trigger for a new record.

## Consequences

- No new storage code, configuration, or failure modes in 1c.
- The default retention window ([0024](0024-raw-media-retention-window.md)) keeps media under the delete setting to about a month, which limits how much space most campaigns need.
- Campaigns that retain video for a long time will fill disks. The warning in `NFR-11` is the guard.
- Media reads and writes are kept behind one module, so adding another storage back end later changes that module and not its callers.
- Managed hosting (open decision 10, [0033](0033-managed-hosting.md)) would almost certainly need object storage, and would reopen this.

## Alternatives considered

- **A storage interface with local-disk and S3-compatible drivers in 1c.** More flexible, but code and testing for a need no operator has stated yet.
- **Bundle an object store (for example MinIO) in the composition.** Rejected: another heavy service for a single-machine install.
