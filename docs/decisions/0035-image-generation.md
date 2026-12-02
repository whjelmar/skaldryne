# 0035 — Core ships no image generation; a plugin may add it, labelled and off by default

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 12 · **Serves:** `INF-01`, `INT-11`, `SHARE-05`, `OUT-14`

## Context

Part of the tabletop audience rejects AI-generated art, and at least one competing tool advertises that it will never use it. `INF-01`, a Phase 0 requirement, lists an image-generation backend among the swappable providers, and trading cards (`SHARE-05`) and visual evidence in outputs (`OUT-14`) carry art. [0008](0008-inference-backend-interface.md) notes that each later capability in `INF-01`, image generation among them, gets its own interface.

## Decision

- **Core ships no image generation.** Art in core comes from uploads, handouts, and keyframes from video.
- **Image generation is removed from `INF-01`.** Phase 0 builds no image-generation interface or adapter. The rest of [0008](0008-inference-backend-interface.md) is unchanged; its mention of image generation no longer has a requirement behind it.
- **A plugin may add image generation** under the plugin rules (`INT-11`). Its images:
  - are always labelled as generated, wherever they appear, including on cards, pages and exports;
  - are off by default per campaign, and the GM turns them on;
  - are never shown to a participant who has opted out of generated images.

## Consequences

- The project can say truthfully that Skaldryne ships no AI art.
- Phase 0 scope shrinks by one backend.
- `SHARE-05` and `OUT-14` work from uploaded art and keyframes. Trading cards without art fall back to a designed card without an image.
- Groups who want generated art can still have it through a plugin, under rules that protect those who don't.
- A per-participant opt-out means one page can look different to different people, which outputs must already handle for visibility.

## Alternatives considered

- **Keep image generation in core, off by default.** Rejected: the product could no longer say it ships no AI art, and Phase 0 would still build the backend.
- **Ban it entirely, including from plugins.** Rejected: it would forbid something some groups want, with no way for others to be harmed under the rules above.
