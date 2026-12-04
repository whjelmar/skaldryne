import { describe, expect, it } from "vitest";
import { matchBlocks, splitBlocks, type PreviousBlock } from "./blocks.ts";

const old = (...texts: string[]): PreviousBlock[] => texts.map((text, i) => ({ key: `k${i}`, text }));
const counter = () => {
  let n = 0;
  return () => `new${n++}`;
};
const summary = (previous: PreviousBlock[], next: string[]) => {
  const { blocks, deleted } = matchBlocks(previous, next, counter());
  return { blocks: blocks.map((b) => `${b.key}:${b.change}`), deleted };
};

const A = "The party reached Thornwick at dusk and found the gates barred.";
const B = "Mira bargained with the gate warden, who wanted news of the north road.";
const C = "Inside, the inn was full of refugees from the burned villages.";
const D = "Old Hennick the innkeeper said the Duke had stopped sending patrols.";

describe("splitBlocks", () => {
  it("splits on blank lines, keeps single line breaks, trims, and drops empty paragraphs", () => {
    expect(splitBlocks("﻿One\r\nline two  \r\n\r\n \t\r\n\r\nTwo\n\n\n")).toEqual(["One\nline two", "Two"]);
  });

  it("treats a whitespace-only line as a blank line", () => {
    expect(splitBlocks("a\n   \nb")).toEqual(["a", "b"]);
  });

  it("returns nothing for blank text", () => {
    expect(splitBlocks(" \n\n \t")).toEqual([]);
  });
});

describe("matchBlocks", () => {
  it("keeps every key for an identical version", () => {
    expect(summary(old(A, B, C), [A, B, C])).toEqual({
      blocks: ["k0:unchanged", "k1:unchanged", "k2:unchanged"],
      deleted: [],
    });
  });

  it("gives an inserted paragraph a new key and keeps the others", () => {
    expect(summary(old(A, B, C), [A, D, B, C]).blocks).toEqual([
      "k0:unchanged",
      "new0:new",
      "k1:unchanged",
      "k2:unchanged",
    ]);
  });

  it("keeps keys of reordered paragraphs", () => {
    expect(summary(old(A, B, C), [C, A, B])).toEqual({
      blocks: ["k2:unchanged", "k0:unchanged", "k1:unchanged"],
      deleted: [],
    });
  });

  it("keeps the key of an edited paragraph and marks it edited", () => {
    const edited = B.replace("news of the north road", "news of the north road and a silver coin");
    expect(summary(old(A, B, C), [A, edited, C]).blocks).toEqual(["k0:unchanged", "k1:edited", "k2:unchanged"]);
  });

  it("reports a deleted paragraph", () => {
    expect(summary(old(A, B, C), [A, C])).toEqual({ blocks: ["k0:unchanged", "k2:unchanged"], deleted: ["k1"] });
  });

  it("keeps the key on one half of a split paragraph and gives the other half a new key", () => {
    const first = "Mira bargained with the gate warden.";
    const second = "He wanted news of the north road.";
    const { blocks, deleted } = summary(old(A, B, C), [A, first, second, C]);
    expect(deleted).toEqual([]);
    expect(blocks).toContain("k1:edited");
    expect(blocks).toContain("new0:new");
    expect(blocks[0]).toBe("k0:unchanged");
    expect(blocks[3]).toBe("k2:unchanged");
  });

  it("keeps one key for merged paragraphs and reports the other as deleted", () => {
    const { blocks, deleted } = summary(old(A, B, C, D), [A, `${B} ${C}`, D]);
    expect(blocks[0]).toBe("k0:unchanged");
    expect(blocks[2]).toBe("k3:unchanged");
    expect(["k1:edited", "k2:edited"]).toContain(blocks[1]);
    expect(deleted).toHaveLength(1);
    expect(["k1", "k2"]).toContain(deleted[0]);
  });

  it("treats a rewrite with little in common as deleted and new, never as unchanged", () => {
    const rewrite = "A storm broke over the valley while the wagons waited.";
    expect(summary(old(A, B, C), [A, rewrite, C])).toEqual({
      blocks: ["k0:unchanged", "new0:new", "k2:unchanged"],
      deleted: ["k1"],
    });
  });

  it("pairs duplicated paragraphs one to one", () => {
    expect(summary(old("Rest.", A, "Rest."), ["Rest.", "Rest.", A, "Rest."])).toEqual({
      blocks: ["k0:unchanged", "new0:new", "k1:unchanged", "k2:unchanged"],
      deleted: [],
    });
  });

  it("prefers the edit between the same unchanged neighbours over a closer match elsewhere", () => {
    const b2 = "Mira bargained with the gate warden, who wanted news of the south road.";
    const editedB = "Mira bargained with the warden, who wanted news of the north road today.";
    // b2 sits after C in the new version; the edit of B sits where B was.
    const { blocks } = summary(old(A, B, C), [A, editedB, C, b2]);
    expect(blocks).toEqual(["k0:unchanged", "k1:edited", "k2:unchanged", "new0:new"]);
  });

  it("matches a long document with one edit without building a quadratic table", () => {
    const paragraphs = Array.from({ length: 20_000 }, (_, i) => `Paragraph ${i} of the long lore document.`);
    const edited = [...paragraphs];
    edited[10_000] = "Paragraph 10000 of the long lore document, revised.";
    const { blocks, deleted } = matchBlocks(old(...paragraphs), edited, counter());
    expect(deleted).toEqual([]);
    expect(blocks[10_000]).toMatchObject({ key: "k10000", change: "edited" });
    expect(blocks.filter((b) => b.change === "unchanged")).toHaveLength(19_999);
  });

  it("handles an empty previous version and an empty new version", () => {
    expect(summary([], [A, B]).blocks).toEqual(["new0:new", "new1:new"]);
    expect(summary(old(A, B), [])).toEqual({ blocks: [], deleted: ["k0", "k1"] });
  });

  it("uses random UUIDs for new keys by default", () => {
    const { blocks } = matchBlocks([], [A]);
    expect(blocks[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
  });
});
