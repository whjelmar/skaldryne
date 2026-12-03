import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["{packages,apps}/*/src/**/*.test.ts", "eval/src/**/*.test.ts"],
          exclude: ["**/*.db.test.ts"],
        },
      },
      {
        // Needs PostgreSQL: `node --run db:up` locally, a service container in CI.
        test: {
          name: "db",
          include: ["{packages,apps}/*/src/**/*.db.test.ts", "eval/src/**/*.db.test.ts", "db/test/**/*.db.test.ts"],
          globalSetup: ["db/test/global-setup.ts"],
          fileParallelism: false,
        },
      },
    ],
  },
});
