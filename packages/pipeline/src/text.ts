/** Text helpers for extraction: out-of-character spans, finding quotes, and comparing names. */

export interface Range {
  readonly start: number;
  readonly end: number;
}

/**
 * Out-of-character spans in a block (PIPE-03), by the conventions tables use in written logs:
 * `((double parentheses))`, `[OOC ...]` or `[ooc: ...]` brackets, and lines starting `OOC:`.
 * Returned sorted and merged.
 */
export function outOfCharacter(text: string): Range[] {
  const found: Range[] = [];
  for (const pattern of [/\(\([\s\S]*?\)\)/g, /\[\s*ooc\b[^\]]*\]/gi, /^[ \t]*ooc\s*:.*$/gim]) {
    for (const m of text.matchAll(pattern)) found.push({ start: m.index, end: m.index + m[0].length });
  }
  found.sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of found) {
    const last = merged.at(-1);
    if (last !== undefined && r.start <= last.end) merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, r.end) };
    else merged.push(r);
  }
  return merged;
}

/** Whether a block has any in-character text left once its out-of-character spans are removed. */
export function hasInCharacterText(text: string, ooc: readonly Range[]): boolean {
  return inCharacterParts(text, { start: 0, end: text.length }, ooc).length > 0;
}

/**
 * The in-character parts of a range: the range minus out-of-character spans, each trimmed of
 * surrounding whitespace, dropping parts with no letters or digits.
 */
export function inCharacterParts(text: string, range: Range, ooc: readonly Range[]): Range[] {
  const parts: Range[] = [];
  let at = range.start;
  for (const o of ooc) {
    if (o.end <= at || o.start >= range.end) continue;
    if (o.start > at) parts.push({ start: at, end: o.start });
    at = Math.max(at, o.end);
  }
  if (at < range.end) parts.push({ start: at, end: range.end });
  return parts.flatMap((p) => {
    let { start, end } = p;
    while (start < end && /\s/.test(text[start]!)) start++;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    return /[\p{L}\p{N}]/u.test(text.slice(start, end)) ? [{ start, end }] : [];
  });
}

/**
 * Finds a model's quote in a block: exactly first, then ignoring case, whitespace differences and
 * typographic quote and dash variants. Null when the quote is not in the block; a quote the model
 * invented never becomes evidence.
 */
export function locateQuote(text: string, quote: string): Range | null {
  return quoteMatches(text, quote)[0] ?? null;
}

/**
 * Every place a quote occurs in a block, in order: the exact occurrences, or when there are none the
 * loose ones. A caller can then prefer an occurrence that is not out of character.
 */
export function quoteMatches(text: string, quote: string): Range[] {
  if (quote.trim().length === 0) return [];
  const exact = occurrences(text, quote).map((at) => ({ start: at, end: at + quote.length }));
  if (exact.length > 0) return exact;
  const hay = loosen(text);
  const needle = loosen(quote).chars.join("");
  if (needle.length === 0) return [];
  return occurrences(hay.chars.join(""), needle).map((at) => ({ start: hay.origin[at]!, end: hay.origin[at + needle.length - 1]! + 1 }));
}

function occurrences(hay: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/** Text folded for loose matching, with each folded character's index in the original. */
function loosen(text: string): { chars: string[]; origin: number[] } {
  const chars: string[] = [];
  const origin: number[] = [];
  let space = true; // collapses leading and repeated whitespace
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!;
    if (/\s/.test(c)) {
      if (!space) {
        chars.push(" ");
        origin.push(i);
      }
      space = true;
      continue;
    }
    space = false;
    // Lowercasing must keep one character per position: "İ" lowercases to two, so it is kept.
    const lower = c.toLowerCase();
    if (lower.length === c.length) c = lower;
    if ("‘’‛′".includes(c)) c = "'";
    else if ("“”‟″".includes(c)) c = '"';
    else if ("‐‑‒–—―".includes(c)) c = "-";
    chars.push(c);
    origin.push(i);
  }
  if (chars.at(-1) === " ") {
    chars.pop();
    origin.pop();
  }
  return { chars, origin };
}

const ARTICLES = /^(the|a|an) /;

/** A name folded for matching aliases: no accents, case, punctuation or leading article. */
export function normalizeName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(ARTICLES, "");
}

/** Edit distance, stopping early once it exceeds `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      row.push(v);
      best = Math.min(best, v);
    }
    if (best > max) return max + 1;
    prev = row;
  }
  return prev[b.length]!;
}

/** Whether two folded names are probably one name misspelt: one edit apart, both five letters or more. */
export function likelyMisspelling(a: string, b: string): boolean {
  // "Room 12" and "Room 13" are different rooms, not a typo: numbers must agree.
  const digits = (x: string) => x.match(/\p{N}+/gu)?.join(" ") ?? "";
  return a !== b && a.length >= 5 && b.length >= 5 && digits(a) === digits(b) && editDistance(a, b, 1) <= 1;
}
