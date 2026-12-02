# 0031 — An official plugin registry signed by the project, with manifest installs at the operator's own risk

**Status:** Accepted · **Date:** 2026-12-01 · **Answers:** PRD open decision 8 · **Serves:** `INT-11`, `INT-12`, `NFR-10`, `NFR-15`, `NFR-18`

## Context

`INT-11` gives plugins three trust levels (bundled, signed by a known publisher, and unsigned) and requires an explicit choice to install an unsigned one. The middle level needs someone to vouch for publishers. Foundry VTT, a tool much of the audience already knows, runs an official package listing that makes packages easy to find, and also lets users install any package from its manifest address at their own risk. That model is familiar and gives one clear place to look.

## Decision

### The registry

- **The project runs an official plugin registry.** Publishers submit plugins. The project reviews each submission against published criteria: declared permissions match what the plugin does (`INT-11`), its licence is compatible (`NFR-10`), it names its source, and it passes the plugin interface's conformance tests (`INT-12`).
- **The project signs every approved release** with the project's plugin-signing key. The public key ships with Skaldryne, so verification needs no network.
- **The registry offers discovery**: search, descriptions, declared permissions, and a recommended starting set for new installs.

### Trust levels

`INT-11`'s three levels become:

| Level | Meaning | Install |
| --- | --- | --- |
| Bundled | Ships with Skaldryne | Already present |
| Approved | Reviewed and signed by the project through the registry | Normal install; the permission grant still applies |
| Unsigned | Installed from a manifest address or a file, not reviewed | Allowed at the operator's own risk, after an explicit choice that names the risk |

- **Permission grants apply at every level.** Approval says the project reviewed the plugin. It does not grant scopes; the operator still grants them at install.
- **A signature that fails to verify** is treated as unsigned, and the operator is told why.

### No outbound traffic by default

- **Browsing the registry is an outbound connection**, so it is off until the operator turns it on (`NFR-15`).
- **Approved plugins can be installed offline** from a downloaded file, and the signature is checked against the bundled key.

### Revocation

- **The project can revoke an approved release** (for example, one found to be malicious). The revocation list is published with the registry and with each Skaldryne release. An install that checks the registry warns the operator about any revoked plugin it has installed.

## Consequences

- Operators have one trust anchor and one place to find plugins, and a familiar escape hatch for anything else.
- **The project takes on running the registry**: hosting, a review queue, the signing key and its protection, and revocation. Review needs people, and slow review will push publishers toward manifest installs.
- Approval is a judgement about a release at a point in time, not a guarantee. The registry must say so.
- `INT-11`'s middle trust level changes from "signed by a known publisher" to "approved and signed by the project".

## Alternatives considered

- **Publishers sign their own plugins (for example through Sigstore), with a curated index and no hosted registry.** Less for the project to run, but several trust anchors, and no review behind them.
- **No registry; the project signs only bundled plugins.** Rejected: nothing would sit between bundled and unsigned.
- **Registry only, with no manifest installs.** Rejected: it would make the project a gatekeeper for every plugin, and the audience expects the Foundry-style escape hatch.

## Follow-up

- Publish the review criteria and the review process before 1d.
- Decide where the registry is hosted and who holds the signing key, including how the key is rotated.
