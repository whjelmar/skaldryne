import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ScriptedLanguageModel } from "./scripted.ts";
import { zodSchema } from "./zod.ts";

const npc = zodSchema(
  "npc",
  z.strictObject({
    name: z.string(),
    role: z.enum(["ally", "rival"]),
    hp: z.int().min(0),
    aliases: z.array(z.string()).default([]),
  }),
);

describe("zodSchema", () => {
  it("emits a JSON Schema the backend can enforce, without a dialect key", () => {
    expect(npc.name).toBe("npc");
    expect(npc.jsonSchema["$schema"]).toBeUndefined();
    expect(npc.jsonSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { role: { enum: ["ally", "rival"] }, hp: { type: "integer", minimum: 0 } },
    });
    // The input side: a field with a default may be omitted by the model.
    expect(npc.jsonSchema["required"]).toEqual(["name", "role", "hp"]);
  });

  it("validates and returns the parsed output, defaults applied", () => {
    expect(npc.validate({ name: "Brannoc", role: "ally", hp: 12 })).toEqual({
      ok: true,
      value: { name: "Brannoc", role: "ally", hp: 12, aliases: [] },
    });
  });

  it("reports issues as paths for the correction retry", () => {
    const result = npc.validate({ name: "Brannoc", role: "villain", hp: -1, aliases: ["x", 3] });
    expect(result.ok).toBe(false);
    const issues = result.ok ? [] : result.issues;
    expect(issues.some((i) => i.startsWith("role:"))).toBe(true);
    expect(issues.some((i) => i.startsWith("hp:"))).toBe(true);
    expect(issues.some((i) => i.startsWith("aliases[1]:"))).toBe(true);
    expect(npc.validate("nope")).toMatchObject({ ok: false, issues: [expect.stringMatching(/^\(root\):/)] });
  });

  it("refuses a schema name a chat-completions API would reject", () => {
    expect(() => zodSchema("has space", z.object({}))).toThrow("schema name");
  });

  it("refuses at once a schema JSON Schema cannot express", () => {
    expect(() => zodSchema("bad", z.object({ when: z.date() }))).toThrow();
  });

  it("drives the validation retry of a language model", async () => {
    const model = new ScriptedLanguageModel({
      replies: [{ json: { name: "Ysolde", role: "villain", hp: 3 } }, { json: { name: "Ysolde", role: "rival", hp: 3 } }],
    });
    const result = await model.generate({ template: { id: "t", version: "1" }, instructions: "i", data: "d", schema: npc });
    expect(result.value).toEqual({ name: "Ysolde", role: "rival", hp: 3, aliases: [] });
    expect(model.requests[1]?.at(-1)?.content).toContain("role:");
  });
});
