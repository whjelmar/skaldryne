/**
 * Output schemas written in Zod 4 (decision 0037): one definition gives the TypeScript type, the
 * JSON Schema the backend enforces, and the validator the application always runs (0008, 0013).
 */
import { z } from "zod";
import type { OutputSchema } from "./capabilities.ts";
import type { JsonObject } from "./json.ts";

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Turns a Zod schema into the OutputSchema a LanguageModel takes. Fails at once if the schema has a
 * part JSON Schema cannot express, rather than at the first call.
 */
export function zodSchema<S extends z.ZodType>(name: string, schema: S): OutputSchema<z.output<S>> {
  if (!NAME.test(name)) throw new TypeError(`schema name "${name}" must be 1-64 letters, digits, _ or -`);
  const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as Record<
    string,
    unknown
  >;
  return {
    name,
    jsonSchema: jsonSchema as JsonObject,
    validate(value) {
      const result = schema.safeParse(value);
      if (result.success) return { ok: true, value: result.data };
      return { ok: false, issues: result.error.issues.map((issue) => `${formatPath(issue.path)}: ${issue.message}`) };
    },
  };
}

function formatPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  return path
    .map((key, i) => (typeof key === "number" ? `[${key}]` : `${i === 0 ? "" : "."}${String(key)}`))
    .join("");
}
