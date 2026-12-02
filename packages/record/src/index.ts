/** The record model, its types, and all database access (decisions 0005, 0006, 0007). */
export * as schema from "./schema.ts";
export { createDb, createPool, withAudience, withTenant, withTenantAdmin } from "./db.ts";
export type { Audience, CampaignScope, Db, Tx } from "./db.ts";
