/**
 * Schema check (decision 0018): build one database from the migrations and one from the Drizzle
 * schema with `drizzle-kit generate`, then compare their catalogs with one fixed query.
 *
 * Policies call the audience functions, which Drizzle cannot declare, so the migrated database's
 * own functions are copied into the Drizzle-built one first. Functions are not compared.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { catalogFacts, diffFacts } from "./catalog.ts";
import { TEST_DATABASE, testEnv } from "./env.ts";

const env = testEnv();
const repo = fileURLToPath(new URL("../..", import.meta.url));
const DRIZZLE_DATABASE = `${TEST_DATABASE}_drizzle`;
const drizzleUrl = (() => {
  const u = new URL(env.migrate);
  u.pathname = `/${DRIZZLE_DATABASE}`;
  return u.toString();
})();

let out = "";

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "skaldryne-drizzle-kit-"));
  await withClient(env.root, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${DRIZZLE_DATABASE} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${DRIZZLE_DATABASE} OWNER ${pg.escapeIdentifier(env.migrateRole)}`);
  });
}, 60_000);

afterAll(async () => {
  if (out !== "") await rm(out, { recursive: true, force: true });
  await withClient(env.root, (c) => c.query(`DROP DATABASE IF EXISTS ${DRIZZLE_DATABASE} WITH (FORCE)`));
});

describe("migrations against drizzle-kit generate", () => {
  it("produce the same catalog", async () => {
    const functions = await withClient(env.migrate, async (c) => {
      const { rows } = await c.query<{ def: string }>(`
        SELECT pg_get_functiondef(p.oid) AS def
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
        ORDER BY p.oid`);
      return rows.map((r) => r.def);
    });

    await promisify(execFile)(
      process.execPath,
      [
        join(repo, "node_modules", "drizzle-kit", "bin.cjs"),
        "generate",
        "--dialect=postgresql",
        "--schema=packages/record/src/schema.ts",
        `--out=${out}`,
        "--name=drizzle",
      ],
      { cwd: repo },
    );
    const files = (await readdir(out)).filter((f) => f.endsWith(".sql"));
    expect(files).toHaveLength(1);
    const generated = await readFile(join(out, files[0]!), "utf8");

    await withClient(drizzleUrl, async (c) => {
      // As pg_dump does: function bodies may refer to tables that do not exist yet.
      await c.query("SET check_function_bodies = off");
      for (const def of functions) await c.query(def);
      for (const statement of generated.split("--> statement-breakpoint")) {
        if (statement.trim() !== "") await c.query(statement);
      }
    });

    const migrated = await withClient(env.migrate, catalogFacts);
    const fromDrizzle = await withClient(drizzleUrl, catalogFacts);
    // "<" lines exist only in the migrated database; ">" lines only in the Drizzle-built one.
    expect(diffFacts(migrated, fromDrizzle)).toEqual([]);
  }, 120_000);
});
