# 0024 — Raw audio and video are deleted seven days after review, and never later than thirty days after processing

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 5 · **Serves:** `CAP-07`, `CAP-03`, `CAP-22`, `NFR-03`, `OWN-09`

## Context

`CAP-07` makes **delete** the default for raw audio, and makes retaining a copy an explicit choice. It says "delete after successful processing" without saying how soon. Deleting the moment processing finishes is the most private, but it takes away the recording while the GM is still reviewing the session's claims, which is when re-listening to a moment matters most (`CAP-22`). Keeping it longer serves review and costs privacy. The same question applies to video.

## Decision

- **Under the delete setting, raw audio and video are deleted seven days after the session's review is accepted**, and in any case **no later than thirty days after processing**, whichever comes first.
- **The GM can delete sooner**, for one session or for all pending sessions.
- **The campaign can choose retain instead**, as `CAP-07` already allows.
- **The window is shown at campaign creation and on the consent screen** (`CAP-03`), so every participant knows the longest their voice and image are kept under the delete setting.
- **When review is not accepted in time**, the GM is notified three days before the thirty-day limit, and the media is deleted at the limit regardless.
- **Withdrawing consent overrides the window.** `CAP-03`'s path for prior material applies at once and does not wait for the window.
- **Transcripts are unaffected.** They are retained by default, as `CAP-07` says, because evidence resolves against them.

## Consequences

- The GM can re-listen to any moment while reviewing, and for a week after.
- No raw recording outlives thirty days under the default, which gives the consent screen a firm number to state.
- A GM who leaves review for more than a month loses playback for that session and keeps the transcript.
- `CAP-07`'s wording changes from "delete after successful processing" to the window above.
- Storage needs under the default are bounded by about a month of sessions, which helps `NFR-11`.

## Alternatives considered

- **Delete immediately after processing.** Most private, but it removes playback during review.
- **A fixed period after processing only, with no link to review.** Simpler, but either too short for slow reviewers or longer than needed for fast ones.
- **No upper limit while review is pending.** Rejected: an unreviewed session would keep its recording indefinitely under a setting called delete.
