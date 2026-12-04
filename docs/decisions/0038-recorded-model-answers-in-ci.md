# 0038 — CI scores the evaluation suite on recorded model answers

**Status:** Accepted · **Date:** 2026-12-02 · **Serves:** `PIPE-12`, `PIPE-13`, `OUT-09`, `INF-07`

## Context

`PIPE-12` makes the evaluation suite a regression gate in continuous integration, and [0020](0020-quality-thresholds.md) sets its thresholds from a baseline run of the default pipeline. The default pipeline uses local models ([0001](0001-default-inference-configuration.md), [0013](0013-local-language-model-server.md)) sized for the reference machine ([0003](0003-local-reference-hardware.md)). A CI runner has no GPU and no model.

The suite still has to fail a change that makes extraction worse, and it has to do so for every pull request, including ones from forks, where secrets are not available.

## Decision

**CI replays recorded model answers. A change that alters any model request must come with new recordings, made against the default configuration.**

- **Recordings are keyed by the hash of the exact request:** template id and version, the full prompt, the output schema, and the model settings. Model calls are already addressed this way ([0009](0009-pipeline-execution.md)), so the key is the same input hash.
- **A request without a recording fails the run** and names the fixture and stage. It never falls through to a live call in CI.
- **Recordings live in the repository** beside the fixtures, so new recordings are reviewed with the change that needed them. Each recording names the backend, model, and quantisation that produced it.
- **A maintainer re-records** with `node --run eval -- --record` against the default configuration on reference-class hardware, and commits the result. Recording runs the live suite, so the new scores are visible before the recordings are committed.
- **A manual live workflow** may also run the suite against a configured backend, for checking drift. It does not gate merges.
- **Operators run the same suite live** against their own configuration (`INF-07`). Replay is only for CI.

Scoring, the leak gate, and the injection gate run in CI exactly as they would on a live run; only the source of the model's answers differs.

## Consequences

- CI is deterministic, free, and works for fork pull requests. Run-to-run noise from sampling appears only when recordings are refreshed, which is where 0020's margins absorb it.
- A template or prompt change cannot merge without someone running the live suite on the default configuration. That is the point, but it means such changes need a maintainer with a reference-class machine.
- Replay measures the model as it answered when recorded. A model or server upgrade with unchanged requests is not caught by CI; re-recording after an upgrade is part of the upgrade.
- Recordings add size to the repository. If they grow large they may move to a fetched download checked by hash, as 0002 allows for large fixtures.

## Alternatives considered

- **A live backend in CI, with a provider key as a repository secret.** Not chosen: it costs money on every run, scores vary between runs, it does not run for fork pull requests, and it measures a hosted model rather than the local default.
- **A small local model on the CI runner.** Not chosen: slow on a CPU runner, and it measures a model other than the default, so its thresholds would gate the wrong thing.

## Follow-up

- Define the recording file format with the fixture label format.
- Make the first recordings with the baseline run that sets the 0020 thresholds.
