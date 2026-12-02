# 0021 — Cite-then-check is always on, and the verifier may be a smaller model

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD §18.2 · **Serves:** `PIPE-02`, `PIPE-12`, `INF-01`, `INF-07`

## Context

`PIPE-02` adds a second pass that confirms each cited span supports its claim. That pass costs roughly as much model time again as extraction, and on a self-hosted install the operator pays for it (§18.2). The PRD left open whether it could be switched off. The argument against switching it off is that most installs would then ship the unchecked version, which `PIPE-02` treats as worse than having no audit trail.

Verification is a narrower task than extraction. Extraction reads a whole session and produces claims; verification reads one claim and one span and answers whether the span supports it. A smaller model may do the narrow task well.

## Decision

- **Cite-then-check cannot be switched off.** There is no configuration that commits claims without the verification pass.
- **The verifier is its own pipeline stage with its own backend setting** ([0008](0008-inference-backend-interface.md)). It defaults to the same language-model backend as extraction, and the operator can point it at a different, cheaper model.
- **Qualification measures the verifier on its own** (`INF-07`). The suite scores it on fixture claim–span pairs with known answers, so an operator can see whether a smaller model is good enough before using it.
- **The evaluation suite reports verifier accuracy** (`PIPE-12`): how often the verifier accepts a span that does not support its claim, and how often it rejects one that does. Both are gated by thresholds set under [0020](0020-quality-thresholds.md).

## Consequences

- §18.2 is closed: verification stays mandatory, and the cost is reduced by choice of model, not by removing the check.
- An operator on modest hardware can run a large model for extraction and a small one for verification. On the reference machine ([0003](0003-local-reference-hardware.md)) the two models are scheduled one at a time on the shared GPU ([0009](0009-pipeline-execution.md)), so swapping between them adds load time.
- A verifier that accepts too readily would let bad citations through, so its false-accept rate is the score that matters most, and is the one the fixtures must cover well.

## Alternatives considered

- **Make verification optional.** Rejected for the reason in §18.2.
- **Verify only a sample of claims.** Rejected: an unverified claim looks the same as a verified one to the reader, so sampling gives the same false assurance as switching it off.
- **Keep one backend for both stages.** Rejected: it leaves the operator no way to reduce the cost.
