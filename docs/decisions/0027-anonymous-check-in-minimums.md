# 0027 — Anonymous check-ins need four players present and three answers

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 7 · **Serves:** `SAFE-09`

## Context

`SAFE-09` lets participants answer a short check-in after each session, anonymously if the campaign allows it, and requires that an anonymous answer cannot be attributed by anyone, including the operator. At a small table the promise is hollow: with three players, an answer that arrives first, or reads like one person's writing, points to its author.

## Decision

- **Anonymous check-ins are offered only when at least four players were present** at the session, not counting GMs.
- **Answers are held until at least three have arrived**, then delivered to the GM together, in random order, without timestamps.
- **If fewer than three anonymous answers arrive before the check-in closes**, they are discarded unread, and the GM is told only that too few people answered for anonymity to hold.
- **Anonymous answers are stored without a link to their author**, so neither the GM nor the operator can recover it from the database.
- **Participants are told, beside the answer box,** that free text can still be recognised by its style.
- **A smaller table gets named check-ins only**, and the check-in says why.

## Consequences

- Anonymity means something when it is offered.
- A table of three loses anonymous check-ins entirely. That is the price of not promising something the product cannot keep.
- Some answers will be discarded when too few people respond. That loses feedback, and it is the only way to keep the promise to the person who did answer.
- `SAFE-09`'s wording gains these rules.

## Alternatives considered

- **Three players present.** Rejected: at three, timing and style give the author away too easily.
- **Release answers as they arrive.** Rejected: arrival order attributes them.
- **Release held answers when the check-in closes, however few.** Rejected: one or two answers at a small table are attributable.
