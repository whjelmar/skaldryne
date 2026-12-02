# 0025 — One plain explainer on recording consent, with guidance on minors

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD §18.5 · **Serves:** `CAP-03`, `NFR-03`

## Context

Recording law differs between places. Some require one party to a conversation to consent; others require everyone. `CAP-03` already asks every participant for explicit, revocable consent, which meets the strictest common rule. The open question in §18.5 was how far the documentation should go toward guidance for particular jurisdictions without claiming to give legal advice.

## Decision

- **The documentation includes one plain explainer on recording consent.** It covers:
  - what one-party and all-party consent mean;
  - that Skaldryne asks every participant regardless (`CAP-03`), so its default already meets the stricter rule;
  - what Skaldryne cannot cover: people overheard who never joined the campaign (a housemate, a café table), and minors;
  - a plain statement that it is not legal advice.
- **It includes guidance on minors at the table**, the case most likely to matter: who gives consent for a minor, that the campaign should be marked as including minors, and what that changes.
- **The consent screen links to the explainer.**
- **Stretch goal:** per-jurisdiction tables. They are written only if someone can keep them accurate, each is dated, and each carries the same not-legal-advice statement.

## Consequences

- §18.5 is closed.
- Operators get one page they can read in a few minutes, and the product makes no claim it cannot stand behind.
- The explainer needs a review whenever `CAP-03` or the minors handling changes.
- Per-jurisdiction tables, if they are written, become a maintenance commitment, which is why they are a stretch goal.

## Alternatives considered

- **No guidance beyond "check your local law".** Rejected: it leaves operators with nothing, and misses the minors case entirely.
- **Per-jurisdiction tables as the main content.** Rejected as the baseline: laws change and the project has no one to keep them current, and detailed tables read as legal advice.
