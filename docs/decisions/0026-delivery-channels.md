# 0026 — Discord, email and web push are bundled; SMS is a plugin; the next chat platform comes from beta feedback

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 6 · **Serves:** `MSG-02`, `INT-10`, `NFR-15`

## Context

`MSG-02` lets each person choose where messages reach them: by default a direct message on the campaign's chat platform, with other channels through delivery plugins. `INT-10` makes Discord the first chat platform and leaves the next one open. §18.16 notes that SMS costs money per message and needs recipient consent under messaging rules in many places, and that every chat platform is ongoing maintenance.

## Decision

### Bundled with core

- **Discord**, through the integration in `INT-10`.
- **Email**, sent through an SMTP server the operator configures. Skaldryne runs no mail server of its own.
- **Web push**, from the web interface, with no third-party account needed by the operator.

### As a plugin

- **SMS** ships as a first-party delivery plugin that the operator installs and configures with their own provider account. It owns its consent and opt-out handling (§18.16).

### The next chat platform

- **Chosen from feedback.** During the 1a beta, groups that don't use Discord are asked what they use, and the most common answer is built next as a plugin.

### Defaults

- No channel makes an outbound connection until the operator configures it (`NFR-15`).
- Each person's choice is per campaign, and a person with no working channel sees messages in the web interface.

## Consequences

- Every campaign has at least two channels that cost nothing per message: email (given an SMTP server) and web push.
- SMS costs and compliance stay with the operator who chooses to enable it.
- The plugin interface for delivery is exercised by the SMS plugin in 1a, but the interface for a second chat platform is not tested until that platform is chosen.

## Alternatives considered

- **Discord only, everything else as plugins.** Rejected: groups not on Discord would have no channel without installing something.
- **SMS bundled with core.** Rejected: per-message cost and consent rules belong with the operator who opts in.
- **Pick the second chat platform now (Matrix, Slack, Telegram).** Rejected: a guess, where beta feedback can give a real answer.
