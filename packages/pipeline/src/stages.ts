/**
 * The model-calling stages of a text run (decision 0009): extract, verify and resolve. They are pure
 * over their inputs, the inference interface, and a StageIO that stores per-window outputs and model
 * calls, so they can be tested without a database. Diff, which writes the record, lives in run.ts.
 */
import { InferenceError, zodSchema, type CallRecord, type LanguageModel } from "#inference";
import { citationCheck, extraction, type Template } from "#templates";
import { z } from "zod";
import type { BlockChange } from "./blocks.ts";
import { confidence, isHeld, type Signals, type Verdict } from "./confidence.ts";
import { sha256 } from "./hash.ts";
import { hasInCharacterText, inCharacterParts, likelyMisspelling, normalizeName, quoteMatches, type Range } from "./text.ts";

export const ENTITY_TYPES = ["npc", "pc", "location", "faction", "item", "creature", "event", "other"] as const;
export type EntityTypeKey = (typeof ENTITY_TYPES)[number];
export const ENTITY_TYPE_NAMES: Record<EntityTypeKey, string> = {
  npc: "NPC",
  pc: "Player character",
  location: "Location",
  faction: "Faction",
  item: "Item",
  creature: "Creature",
  event: "Event",
  other: "Other",
};

/** What a stage needs from the run: cached outputs, call records, and cancellation. */
export interface StageIO {
  /** Returns the stored output for (stage, inputHash), or computes and stores it. */
  cached<T>(stage: string, inputHash: string, compute: () => Promise<T>): Promise<T>;
  /** Stores one model call (INF-05), failed calls included. */
  record(call: CallRecord, failed: boolean): Promise<void>;
  readonly signal?: AbortSignal;
}

/** One block of the source version as the stages see it. */
export interface Passage {
  readonly key: string;
  readonly ordinal: number;
  readonly text: string;
  readonly change: BlockChange;
  readonly speaker: string | null;
  readonly ooc: readonly Range[];
}

export interface KnownEntity {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly aliases: readonly string[];
  /** Accepted unless said otherwise. */
  readonly state?: "accepted" | "proposed" | "rejected";
}

export interface EvidenceRange {
  readonly blockKey: string;
  readonly start: number;
  readonly end: number;
}

export type ClaimValue = string | number | boolean;

export interface EntityMention {
  readonly name: string;
  readonly type: EntityTypeKey;
  readonly aliases: readonly string[];
}

export interface CandidateClaim {
  readonly subject: string;
  /** The subject's type as the model gave it, which keeps apart things that share a name. */
  readonly subjectType: EntityTypeKey;
  readonly predicate: string;
  readonly value: ClaimValue;
  readonly valueEntity: string | null;
  readonly evidence: readonly EvidenceRange[];
  /** Times the claim was stated across windows. */
  readonly mentions: number;
}

export interface ExtractOutput {
  readonly entities: readonly EntityMention[];
  readonly claims: readonly CandidateClaim[];
  /** Model citations dropped: quotes not found in their passage, or only out-of-character text. */
  readonly dropped: {
    readonly unlocated: number;
    readonly outOfCharacter: number;
    readonly withoutEvidence: number;
    /** Claims whose subject or value entity has no letters or digits to name it by. */
    readonly unnamed: number;
  };
}

async function generate<T>(
  io: StageIO,
  model: LanguageModel,
  template: Template,
  data: unknown,
  schema: ReturnType<typeof zodSchema<z.ZodType<T>>>,
): Promise<T> {
  try {
    const out = await model.generate({
      template: { id: template.id, version: template.version },
      instructions: template.instructions,
      data: JSON.stringify(data, null, 1),
      schema,
      ...(io.signal === undefined ? {} : { signal: io.signal }),
    });
    await io.record(out.call, false);
    return out.value;
  } catch (error) {
    if (error instanceof InferenceError && error.call !== undefined) await io.record(error.call, true);
    throw error;
  }
}

const modelKey = (m: LanguageModel) => ({ backend: m.info.backend, model: m.info.model });

// ---------------------------------------------------------------------------------------------
// Extract
// ---------------------------------------------------------------------------------------------

const value = z.union([z.string(), z.number(), z.boolean()]);
const extractionOutput = z.object({
  entities: z.array(
    z.object({
      name: z.string().min(1),
      type: z.enum(ENTITY_TYPES),
      aliases: z.array(z.string()),
    }),
  ),
  claims: z.array(
    z.object({
      subject: z.string().min(1),
      subject_type: z.enum(ENTITY_TYPES),
      predicate: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
      value,
      value_entity: z.string().nullable().optional(),
      evidence: z.array(z.object({ id: z.string(), quote: z.string().min(1) })).min(1),
    }),
  ),
});
type ExtractionReply = z.output<typeof extractionOutput>;
export const extractionSchema = zodSchema("extraction", extractionOutput);

export interface ExtractOptions {
  /** Most characters of target text per window. */
  readonly windowChars?: number;
}

const label = (p: Passage) => `p${p.ordinal + 1}`;
const OOC_MASK = "[out of character]";

/** A passage's text with its out-of-character spans masked, so they are never sent as material. */
function masked(p: Passage): string {
  let out = "";
  let at = 0;
  for (const r of p.ooc) {
    out += p.text.slice(at, r.start) + OOC_MASK;
    at = r.end;
  }
  return out + p.text.slice(at);
}

/**
 * Groups the passages to extract into windows of at most `windowChars` characters. Only changed and
 * new passages with in-character text are targets; each window also gets the passage before and
 * after it as read-only context, which overlaps neighbouring windows (decision 0009).
 */
export function extractionWindows(passages: readonly Passage[], windowChars: number): { target: Passage[]; context: Passage[] }[] {
  const targets = passages.filter((p) => p.change !== "unchanged" && hasInCharacterText(p.text, p.ooc));
  const windows: Passage[][] = [];
  let current: Passage[] = [];
  let size = 0;
  for (const p of targets) {
    if (current.length > 0 && size + p.text.length > windowChars) {
      windows.push(current);
      current = [];
      size = 0;
    }
    current.push(p);
    size += p.text.length;
  }
  if (current.length > 0) windows.push(current);
  const byOrdinal = new Map(passages.map((p) => [p.ordinal, p]));
  return windows.map((target) => {
    const inTarget = new Set(target.map((p) => p.ordinal));
    const context = [target[0]!.ordinal - 1, target.at(-1)!.ordinal + 1]
      .filter((o) => !inTarget.has(o))
      .flatMap((o) => {
        const p = byOrdinal.get(o);
        return p !== undefined && hasInCharacterText(p.text, p.ooc) ? [p] : [];
      });
    return { target, context };
  });
}

/** Runs extraction window by window, carrying the entities found so far into the next window. */
export async function extract(
  io: StageIO,
  model: LanguageModel,
  passages: readonly Passage[],
  known: readonly KnownEntity[],
  options: ExtractOptions = {},
): Promise<ExtractOutput> {
  const byLabel = new Map(passages.map((p) => [label(p), p]));
  const running = new Map<string, { name: string; type: string; aliases: Set<string> }>();
  for (const k of known) running.set(normalizeName(k.name), { name: k.name, type: k.type, aliases: new Set(k.aliases) });

  const entities: EntityMention[] = [];
  const claims = new Map<string, { claim: CandidateClaim; evidence: Map<string, EvidenceRange> }>();
  const dropped = { unlocated: 0, outOfCharacter: 0, withoutEvidence: 0, unnamed: 0 };

  for (const window of extractionWindows(passages, options.windowChars ?? 12_000)) {
    const target = window.target.map((p) => ({ id: label(p), text: masked(p) }));
    const context = window.context.map((p) => ({ id: label(p), text: masked(p) }));
    // Only the entities this window names, so the prompt does not grow with the campaign, and
    // accepting an unrelated entity does not change this window's stored output.
    const said = ` ${normalizeName([...target, ...context].map((t) => t.text).join(" "))} `;
    const mentioned = [...running.values()].filter((e) =>
      [e.name, ...e.aliases].some((n) => {
        const folded = normalizeName(n);
        return folded !== "" && said.includes(` ${folded} `);
      }),
    );
    const data = {
      target,
      context,
      known_entities: mentioned
        .map((e) => ({ name: e.name, type: e.type, aliases: [...e.aliases].sort() }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    };
    const reply: ExtractionReply = await io.cached(
      "extract_window",
      sha256({ template: [extraction.id, extraction.version], model: modelKey(model), data }),
      () => generate(io, model, extraction, data, extractionSchema),
    );
    for (const e of reply.entities) {
      entities.push({ name: e.name, type: e.type, aliases: e.aliases });
      const n = normalizeName(e.name);
      if (n === "") continue;
      const entry = running.get(n) ?? { name: e.name, type: e.type, aliases: new Set<string>() };
      for (const a of e.aliases) if (normalizeName(a) !== n) entry.aliases.add(a);
      running.set(n, entry);
    }
    for (const c of reply.claims) {
      const valueEntity = c.value_entity ?? null;
      if (normalizeName(c.subject) === "" || (valueEntity !== null && normalizeName(valueEntity) === "")) {
        dropped.unnamed++;
        continue;
      }
      const evidence: EvidenceRange[] = [];
      for (const ev of c.evidence) {
        const passage = byLabel.get(ev.id);
        const matches = passage === undefined ? [] : quoteMatches(passage.text, ev.quote);
        if (passage === undefined || matches.length === 0) {
          dropped.unlocated++;
          continue;
        }
        // The same words can occur out of character too: cite the first in-character occurrence.
        const parts = matches.map((m) => inCharacterParts(passage.text, m, passage.ooc)).find((p) => p.length > 0) ?? [];
        if (parts.length === 0) dropped.outOfCharacter++;
        for (const r of parts) evidence.push({ blockKey: passage.key, start: r.start, end: r.end });
      }
      if (evidence.length === 0) {
        dropped.withoutEvidence++;
        continue;
      }
      const id = sha256([normalizeName(c.subject), c.subject_type, c.predicate, c.value, valueEntity === null ? null : normalizeName(valueEntity)]);
      const entry = claims.get(id);
      if (entry === undefined) {
        claims.set(id, {
          claim: { subject: c.subject, subjectType: c.subject_type, predicate: c.predicate, value: c.value, valueEntity, evidence: [], mentions: 1 },
          evidence: new Map(evidence.map((e) => [`${e.blockKey}:${e.start}:${e.end}`, e])),
        });
      } else {
        entry.claim = { ...entry.claim, mentions: entry.claim.mentions + 1 };
        for (const e of evidence) entry.evidence.set(`${e.blockKey}:${e.start}:${e.end}`, e);
      }
    }
  }
  return {
    entities,
    claims: [...claims.values()].map(({ claim, evidence }) => ({ ...claim, evidence: [...evidence.values()] })),
    dropped,
  };
}

// ---------------------------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------------------------

const verificationOutput = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(["supported", "partial", "unsupported"]),
      reason: z.string(),
    }),
  ),
});
type VerificationReply = z.output<typeof verificationOutput>;
export const verificationSchema = zodSchema("citation_check", verificationOutput);

export interface VerifiedClaim extends CandidateClaim {
  readonly signals: Signals;
  readonly confidence: number;
  readonly held: boolean;
  /** Why the claim is held when the reason is not its citations, such as an ambiguous subject. */
  readonly holdReason?: string;
}

/**
 * Checks each claim's citations with a separate call (PIPE-02), in batches. A claim the check does
 * not answer for is unverified, and held like an unsupported one. Confidence is computed here from
 * the verdict and corroboration, never from the extraction model (MODEL-10).
 */
export async function verify(
  io: StageIO,
  model: LanguageModel,
  passages: readonly Passage[],
  claims: readonly CandidateClaim[],
  batchSize = 8,
): Promise<VerifiedClaim[]> {
  const byKey = new Map(passages.map((p) => [p.key, p]));
  const verdicts = new Map<number, { verdict: Verdict; reason: string }>();
  for (let from = 0; from < claims.length; from += batchSize) {
    const batch = claims.slice(from, from + batchSize);
    const data = {
      claims: batch.map((c, i) => ({
        id: `c${from + i + 1}`,
        subject: c.subject,
        subject_type: c.subjectType,
        predicate: c.predicate,
        value: c.value,
        ...(c.valueEntity === null ? {} : { value_entity: c.valueEntity }),
        cited: c.evidence.map((e) => {
          const p = byKey.get(e.blockKey)!;
          return { passage: masked(p), quote: p.text.slice(e.start, e.end) };
        }),
      })),
    };
    const reply: VerificationReply = await io.cached(
      "verify_batch",
      sha256({ template: [citationCheck.id, citationCheck.version], model: modelKey(model), data }),
      () => generate(io, model, citationCheck, data, verificationSchema),
    );
    for (const r of reply.results) {
      const index = Number(/^c(\d+)$/.exec(r.id)?.[1] ?? NaN) - 1;
      if (index >= from && index < from + batch.length && !verdicts.has(index)) verdicts.set(index, r);
    }
  }
  return claims.map((c, i) => {
    const v = verdicts.get(i) ?? { verdict: "unverified" as const, reason: "The citation check gave no verdict for this claim." };
    const speakers = new Set(c.evidence.map((e) => byKey.get(e.blockKey)?.speaker).filter((s) => s != null));
    const signals: Signals = {
      verification: v.verdict,
      verificationReason: v.reason,
      passages: new Set(c.evidence.map((e) => e.blockKey)).size,
      speakers: speakers.size,
      mentions: c.mentions,
    };
    return { ...c, signals, confidence: confidence(signals), held: isHeld(signals) };
  });
}

// ---------------------------------------------------------------------------------------------
// Resolve
// ---------------------------------------------------------------------------------------------

export interface ResolvedEntity {
  readonly id: string;
  /** False for an entity proposed by this run. */
  readonly existing: boolean;
  readonly type: string;
  readonly name: string;
  /** Names to add as aliases, the canonical name of a new entity included. */
  readonly aliases: readonly string[];
}

export interface ResolvedClaim extends VerifiedClaim {
  readonly subjectId: string;
  readonly valueEntityId: string | null;
}

export interface ResolveOutput {
  readonly entities: readonly ResolvedEntity[];
  readonly claims: readonly ResolvedClaim[];
}

const compatible = (a: string, b: string) => a === b || a === "other" || b === "other";

/**
 * Resolves entity names to one entity each (MODEL-23). Mentions of compatible types that share a
 * name or alias are one entity; so are mentions whose names are one letter apart, but that merge is
 * a guess, recorded in the claim's signals for the reviewer. A group that matches a known entity
 * becomes that entity and its new names become proposed aliases; otherwise it becomes a proposed
 * entity. New entity ids derive from the campaign, type and name, so a rerun proposes the same
 * entity again instead of a duplicate (PIPE-07).
 *
 * A claim is held, never quietly attached, when its subject matches an entity the GM rejected or
 * when its name and type fit more than one entity.
 */
export function resolve(
  campaignId: string,
  mentions: readonly EntityMention[],
  claims: readonly VerifiedClaim[],
  known: readonly KnownEntity[],
): ResolveOutput {
  // Every name a claim uses must belong to some mention, with the claim's subject type.
  const all: EntityMention[] = [...mentions].filter((m) => normalizeName(m.name) !== "");
  const has = (name: string, type: string) => all.some((m) => compatible(m.type, type) && [m.name, ...m.aliases].some((n) => normalizeName(n) === normalizeName(name)));
  for (const c of claims) {
    if (!has(c.subject, c.subjectType)) all.push({ name: c.subject, type: c.subjectType, aliases: [] });
    if (c.valueEntity !== null && !has(c.valueEntity, "other")) all.push({ name: c.valueEntity, type: "other", aliases: [] });
  }

  // Union-find over mentions; a union made only by a near-miss spelling marks its group as a guess.
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const guessed = new Set<number>();
  // The type of each group so far: its first specific member's, or "other". Two groups merge only
  // when those agree, so an "other" mention never joins a person and an item that share a name.
  const groupType = all.map((m) => m.type as string);
  const names = all.map((m) => new Set([m.name, ...m.aliases].map(normalizeName).filter((n) => n !== "")));
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (find(i) === find(j) || !compatible(groupType[find(i)]!, groupType[find(j)]!)) continue;
      const exact = [...names[i]!].some((n) => names[j]!.has(n));
      const near = !exact && [...names[i]!].some((n) => [...names[j]!].some((m) => likelyMisspelling(n, m)));
      if (!exact && !near) continue;
      const wasGuess = guessed.has(find(i)) || guessed.has(find(j));
      const merged = groupType[find(j)] === "other" ? groupType[find(i)]! : groupType[find(j)]!;
      parent[find(i)] = find(j);
      groupType[find(j)] = merged;
      if (near || wasGuess) guessed.add(find(j));
    }
  }
  const groups = new Map<number, number[]>();
  all.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));

  const knownNames = known.map((k) => ({ k, names: new Set([k.name, ...k.aliases].map(normalizeName)) }));
  interface Target {
    readonly id: string;
    readonly type: string;
    readonly names: ReadonlySet<string>;
    readonly guess: boolean;
    readonly rejected: boolean;
    /** How many known entities the group's names fit equally well; more than one is ambiguous. */
    readonly candidates: number;
  }
  const targets: Target[] = [];
  const entities: ResolvedEntity[] = [];
  for (const [root, members] of groups) {
    const groupNames = new Set(members.flatMap((i) => [...names[i]!]));
    const type = members.map((i) => all[i]!.type).find((t) => t !== "other") ?? "other";
    const exactMatches = knownNames.filter(({ k, names: kn }) => compatible(k.type, type) && [...groupNames].some((n) => kn.has(n)));
    const exactMatch = exactMatches[0];
    const nearMatch =
      exactMatch ??
      knownNames.find(({ k, names: kn }) => compatible(k.type, type) && [...groupNames].some((n) => [...kn].some((m) => likelyMisspelling(n, m))));
    const match = exactMatch ?? nearMatch;
    const spelled = new Map<string, string>(); // folded -> first spelling seen
    for (const i of members) for (const n of [all[i]!.name, ...all[i]!.aliases]) if (!spelled.has(normalizeName(n))) spelled.set(normalizeName(n), n.trim());
    spelled.delete("");
    let resolved: ResolvedEntity;
    if (match !== undefined) {
      resolved = {
        id: match.k.id,
        existing: true,
        type: match.k.type,
        name: match.k.name,
        // A rejected entity gets no new names from a guess about it.
        aliases: match.k.state === "rejected" ? [] : [...spelled].filter(([n]) => !match.names.has(n)).map(([, sp]) => sp),
      };
    } else {
      const name = all[members[0]!]!.name.trim();
      resolved = { id: uuidFrom(sha256([campaignId, type, normalizeName(name)])), existing: false, type, name, aliases: [...spelled.values()] };
    }
    const i = entities.findIndex((e) => e.id === resolved.id);
    if (i >= 0) entities[i] = { ...entities[i]!, aliases: [...new Set([...entities[i]!.aliases, ...resolved.aliases])] };
    else entities.push(resolved);
    targets.push({
      id: resolved.id,
      type: resolved.type,
      names: groupNames,
      guess: guessed.has(root) || (exactMatch === undefined && nearMatch !== undefined),
      rejected: match?.k.state === "rejected",
      candidates: Math.max(exactMatches.length, 1),
    });
  }

  /** The entities a name of a given type can mean: same type first, then any compatible type. */
  const lookup = (name: string, type: string): Target[] => {
    const n = normalizeName(name);
    const named = targets.filter((t) => t.names.has(n));
    const same = named.filter((t) => t.type === type);
    if (same.length > 0) return same;
    const fits = named.filter((t) => compatible(t.type, type));
    return fits.length > 0 ? fits : named;
  };

  return {
    entities,
    claims: claims.map((c) => {
      const subjects = lookup(c.subject, c.subjectType);
      const values = c.valueEntity === null ? [] : lookup(c.valueEntity, "other");
      const subject = subjects[0]!;
      const value = values[0];
      const subjectChoices = Math.max(subjects.length, subject.candidates);
      const typeMismatch = !compatible(subject.type, c.subjectType);
      const holdReason =
        typeMismatch
          ? `"${c.subject}" was described as a ${c.subjectType}, but the only entity of that name is a ${subject.type}.`
          : subjectChoices > 1
          ? `"${c.subject}" could be any of ${subjectChoices} entities of that kind; choose which one this is about.`
          : values.length > 1 || (value?.candidates ?? 1) > 1
            ? `"${c.valueEntity}" could be any of several entities; choose which one is meant.`
            : subject.rejected || value?.rejected === true
              ? "This claim is about an entity that was rejected in review."
              : undefined;
      const guess = subject.guess || value?.guess === true;
      return {
        ...c,
        subjectId: subject.id,
        valueEntityId: value?.id ?? null,
        ...(guess ? { signals: { ...c.signals, nameMatch: "misspelling" as const } } : {}),
        ...(holdReason === undefined ? {} : { held: true, holdReason }),
      };
    }),
  };
}

/** A UUID (version 8, RFC 9562) made from the first 128 bits of a sha256 hash string. */
export function uuidFrom(hash: string): string {
  const hex = hash.replace(/^sha256:/, "").slice(0, 32).split("");
  hex[12] = "8";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The idempotency key of a proposed claim (PIPE-07, decision 0006): its subject as named, predicate,
 * value, and the content of its evidence. A rerun over the same text proposes nothing new.
 */
export function claimKey(campaignId: string, c: CandidateClaim, passages: ReadonlyMap<string, Passage>): string {
  return sha256({
    campaign: campaignId,
    subject: normalizeName(c.subject),
    subjectType: c.subjectType,
    predicate: c.predicate,
    value: c.value,
    valueEntity: c.valueEntity === null ? null : normalizeName(c.valueEntity),
    evidence: c.evidence
      .map((e) => [e.blockKey, passages.get(e.blockKey)?.text.slice(e.start, e.end) ?? ""])
      .sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : x! > y! ? 1 : 0)),
  });
}
