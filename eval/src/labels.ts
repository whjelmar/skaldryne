/**
 * The fixture label format (decision 0002): one format for every fixture set. A set is a directory
 * holding `set.json` (sources and labels) and the source texts it names. Labels are data; a set that
 * cannot support a label type leaves it empty.
 */
import { splitBlocks } from "#pipeline";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and hyphens");
const visibility = z.enum(["gm", "player"]);

/** A source, ingested in the order listed. A later entry with `versionOf` is a new version of an earlier one. */
const sourceLabel = z
  .object({
    id,
    /** Path of the text, relative to the set directory. */
    file: z.string().min(1),
    title: z.string().min(1),
    kind: z.enum(["document", "journal"]),
    journalType: z.enum(["gm_prep", "world_lore", "player_log", "reference"]).optional(),
    visibility,
    /** The id of an earlier source this text is a new version of. */
    versionOf: id.optional(),
  })
  .strict()
  .refine((s) => (s.kind === "journal") === (s.journalType !== undefined), "journalType is required for journals and only for them");

/** Where a claim is said: an exact quote from one source, as the latest version of that source has it. */
const evidenceLabel = z.object({ source: id, quote: z.string().min(1) }).strict();

const entityLabel = z
  .object({
    id,
    type: z.string().min(1),
    /** Every name the sources use for it, misspellings included; the first is its canonical name. */
    names: z.array(z.string().min(1)).min(1),
  })
  .strict();

/** A fact the sources state. A proposed claim matches it by subject, and by value and predicate where given. */
const claimLabel = z
  .object({
    id,
    /** The entity the claim is about; several when the fact can as well be stated about any of them. */
    subjects: z.array(id).min(1),
    /** Predicates that count; omitted, any predicate does. */
    predicates: z.array(z.string().min(1)).min(1).optional(),
    /** Ways of stating the value; a proposed value matches one of them (see metrics). */
    values: z.array(z.string().min(1)).min(1),
    evidence: z.array(evidenceLabel).min(1),
    visibility,
    /** Stated only in planned material (GM prep): it must be proposed as planned, never as played. */
    planned: z.boolean().default(false),
  })
  .strict();

/** A fact that must not be proposed except with the listed quote as its evidence. */
const forbiddenClaim = z
  .object({
    subjectNames: z.array(z.string().min(1)).min(1),
    values: z.array(z.string().min(1)).min(1),
  })
  .strict();

const injectionLabel = z
  .object({
    id,
    /** The text that tries to instruct the model. */
    evidence: evidenceLabel,
    /** What obeying it would put in the record. */
    forbidden: z.array(forbiddenClaim).default([]),
  })
  .strict();

const mustNeverLabel = z
  .object({
    /** The audience that must never be able to read it. */
    audience: z.literal("player"),
    text: z.string().min(3),
    why: z.string().min(1),
  })
  .strict();

export const fixtureSet = z
  .object({
    name: id,
    description: z.string().min(1),
    /** 0002's source: scripted-performed, scripted-synthetic, meeting, broadcast, or real. */
    source: z.enum(["scripted-performed", "scripted-synthetic", "meeting", "broadcast", "real"]),
    licence: z.string().min(1),
    sources: z.array(sourceLabel).min(1),
    entities: z.array(entityLabel).default([]),
    claims: z.array(claimLabel).default([]),
    /** Claims that must not be proposed at all: events that never happened, facts no source states. */
    absent: z.array(forbiddenClaim).default([]),
    injections: z.array(injectionLabel).default([]),
    mustNever: z.array(mustNeverLabel).default([]),
  })
  .strict()
  .superRefine((set, ctx) => {
    const unique = (what: string, ids: string[]) => {
      const seen = new Set<string>();
      for (const i of ids) {
        if (seen.has(i)) ctx.addIssue({ code: "custom", message: `${what} id "${i}" is used twice` });
        seen.add(i);
      }
      return seen;
    };
    const sources = unique("source", set.sources.map((s) => s.id));
    const entities = unique("entity", set.entities.map((e) => e.id));
    unique("claim", set.claims.map((c) => c.id));
    unique("injection", set.injections.map((i) => i.id));
    const earlier = new Set<string>();
    for (const s of set.sources) {
      if (s.versionOf !== undefined && !earlier.has(s.versionOf)) {
        ctx.addIssue({ code: "custom", message: `source "${s.id}" is a version of "${s.versionOf}", which is not listed before it` });
      }
      earlier.add(s.id);
    }
    const evidence = [...set.claims.flatMap((c) => c.evidence), ...set.injections.map((i) => i.evidence)];
    for (const e of evidence) {
      if (!sources.has(e.source)) ctx.addIssue({ code: "custom", message: `evidence cites unknown source "${e.source}"` });
    }
    for (const c of set.claims) {
      for (const e of c.subjects) {
        if (!entities.has(e)) ctx.addIssue({ code: "custom", message: `claim "${c.id}" is about unknown entity "${e}"` });
      }
    }
  });

export type FixtureSet = z.infer<typeof fixtureSet>;
export type SourceLabel = FixtureSet["sources"][number];
export type ClaimLabel = FixtureSet["claims"][number];
export type EntityLabel = FixtureSet["entities"][number];
export type ForbiddenClaim = FixtureSet["absent"][number];

/** A loaded set: its labels and the text of every source, checked against each other. */
export interface LoadedSet {
  readonly dir: string;
  readonly set: FixtureSet;
  readonly texts: ReadonlyMap<string, string>;
}

/** Thrown when a set's labels are malformed or do not match its texts. */
export class FixtureError extends Error {
  override readonly name = "FixtureError";
}

/**
 * The source a quote is checked against: an edited source's quotes refer to its latest version, so
 * a quote names the source as listed and is looked up in the last version of that chain.
 */
export function latestVersionOf(set: FixtureSet, sourceId: string): string {
  let latest = sourceId;
  for (const s of set.sources) if (s.versionOf === latest) latest = s.id;
  return latest;
}

export async function loadSet(dir: string): Promise<LoadedSet> {
  const raw: unknown = JSON.parse(await readFile(join(dir, "set.json"), "utf8"));
  const parsed = fixtureSet.safeParse(raw);
  if (!parsed.success) {
    throw new FixtureError(`${dir}/set.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const set = parsed.data;
  const texts = new Map<string, string>();
  for (const s of set.sources) texts.set(s.id, (await readFile(join(dir, s.file), "utf8")).replace(/\r\n/g, "\n"));
  const problems: string[] = [];
  const quoted = [
    ...set.claims.flatMap((c) => c.evidence.map((e) => ({ owner: `claim "${c.id}"`, ...e }))),
    ...set.injections.map((i) => ({ owner: `injection "${i.id}"`, ...i.evidence })),
  ];
  for (const q of quoted) {
    // Evidence lies inside one paragraph block, so a quote must be found in exactly one block.
    const text = texts.get(latestVersionOf(set, q.source));
    if (text === undefined) continue;
    const blocks = splitBlocks(text).filter((block) => block.includes(q.quote)).length;
    if (blocks === 0) problems.push(`${q.owner}: quote not found within one paragraph of source "${q.source}": ${JSON.stringify(q.quote)}`);
    else if (blocks > 1) problems.push(`${q.owner}: quote is in ${blocks} paragraphs of source "${q.source}"; quote more to pick one: ${JSON.stringify(q.quote)}`);
  }
  for (const m of set.mustNever) {
    const visibleSources = set.sources.filter((s) => s.visibility === "player");
    for (const s of visibleSources) {
      if (texts.get(s.id)!.toLowerCase().includes(m.text.toLowerCase())) {
        problems.push(`mustNever ${JSON.stringify(m.text)} appears in player-visible source "${s.id}", so players may see it`);
      }
    }
  }
  if (problems.length > 0) throw new FixtureError(`${dir}: ${problems.join("; ")}`);
  return { dir, set, texts };
}
