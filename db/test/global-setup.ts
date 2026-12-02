/** Creates the test database from scratch and applies every committed migration to it. */
import { fileURLToPath } from "node:url";
import { migrate } from "graphile-migrate";
import pg from "pg";
import { TEST_DATABASE, testEnv } from "./env.ts";

export default async function setup(): Promise<void> {
  const env = testEnv();
  const root = new pg.Client({ connectionString: env.root });
  await root.connect();
  try {
    await root.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${TEST_DATABASE} OWNER ${pg.escapeIdentifier(env.migrateRole)}`);
  } finally {
    await root.end();
  }
  await migrate({
    connectionString: env.migrate,
    migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)),
    beforeAllMigrations: [{ _: "sql", file: "hooks/drop-invalid-indexes.sql" }],
  });
}
