# 0032 — Bundled game systems: system-agnostic, D&D 5e from SRD 5.2, and Pathfinder 2e from the ORC-licensed remaster

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 9 · **Serves:** `INT-08`, `MODEL-27`, `TPL-11`, `NFR-10`

## Context

`INT-08` keeps game-system behaviour in plugins, not in core. Which systems ship bundled sets what character sheets (`MODEL-27`), starter packs (`TPL-11`), encounters and coaching can do on the first day. Licensing decides what a bundled plugin may contain.

- **System Reference Document 5.2** for fifth-edition D&D is released under Creative Commons Attribution 4.0. Its only condition is the attribution statement it specifies. It does not licence trademarks.
- **The Pathfinder Second Edition remaster** rules are released under the ORC licence, which also excludes trademarks. Using the Pathfinder name is governed separately by Paizo's compatibility terms.

## Decision

Three game-system plugins ship bundled in 1d:

- **System-agnostic**, the default for any campaign whose system has no plugin.
- **D&D fifth edition, built only from SRD 5.2**, carrying its required attribution.
- **Pathfinder Second Edition, built only from the ORC-licensed remaster rules**, carrying the notices the ORC licence requires.

Rules for both licensed plugins:

- **They contain only material from the licensed source.** Content from the full books, which players will expect, belongs in a group's own data or in third-party plugins, never in the bundled ones.
- **They follow each licence's attribution rules**, and use the game names only as the publishers' terms allow. Where the terms are unclear, the plugin describes compatibility in plain words rather than using a trademark.
- **Each plugin's source and licence are listed** in the plugin and in the project's licence notices (`NFR-10`).

## Consequences

- The two largest d20 audiences are served on day one.
- **The project maintains two system plugins, not one**, in 1d: sheet schemas, extraction hints, terminology, starter packs, and tests for each. Both systems update their reference material, and each update is work.
- Players will notice what the SRD and the remaster's open rules leave out, and will ask for it. The answer is always the same: their own data, or a third-party plugin.
- Two different rule systems exercise the plugin interface from the start, which tests `INT-08` better than one would.

## Alternatives considered

- **System-agnostic and D&D 5e only, with Pathfinder 2e later.** Less to maintain in 1d, but Pathfinder players would wait.
- **System-agnostic only.** Rejected: sheets and coaching would have nothing concrete to show on day one.
- **Include content beyond the open licences.** Rejected: the project cannot license it.

## Follow-up

- Check the exact attribution text and trademark terms for both systems before the plugins ship.
