# skaldryne
Skaldryne is a source-available AI campaign companion that captures tabletop RPG sessions and transforms them into a living, searchable record of characters, places, events, relationships, and lore.

## Licensing

Skaldryne is **source-available** under the PolyForm Perimeter License 1.0.0.

You can use, study, modify, self-host, and distribute Skaldryne subject to the license terms. The license restricts using Skaldryne to provide a product that competes with the software.

Separate commercial licensing may be available for uses beyond the community license.

See [`LICENSE`](LICENSE) and [`LICENSING.md`](LICENSING.md) for details.

**Your campaign remains your campaign.** The Skaldryne software license does not transfer ownership of your campaign data to the project.

## Development

You need Node.js 24 (see [`.nvmrc`](.nvmrc)) and pnpm, at the version pinned in `package.json`.

```sh
pnpm install
node --run typecheck
node --run test
node --run build
```

Run scripts with `node --run`, not `pnpm run`: `pnpm run` fails when the repository is on a mapped network drive ([decision 0019](docs/decisions/0019-single-package-repository.md)). The repository is one package. Library directories are imported by name (`#record`, `#inference`, `#pipeline`, `#templates`), and development code runs directly under Node with `--conditions=development`.

### Database

The record lives in PostgreSQL with `pgvector` ([decision 0005](docs/decisions/0005-record-storage.md)). For development, Docker runs one on `127.0.0.1:55433`:

```sh
node --run db:up        # build and start the dev database (roles and extension included)
node --run db:migrate   # apply committed migrations
node --run test:db      # row-level security tests and the schema checks of decision 0018
```

Migrations are plain SQL in `db/migrations/`, managed by graphile-migrate ([decision 0018](docs/decisions/0018-database-tooling-after-follow-ups.md)). Write a change in `db/migrations/current.sql` (`node --run db:watch` reapplies it as you edit), then `node --run db:commit -- -m "what it does"`. A committed migration is never edited. Describe every change in `packages/record/src/schema.ts` as well: the database tests fail if the two differ.
