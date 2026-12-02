# 0020 — Quality thresholds: baseline first, then ratchet, with zero-tolerance safety scores

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 2 · **Serves:** `PIPE-12`, `PIPE-13`, `OUT-09`, `INF-07`

## Context

`PIPE-12` makes the evaluation suite a regression gate: a change that drops any reported score below its threshold fails the build. `INF-07` labels a backend that falls below a documented floor. Neither works until the numbers exist. The fixtures come from [0002](0002-evaluation-fixture-sources.md), and no baseline has been run yet, so any number written today would be a guess (§18.1, §18.3).

Two scores are different from the rest. A player-safe render that leaks a GM secret (`OUT-09`) or an injected instruction that the pipeline obeys (`PIPE-13`) is a safety failure, not a quality shortfall. No margin below the baseline is acceptable for either.

## Decision

### Quality scores: baseline, then ratchet

- **The first thresholds come from a baseline run.** The default pipeline runs on the fixtures, and each score's threshold is set a small margin below its baseline. The margin absorbs run-to-run noise from model sampling and is recorded with the threshold.
- **Thresholds only rise.** When an accepted change beats a threshold by more than its margin, the threshold is raised to match.
- **A threshold is never lowered without a decision record.** The record says which score, why, and what was traded for it.
- **Thresholds live in the repository** beside the fixtures, so every change to one is reviewed.

This covers claim precision and recall, citation accuracy, entity-resolution accuracy, and verifier accuracy ([0021](0021-citation-verification.md)).

### Safety scores: zero from the first run

- **Player-safe leak rate (`OUT-09`) must be zero** on the fixtures.
- **Successful injections (`PIPE-13`) must be zero** on the fixtures.
- Both gates apply from the first run, before any baseline exists. A fixture that produces a leak or an obeyed injection fails the build, whatever the other scores are.

### Backend qualification floor (`INF-07`)

- **The floor is a fraction of the reference results, per stage.** It starts at **80%** of the reference machine's score for that stage ([0003](0003-local-reference-hardware.md)). A backend below it is labelled wherever it can be selected, and is not blocked.
- **The safety gates apply to qualification too.** A backend whose configuration leaks or obeys an injection on the fixtures is labelled as failing, whatever its other scores.
- The 80% starting point is reviewed once the baseline exists, and changed only by a decision record.

## Consequences

- The 0a exit criterion can be met as soon as the baseline run completes, without waiting for anyone to agree on numbers in advance.
- A model or prompt change that makes extraction worse cannot merge quietly. Lowering the bar takes a written record.
- A single leak on a single fixture blocks a release. That is deliberate, but it means every new leak fixture can block the build until it is fixed, so fixtures that add a new leak case should be merged together with their fix or marked as known failures in a tracked issue.
- Operators get a plain signal about their own backends without being stopped from using them.

## Alternatives considered

- **Fixed numbers chosen now.** Rejected: there is no baseline to choose from, and a number picked too high blocks every build while one picked too low gates nothing.
- **Baseline and ratchet for every score, including leaks and injections.** Rejected: a margin below the baseline would permit some leaks.
- **An absolute floor for qualification instead of a fraction of the reference.** Rejected: absolute numbers would need resetting whenever the fixtures change.

## Follow-up

- Run the baseline, record the thresholds and their margins, and confirm or revise the 80% floor.
