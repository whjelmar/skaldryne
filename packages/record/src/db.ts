/**
 * Database access. Every read and write of campaign content runs inside withAudience, which sets
 * the audience at the start of the transaction; row-level security does the rest (decision 0007).
 */
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.ts";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Who a transaction reads as (decision 0007):
 * - the GM of the campaign, optionally while reviewing, the only read that sees proposals;
 * - one named person;
 * - the table: everyone with player access, which sees only what all of them may see.
 */
export type Audience =
  | { readonly kind: "gm"; readonly personId?: string; readonly reviewing?: boolean }
  | { readonly kind: "person"; readonly personId: string }
  | { readonly kind: "table" };

export interface CampaignScope {
  readonly tenantId: string;
  readonly campaignId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(name: string, value: string): string {
  if (!UUID.test(value)) throw new TypeError(`${name} must be a UUID`);
  return value;
}

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString });
}

export function createDb(pool: pg.Pool): Db {
  return drizzle({ client: pool, schema });
}

/** Runs fn in one transaction that reads and writes one campaign as the given audience. */
export async function withAudience<T>(
  db: Db,
  scope: CampaignScope,
  audience: Audience,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const tenantId = requireUuid("tenantId", scope.tenantId);
  const campaignId = requireUuid("campaignId", scope.campaignId);
  const personId = audience.kind === "table" ? "" : (audience.personId ?? "");
  if (personId !== "") requireUuid("personId", personId);
  const reviewing = audience.kind === "gm" && audience.reviewing === true ? "on" : "off";
  return db.transaction(async (tx) => {
    await tx.execute(sql`select
      set_config('skaldryne.tenant_id', ${tenantId}, true),
      set_config('skaldryne.campaign_id', ${campaignId}, true),
      set_config('skaldryne.audience', ${audience.kind}, true),
      set_config('skaldryne.person_id', ${personId}, true),
      set_config('skaldryne.reviewing', ${reviewing}, true)`);
    return fn(tx);
  });
}

async function tenantTransaction<T>(
  db: Db,
  tenantId: string,
  kind: "tenant_reader" | "tenant_admin",
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const id = requireUuid("tenantId", tenantId);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select
      set_config('skaldryne.tenant_id', ${id}, true),
      set_config('skaldryne.audience', ${kind}, true)`);
    return fn(tx);
  });
}

/**
 * Runs fn in one read-only transaction scoped to a tenant, with no campaign: for listing the
 * tenant's campaigns and people. Campaign content is invisible, and nothing can be written.
 */
export function withTenant<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return tenantTransaction(db, tenantId, "tenant_reader", fn);
}

/**
 * Runs fn in one transaction as the tenant's administrator, with no campaign: for creating and
 * renaming the tenant, its people and its campaigns. Use withTenant for anything that only reads.
 */
export function withTenantAdmin<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return tenantTransaction(db, tenantId, "tenant_admin", fn);
}
