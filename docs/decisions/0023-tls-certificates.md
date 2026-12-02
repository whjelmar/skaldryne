# 0023 — TLS through a bundled Caddy: automatic certificates by default, an operator's certificate, or an explicit own-proxy mode

**Status:** Accepted · **Date:** 2026-12-01 · **Serves:** `NFR-18`, `NFR-01`, `NFR-15`, `SHARE-07`

## Context

[0010](0010-deployment.md) keeps `server` on the local machine in 0a and left a follow-up: before players connect in 0b, `server` must be reachable only over TLS, and how certificates are provided was not decided. Operators differ. Some run Skaldryne on a machine with a public address and a domain. Some have a certificate from their organisation. Many home operators already run a reverse proxy or a tunnel (Traefik, Nginx Proxy Manager, Cloudflare Tunnel, Tailscale) and want Skaldryne behind it.

## Decision

The composition gains a `proxy` service running Caddy. It is the only service with a published port, in place of `server`. It has three modes, chosen at install and changeable in the configuration file.

| Mode | What Caddy does | When to use it |
| --- | --- | --- |
| `automatic` (default) | Obtains and renews certificates through ACME for the configured domain | A public domain that resolves to this machine |
| `provided` | Serves a certificate and key the operator puts in the secrets directory, and warns before it expires | An organisation's certificate, or an internal certificate authority |
| `own-proxy` | Not started. `server` listens on the private network only, in plain HTTP, for the operator's own proxy or tunnel | Traefik, Nginx Proxy Manager, Cloudflare Tunnel, Tailscale, or similar |

- **Plain HTTP is never served by accident.** `server` refuses to listen on anything but the composition's private network unless the mode is `own-proxy`. In `own-proxy`, the configuration must name the external `https://` address and the proxy addresses whose forwarded headers are trusted, or `server` does not start.
- **The external address is always `https://`.** Cookies are always marked secure, and links in messages and exports always use the external address.
- **Caddy redirects HTTP to HTTPS** in `automatic` and `provided` modes, and listens on port 80 only for that and for ACME.
- **No new outbound traffic beyond ACME.** In `automatic` mode, Caddy contacts the certificate authority, which is stated at install (`NFR-15`). The other modes make no outbound connection.

## Consequences

- An operator with a domain gets working TLS with no certificate handling.
- An operator behind a tunnel or their own proxy turns Caddy off in one setting, and gets a clear error instead of an exposed plain-HTTP port if they misconfigure it.
- `automatic` needs ports 80 or 443 reachable from the internet for the ACME challenge. Home operators without that use `own-proxy` (a tunnel needs no open ports) or `provided`.
- One more container in the composition, small and always on except in `own-proxy`.

## Alternatives considered

- **Operator-provided certificates only.** Rejected: most home operators would have to learn certificate tooling before their players could join.
- **Bundled proxy with automatic certificates only.** Rejected: it fights operators who already run a proxy or a tunnel.
- **TLS inside `server`, with no proxy.** Rejected: certificate renewal and the ACME challenge would become our code to maintain.
- **Traefik instead of Caddy.** Workable, but its configuration is larger for this one job.

## Follow-up

- Decide whether to ship a Caddy build with DNS-challenge modules for common DNS providers, for operators with a domain but no open ports.
- Decide what LAN-only installs without a domain should do: `provided` with an internal certificate authority, or Caddy's internal certificates with documented browser trust steps.
