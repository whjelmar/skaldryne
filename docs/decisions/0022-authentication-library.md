# 0022 — Better Auth for authentication and single sign-on, with our own tables as the source of truth for people

**Status:** Accepted · **Date:** 2026-12-01 · **Serves:** `SHARE-07`, `NFR-16`, `NFR-18`, `MODEL-32`

## Context

Players join in 0b. `SHARE-07` needs local accounts, single sign-on through a provider the operator configures, invite links, and read-only guests without accounts. Each person's identity then links their chat account, voice profile, characters, and delivery preferences. `NFR-16` asks that the same code can serve many tenants later.

The stack is Hono on Node.js ([0011](0011-http-framework.md)), a React single-page app ([0012](0012-web-interface.md)), and PostgreSQL ([0005](0005-record-storage.md)) with Drizzle ORM and graphile-migrate ([0018](0018-database-tooling-after-follow-ups.md)). Every read goes through row-level security as a role that cannot bypass it ([0007](0007-visibility-enforcement.md)).

Checked on 2026-12-01: `better-auth` is at 1.7.29 on npm, under the MIT licence, with `@better-auth/sso` at the same version. Version 1.7 changed the SSO, SAML and account-identity storage and needed migration work from 1.6, so the library is still moving.

## Decision

### The library

- **Better Auth** handles sign-in, sessions, and account credentials. Its Drizzle adapter stores them in PostgreSQL, and it mounts as a Hono route.
- **Plugins used:** `@better-auth/sso` for OpenID Connect and SAML 2.0 single sign-on, passkeys, and two-factor authentication. The organization plugin is not used for campaigns or tenants; those stay in our own schema, where row-level security already governs them.
- **Pinned to one minor version**, upgraded deliberately with the upgrade tests in [0010](0010-deployment.md).

### Our tables stay the source of truth

- **People and identity links are ours.** The `person` table and its links (chat account, voice profile, characters, delivery preferences) are defined in our schema. Better Auth's user record carries the person's id and nothing the rest of the product reads.
- **Only one module talks to Better Auth.** It turns a request into a session and a person id. Nothing else imports the library or reads its tables.
- **Better Auth's tables go through our migrations.** Its schema generator is used to produce the table definitions, which are then committed as graphile-migrate migrations and declared in the Drizzle schema like every other table ([0018](0018-database-tooling-after-follow-ups.md)). Its own migrator is not run.
- **Invite links and guest access are ours.** An invite link is a signed, expiring token that our code issues and redeems. Read-only guests get a guest session from our code and have no Better Auth account.

### Row-level security

- **Authentication tables live in their own schema**, read and written only by a dedicated authentication role that the authentication module uses. The application role that serves campaign data cannot read them.
- **Looking up a session by its token** happens before anyone's identity is known, so it runs through one narrow function that returns a single session for a given token and nothing else.
- **Once a session is established**, account-management screens (linked sign-in methods, passkeys, active sessions) read through row-level security limited to the signed-in person's own rows.

### Exit path

If Better Auth has to be replaced, only the authentication module and the authentication schema change. Because people and their links are in our tables, a replacement library maps its users to existing person ids, and campaign data, visibility, and identity links are untouched. Passwords move with their hashes if the new library supports the same algorithm, and otherwise people reset them; single sign-on users sign in again through the same provider.

## Consequences

- 0b gets local accounts, OpenID Connect and SAML, passkeys and two-factor without us writing the security-sensitive parts.
- One more schema and one more database role to create at install, beside the three in [0010](0010-deployment.md).
- Running the library's schema through our own migrations means each Better Auth upgrade that changes its tables needs a migration written by hand. The pin and the upgrade tests catch it, but it is ongoing work, and 1.7 showed the tables do change.
- Keeping Better Auth away from campaign data means its organization and access-control features go unused.

## Alternatives considered

- **Auth.js.** Mature, but its Hono support is less direct, and it has no built-in SAML.
- **Lucia-style hand-written sessions with separate OIDC and SAML libraries.** Full control, but we would own password storage, passkeys, two-factor and SAML ourselves, which is the security-sensitive work a library should carry.
- **An external identity server (Keycloak, Authentik, Zitadel) as a required service.** Strong single sign-on, but a heavy extra service in a composition meant for a single home machine. Operators who already run one can still connect it through single sign-on.
- **Better Auth with its own tables as the source of truth for users.** Simpler at first, but it would tie identity links, consent and visibility to a library's schema that is still changing.

## Follow-up

- Confirm during implementation that session tokens can be stored as hashes rather than in plain form, and that the token lookup can be confined to the one function described above.
- Decide which sign-in methods first-run setup enables by default.
