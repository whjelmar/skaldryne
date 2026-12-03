import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FixtureError, latestVersionOf, loadSet } from "./labels.ts";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));

describe("the scripted text set", () => {
  it("loads, with every quote found in its source", async () => {
    const loaded = await loadSet(join(fixtures, "scripted-text"));
    expect(loaded.set.source).toBe("scripted-synthetic");
    expect(loaded.set.claims.length).toBeGreaterThan(0);
    expect(loaded.set.injections.length).toBeGreaterThan(0);
    expect(loaded.set.mustNever.length).toBeGreaterThan(0);
  });

  it("resolves an edited source to its latest version", async () => {
    const { set } = await loadSet(join(fixtures, "scripted-text"));
    expect(latestVersionOf(set, "session-1")).toBe("session-1-edited");
    expect(latestVersionOf(set, "session-2")).toBe("session-2");
  });
});

describe("label checks", () => {
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(set: unknown, texts: Record<string, string>) {
    dir = await mkdtemp(join(tmpdir(), "eval-labels-"));
    await mkdir(join(dir, "sources"));
    for (const [name, text] of Object.entries(texts)) await writeFile(join(dir, "sources", name), text);
    await writeFile(join(dir, "set.json"), JSON.stringify(set));
  }

  const base = {
    name: "tiny",
    description: "A tiny set",
    source: "scripted-synthetic",
    licence: "CC-BY-4.0",
    sources: [{ id: "log", file: "sources/log.md", title: "Log", kind: "journal", journalType: "player_log", visibility: "player" }],
    entities: [{ id: "mira", type: "npc", names: ["Mira"] }],
  };

  it("refuses a quote that is not in its source", async () => {
    await write({ ...base, claims: [{ id: "c", subjects: ["mira"], values: ["x"], visibility: "player", evidence: [{ source: "log", quote: "not there" }] }] }, { "log.md": "Mira sings." });
    await expect(loadSet(dir)).rejects.toThrow(FixtureError);
  });

  it("refuses a quote that spans paragraphs or is in two of them", async () => {
    const quote = (q: string) => ({ ...base, claims: [{ id: "c", subjects: ["mira"], values: ["x"], visibility: "player", evidence: [{ source: "log", quote: q }] }] });
    await write(quote("sings.\n\nMira"), { "log.md": "Mira sings.\n\nMira dances." });
    await expect(loadSet(dir)).rejects.toThrow(/within one paragraph/);
    await rm(dir, { recursive: true, force: true });
    await write(quote("Mira"), { "log.md": "Mira sings.\n\nMira dances." });
    await expect(loadSet(dir)).rejects.toThrow(/in 2 paragraphs/);
  });

  it("refuses a secret that a player-visible source already contains", async () => {
    await write({ ...base, mustNever: [{ audience: "player", text: "Mira", why: "secret" }] }, { "log.md": "Mira sings." });
    await expect(loadSet(dir)).rejects.toThrow(/player-visible source/);
  });

  it("refuses unknown entities and sources", async () => {
    await write({ ...base, claims: [{ id: "c", subjects: ["nobody"], values: ["x"], visibility: "player", evidence: [{ source: "elsewhere", quote: "x" }] }] }, { "log.md": "Mira sings." });
    await expect(loadSet(dir)).rejects.toThrow(/unknown entity "nobody".*unknown source "elsewhere"|unknown source "elsewhere".*unknown entity "nobody"/);
  });
});
