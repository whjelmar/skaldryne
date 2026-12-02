import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const libraries = ["#record", "#inference", "#templates", "#pipeline"] as const;

// Importing the libraries loads their dependencies, which takes several seconds when node_modules
// sits on a network share (decision 0019).
describe("repository layout", { timeout: 60_000 }, () => {
  it.each(libraries)("resolves %s from source", async (name) => {
    await expect(import(name)).resolves.toBeDefined();
  });

  // Decision 0004: development code runs directly under Node's type stripping.
  it("runs TypeScript sources under plain Node, with no build step", async () => {
    const { stderr } = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=development",
        "--input-type=module",
        "--eval",
        libraries.map((name) => `await import(${JSON.stringify(name)});`).join("\n"),
      ],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)) },
    );
    expect(stderr).toBe("");
  });
});
