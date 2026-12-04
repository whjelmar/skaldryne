/**
 * Text sources divided into blocks with stable identifiers, and blocks of a new version matched
 * against the previous version's (decision 0006). An unchanged or edited block keeps its key; a new
 * block gets a new one. Matching uses content and order, never offsets. When it is unsure it calls a
 * block edited rather than unchanged, so the reviewer sees it.
 */

/** Splits text into paragraphs: runs of lines separated by blank lines, trimmed, never empty. */
export function splitBlocks(text: string): string[] {
  return text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/[ \t]+$/gm, "").trim())
    .filter((p) => p.length > 0);
}

export interface PreviousBlock {
  readonly key: string;
  readonly text: string;
}

export type BlockChange = "unchanged" | "edited" | "new";

export interface MatchedBlock {
  readonly ordinal: number;
  readonly key: string;
  readonly text: string;
  readonly change: BlockChange;
}

export interface BlockMatch {
  readonly blocks: readonly MatchedBlock[];
  /** Keys of previous blocks that the new version no longer has. */
  readonly deleted: readonly string[];
}

/** The lowest similarity at which a changed paragraph still counts as the same block, edited. */
export const EDIT_SIMILARITY = 0.5;

/** Most cells of the in-order comparison table, and most paragraph pairs compared for edits. */
const LCS_LIMIT = 4_000_000;
const PAIRING_LIMIT = 1_000_000;

/**
 * Matches a new version's paragraphs to the previous version's blocks.
 *
 * 1. Identical paragraphs in the same order (a longest common subsequence) keep their keys.
 * 2. Identical paragraphs that moved keep their keys too.
 * 3. Remaining paragraphs pair with remaining old blocks by word similarity, best pairs first,
 *    preferring pairs between the same unchanged neighbours. A pair keeps the old key as edited.
 *    A split paragraph keeps the key on its closer half; a merged one keeps the key of its closer
 *    part, and the other part counts as deleted.
 * 4. Everything else is new, and old blocks left unpaired are deleted.
 */
export function matchBlocks(
  previous: readonly PreviousBlock[],
  next: readonly string[],
  newKey: () => string = () => crypto.randomUUID(),
): BlockMatch {
  const keyOf: (string | undefined)[] = Array.from({ length: next.length });
  const changeOf: BlockChange[] = Array.from({ length: next.length }, () => "new");
  const oldUsed = new Array<boolean>(previous.length).fill(false);

  // 1. Unchanged in order.
  for (const [i, j] of commonSubsequence(
    previous.map((b) => b.text),
    next,
  )) {
    keyOf[j] = previous[i]!.key;
    changeOf[j] = "unchanged";
    oldUsed[i] = true;
  }
  // The gaps between in-order matches. Moved blocks are not anchors: after a reorder they would
  // number the gaps of the two versions differently.
  const anchorsOld = gapIndex(oldUsed);
  const anchorsNew = gapIndex(keyOf.map((k) => k !== undefined));

  // 2. Unchanged but moved: identical text, paired one to one in order.
  const unusedByText = new Map<string, number[]>();
  previous.forEach((b, i) => {
    if (oldUsed[i]) return;
    const list = unusedByText.get(b.text) ?? [];
    list.push(i);
    unusedByText.set(b.text, list);
  });
  next.forEach((text, j) => {
    if (keyOf[j] !== undefined) return;
    const i = unusedByText.get(text)?.shift();
    if (i === undefined) return;
    keyOf[j] = previous[i]!.key;
    changeOf[j] = "unchanged";
    oldUsed[i] = true;
  });

  // 3. Edited: pair the rest by similarity. In very large edits only pairs within one gap are
  // compared, which keeps the work near linear.
  const oldLeft = oldUsed.filter((u) => !u).length;
  const newLeft = keyOf.filter((k) => k === undefined).length;
  const sameGapOnly = oldLeft * newLeft > PAIRING_LIMIT;
  const oldWords = previous.map((b) => words(b.text));
  const pairs: { i: number; j: number; score: number; sameGap: boolean; distance: number }[] = [];
  next.forEach((text, j) => {
    if (keyOf[j] !== undefined) return;
    const w = words(text);
    previous.forEach((_, i) => {
      if (oldUsed[i] || (sameGapOnly && anchorsOld[i] !== anchorsNew[j])) return;
      const score = dice(oldWords[i]!, w);
      if (score < EDIT_SIMILARITY) return;
      const relOld = previous.length > 1 ? i / (previous.length - 1) : 0;
      const relNew = next.length > 1 ? j / (next.length - 1) : 0;
      pairs.push({ i, j, score, sameGap: anchorsOld[i] === anchorsNew[j], distance: Math.abs(relOld - relNew) });
    });
  });
  pairs.sort((a, b) => Number(b.sameGap) - Number(a.sameGap) || b.score - a.score || a.distance - b.distance || a.j - b.j);
  for (const p of pairs) {
    if (oldUsed[p.i] || keyOf[p.j] !== undefined) continue;
    keyOf[p.j] = previous[p.i]!.key;
    changeOf[p.j] = "edited";
    oldUsed[p.i] = true;
  }

  const blocks = next.map((text, ordinal) => ({
    ordinal,
    key: keyOf[ordinal] ?? newKey(),
    text,
    change: changeOf[ordinal]!,
  }));
  const deleted = previous.filter((_, i) => !oldUsed[i]).map((b) => b.key);
  return { blocks, deleted };
}

/**
 * Index pairs (i in a, j in b) of a longest common subsequence of equal strings. A shared beginning
 * and end are matched directly, so an edit in a long document compares only what lies between. When
 * that middle is still too large for the table, it is left to the moved-block and similarity steps.
 */
function commonSubsequence(a: readonly string[], b: readonly string[]): [number, number][] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const out: [number, number][] = [];
  for (let k = 0; k < head; k++) out.push([k, k]);
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  if ((midA.length + 1) * (midB.length + 1) <= LCS_LIMIT) {
    for (const [i, j] of middleSubsequence(midA, midB)) out.push([head + i, head + j]);
  }
  for (let k = tail; k > 0; k--) out.push([a.length - k, b.length - k]);
  return out;
}

function middleSubsequence(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  // lengths[i][j]: LCS length of a[i..] and b[j..].
  const lengths = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i]![j] = a[i] === b[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

/** For each position, how many matched positions come before it: the gap it sits in. */
function gapIndex(matched: readonly boolean[]): number[] {
  let seen = 0;
  return matched.map((m) => (m ? seen++ : seen));
}

/** Lowercased words with their counts. */
function words(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) counts.set(w, (counts.get(w) ?? 0) + 1);
  return counts;
}

/** Dice coefficient of two word multisets: 1 for identical, 0 for disjoint. */
function dice(a: Map<string, number>, b: Map<string, number>): number {
  let total = 0;
  let shared = 0;
  for (const n of a.values()) total += n;
  for (const [w, n] of b) {
    total += n;
    shared += Math.min(n, a.get(w) ?? 0);
  }
  return total === 0 ? 0 : (2 * shared) / total;
}
