/**
 * Connection settings for database tests. Values already in the environment win (CI sets them);
 * otherwise they come from db/dev/dev.env, the local development database.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const devEnv = fileURLToPath(new URL("../dev/dev.env", import.meta.url));

function required(name: string): string {
  if (process.env[name] === undefined && existsSync(devEnv)) process.loadEnvFile(devEnv);
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set. Start the dev database with \`node --run db:up\`, or set it.`);
  }
  return value;
}

/** Database tests run against their own database, created fresh by the global setup. */
export const TEST_DATABASE = "skaldryne_test";

function onTestDatabase(url: string): string {
  const u = new URL(url);
  u.pathname = `/${TEST_DATABASE}`;
  return u.toString();
}

export function testEnv() {
  const migrate = required("DATABASE_URL");
  return {
    root: required("ROOT_DATABASE_URL"),
    migrate: onTestDatabase(migrate),
    migrateRole: decodeURIComponent(new URL(migrate).username),
    app: onTestDatabase(required("SKALDRYNE_APP_DATABASE_URL")),
    redact: onTestDatabase(required("SKALDRYNE_REDACT_DATABASE_URL")),
  };
}
