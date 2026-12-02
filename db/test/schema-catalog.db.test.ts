/**
 * Schema check (decision 0018): every Drizzle table definition matches what the migrations create.
 * A difference means the migrations and packages/record/src/schema.ts have drifted apart.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../packages/record/src/schema.ts";
import { catalogFacts, diffFacts } from "./catalog.ts";
import { drizzleFacts } from "./drizzle-facts.ts";
import { testEnv } from "./env.ts";

const client = new pg.Client({ connectionString: testEnv().migrate });
beforeAll(() => client.connect());
afterAll(() => client.end());

describe("Drizzle schema against the migrated catalog", () => {
  it("declares exactly what the migrations create", async () => {
    const drift = diffFacts(await catalogFacts(client), drizzleFacts(schema));
    // "<" lines exist only in the migrated database; ">" lines only in the Drizzle schema.
    expect(drift).toEqual([]);
  });
});
