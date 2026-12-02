/**
 * Row-level security (decision 0007): every policy is tested by attempting forbidden reads and
 * writes as each audience. All data is written through the application role as the GM, so the
 * write policies are exercised by the setup itself.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testEnv } from "../../../db/test/env.ts";
import { createDb, withAudience, withTenant, withTenantAdmin, type Audience, type CampaignScope, type Db, type Tx } from "./db.ts";
import * as s from "./schema.ts";

const env = testEnv();
const pools: pg.Pool[] = [];
function pool(url: string): pg.Pool {
  const p = new pg.Pool({ connectionString: url });
  pools.push(p);
  return p;
}
let app: Db;
let redact: Db;
let appPool: pg.Pool;

const gm: Audience = { kind: "gm" };
const reviewing: Audience = { kind: "gm", reviewing: true };
const table: Audience = { kind: "table" };

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  campaignA1: randomUUID(),
  campaignA2: randomUUID(),
  campaignB1: randomUUID(),
  gmPerson: randomUUID(),
  player: randomUUID(),
  playerB: randomUUID(),
  ally: randomUUID(), // player-visible NPC
  villain: randomUUID(), // GM-private NPC
  sessionOne: randomUUID(),
  prep: randomUUID(), // GM-private prep journal
  recording: randomUUID(), // player-visible session recording
  prepV1: randomUUID(),
  recordingV1: randomUUID(),
  prepBlock: randomUUID(),
  recordingBlock: randomUUID(),
  openClaim: randomUUID(), // accepted, player-visible
  secretClaim: randomUUID(), // accepted, GM-private
  proposal: randomUUID(), // unreviewed proposal
  hiddenLater: randomUUID(), // player-visible v1, made GM-private in v2
  retracted: randomUUID(), // accepted then retracted
  leakyCitation: randomUUID(), // player-visible claim citing GM prep
  proposedEntity: randomUUID(), // proposed by extraction, not yet reviewed
  pointsAtSecret: randomUUID(), // player-visible relationship to a GM-private entity
};
const A1: CampaignScope = { tenantId: ids.tenantA, campaignId: ids.campaignA1 };
const A2: CampaignScope = { tenantId: ids.tenantA, campaignId: ids.campaignA2 };
const B1: CampaignScope = { tenantId: ids.tenantB, campaignId: ids.campaignB1 };
const playerA: Audience = { kind: "person", personId: ids.player };
const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

type ClaimInput = Partial<typeof s.claimVersion.$inferInsert> & { claimId: string; version: number };
function claim(c: ClaimInput): typeof s.claimVersion.$inferInsert {
  return {
    tenantId: ids.tenantA,
    campaignId: ids.campaignA1,
    state: "accepted",
    change: "review",
    subjectId: ids.ally,
    predicate: "is",
    value: "a fact",
    visibility: "player",
    personId: ids.gmPerson,
    ...c,
  };
}

async function seedCampaign(tx: Tx, scope: CampaignScope, name: string) {
  await tx.insert(s.campaign).values({ tenantId: scope.tenantId, id: scope.campaignId, name });
}

beforeAll(async () => {
  appPool = pool(env.app);
  app = createDb(appPool);
  redact = createDb(pool(env.redact));

  for (const [tenantId, name] of [
    [ids.tenantA, "Tenant A"],
    [ids.tenantB, "Tenant B"],
  ] as const) {
    await withTenantAdmin(app, tenantId, async (tx) => {
      await tx.insert(s.tenant).values({ id: tenantId, name });
    });
  }
  await withTenantAdmin(app, ids.tenantA, async (tx) => {
    await tx.insert(s.person).values([
      { tenantId: ids.tenantA, id: ids.gmPerson, displayName: "The GM" },
      { tenantId: ids.tenantA, id: ids.player, displayName: "A player" },
    ]);
    await seedCampaign(tx, A1, "Campaign A1");
    await seedCampaign(tx, A2, "Campaign A2");
  });
  await withTenantAdmin(app, ids.tenantB, async (tx) => {
    await tx.insert(s.person).values({ tenantId: ids.tenantB, id: ids.playerB, displayName: "B player" });
    await seedCampaign(tx, B1, "Campaign B1");
  });

  for (const scope of [A1, A2, B1]) {
    await withAudience(app, scope, gm, async (tx) => {
      await tx.insert(s.entityType).values({ ...scope, key: "character", name: "Character", builtin: true });
    });
  }

  await withAudience(app, A1, gm, async (tx) => {
    await tx.insert(s.campaignMember).values([
      { ...A1, personId: ids.gmPerson, role: "gm" },
      { ...A1, personId: ids.player, role: "player" },
    ]);
    await tx.insert(s.playSession).values({ ...A1, id: ids.sessionOne, number: 1 });
    await tx.insert(s.entity).values([
      { ...A1, id: ids.ally, typeKey: "character", canonicalName: "Mira", visibility: "player" },
      { ...A1, id: ids.villain, typeKey: "character", canonicalName: "The Hollow King", visibility: "gm" },
      { ...A1, id: ids.proposedEntity, typeKey: "character", canonicalName: "Unreviewed", visibility: "player", state: "proposed" },
    ]);
    await tx.insert(s.entityAlias).values([
      { ...A1, entityId: ids.ally, alias: "Mira", normalized: "mira", visibility: "player" },
      // A secret alias of a visible entity: "the old wizard" is the villain's guise.
      { ...A1, entityId: ids.ally, alias: "the old wizard", normalized: "the old wizard", visibility: "gm" },
    ]);
    await tx.insert(s.source).values([
      { ...A1, id: ids.prep, kind: "journal", journalType: "gm_prep", planned: true, title: "Prep", visibility: "gm" },
      { ...A1, id: ids.recording, kind: "recording", title: "Session 1", visibility: "player", sessionId: ids.sessionOne },
    ]);
    await tx.insert(s.sourceVersion).values([
      { ...A1, id: ids.prepV1, sourceId: ids.prep, version: 1, contentHash: hash(1) },
      { ...A1, id: ids.recordingV1, sourceId: ids.recording, version: 1, contentHash: hash(2) },
    ]);
    await tx.insert(s.sourceBlock).values([
      { ...A1, sourceVersionId: ids.prepV1, blockKey: ids.prepBlock, ordinal: 0, text: "Mira is the Hollow King's spy." },
      {
        ...A1,
        sourceVersionId: ids.recordingV1,
        blockKey: ids.recordingBlock,
        ordinal: 0,
        text: "Mira joins the party.",
        startMs: 0,
        endMs: 4000,
        speakerLabel: "Speaker 1",
      },
    ]);
    await tx.insert(s.claimVersion).values([
      claim({ claimId: ids.openClaim, version: 1, predicate: "joined", value: "the party" }),
      claim({ claimId: ids.secretClaim, version: 1, predicate: "serves", valueEntityId: ids.villain, value: "the Hollow King", visibility: "gm" }),
      claim({ claimId: ids.proposal, version: 1, state: "proposed", change: "extraction", personId: null, pipelineRunId: randomUUID(), predicate: "carries", value: "a lantern" }),
      claim({ claimId: ids.hiddenLater, version: 1, predicate: "hometown", value: "Briarwell" }),
      claim({ claimId: ids.hiddenLater, version: 2, change: "correction", predicate: "hometown", value: "the Hollow Court", visibility: "gm", reason: "a secret" }),
      claim({ claimId: ids.retracted, version: 1, predicate: "age", value: 30 }),
      claim({ claimId: ids.retracted, version: 2, state: "retracted", change: "correction", predicate: "age", value: 30 }),
      claim({ claimId: ids.leakyCitation, version: 1, predicate: "suspected", value: "of spying" }),
      // A rejected correction of a visible claim: the GM declined it in review.
      claim({ claimId: ids.openClaim, version: 2, state: "rejected", predicate: "joined", value: "the cult" }),
      claim({ claimId: ids.pointsAtSecret, version: 1, predicate: "fears", valueEntityId: ids.villain, value: "someone" }),
    ]);
    await tx.insert(s.evidence).values([
      { ...A1, claimId: ids.openClaim, claimVersion: 1, ordinal: 0, sourceVersionId: ids.recordingV1, startMs: 0, endMs: 4000 },
      { ...A1, claimId: ids.leakyCitation, claimVersion: 1, ordinal: 0, sourceVersionId: ids.prepV1, blockKey: ids.prepBlock, startOffset: 0, endOffset: 4 },
      // A GM-private claim citing a player-visible recording.
      { ...A1, claimId: ids.secretClaim, claimVersion: 1, ordinal: 0, sourceVersionId: ids.recordingV1, startMs: 0, endMs: 2000 },
    ]);
  });
});

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});


/** Drizzle wraps database errors; assert on the PostgreSQL error inside, not the wrapper. */
async function rejectsWith(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const error: unknown = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, 'expected the database to refuse').toBeInstanceOf(Error);
  const cause = (error as Error).cause;
  const message = cause instanceof Error ? cause.message : (error as Error).message;
  expect(message).toMatch(pattern);
}

/** Every content table, read through the given audience: table name to visible row count. */
async function visibleCounts(scope: CampaignScope, audience: Audience) {
  return withAudience(app, scope, audience, async (tx) => {
    const tables = [
      "campaign_member", "play_session", "source", "source_version", "source_block", "entity_type",
      "entity", "entity_alias", "claim_version", "claim_current", "evidence", "redaction",
    ];
    const out: Record<string, number> = {};
    for (const t of tables) {
      const r = await tx.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${t}`));
      out[t] = r.rows[0]!.n;
    }
    return out;
  });
}

describe("with no audience set", () => {
  it("sees no row in any table", async () => {
    const tables = [
      "tenant", "person", "campaign", "campaign_member", "play_session", "source", "source_version",
      "source_block", "entity_type", "entity", "entity_alias", "claim_version", "claim_current", "evidence", "redaction",
    ];
    for (const t of tables) {
      const r = await appPool.query<{ n: number }>(`select count(*)::int as n from ${t}`);
      expect({ table: t, n: r.rows[0]!.n }).toEqual({ table: t, n: 0 });
    }
  });
});

describe("tenant and campaign isolation", () => {
  it("shows another tenant's campaign nothing", async () => {
    const counts = await visibleCounts(B1, gm);
    expect(counts["entity"]).toBe(0);
    expect(counts["claim_version"]).toBe(0);
    await withTenant(app, ids.tenantB, async (tx) => {
      const campaigns = await tx.select().from(s.campaign);
      expect(campaigns.map((c) => c.id)).toEqual([ids.campaignB1]);
      expect(await tx.select().from(s.tenant)).toHaveLength(1);
    });
  });

  it("shows a sibling campaign in the same tenant nothing", async () => {
    const counts = await visibleCounts(A2, gm);
    expect(counts).toMatchObject({ entity: 0, source: 0, claim_version: 0, claim_current: 0, evidence: 0 });
    expect(counts["entity_type"]).toBe(1);
  });

  it("refuses writes into a campaign other than the audience's", async () => {
    await rejectsWith(
      withAudience(app, A2, gm, (tx) =>
        tx.insert(s.entity).values({ ...A1, id: randomUUID(), typeKey: "character", canonicalName: "Smuggled" }),
      ),
      /row-level security/,
    );
  });

  it("refuses a reference from one campaign into another", async () => {
    await rejectsWith(
      withAudience(app, A2, gm, async (tx) => {
        await tx.insert(s.entity).values({ ...A2, id: randomUUID(), typeKey: "character", canonicalName: "Twin" });
        await tx.insert(s.claimVersion).values(claim({ ...A2, claimId: randomUUID(), version: 1, subjectId: ids.ally }));
      }),
      /foreign key/,
    );
  });
});

describe("visibility levels", () => {
  it("shows the GM everything canon in the campaign", async () => {
    await withAudience(app, A1, gm, async (tx) => {
      expect(await tx.select().from(s.entity)).toHaveLength(2);
      expect(await tx.select().from(s.entityAlias)).toHaveLength(2);
      expect((await tx.select().from(s.claimCurrent)).map((c) => c.claimId).sort()).toEqual(
        [ids.openClaim, ids.secretClaim, ids.hiddenLater, ids.leakyCitation, ids.pointsAtSecret].sort(),
      );
    });
  });

  for (const [name, audience] of [
    ["a player", playerA],
    ["the table", table],
  ] as const) {
    describe(`as ${name}`, () => {
      it("hides GM-private entities, aliases and sources", async () => {
        await withAudience(app, A1, audience, async (tx) => {
          expect((await tx.select().from(s.entity)).map((e) => e.id)).toEqual([ids.ally]);
          expect((await tx.select().from(s.entityAlias)).map((a) => a.normalized)).toEqual(["mira"]);
          expect((await tx.select().from(s.source)).map((x) => x.id)).toEqual([ids.recording]);
          expect((await tx.select().from(s.sourceVersion)).map((v) => v.id)).toEqual([ids.recordingV1]);
          expect((await tx.select().from(s.sourceBlock)).map((b) => b.blockKey)).toEqual([ids.recordingBlock]);
        });
      });

      it("hides GM-private claims, and claims about GM-private entities", async () => {
        await withAudience(app, A1, audience, async (tx) => {
          const current = (await tx.select().from(s.claimCurrent)).map((c) => c.claimId).sort();
          expect(current).toEqual([ids.openClaim, ids.leakyCitation].sort());
        });
      });

      it("hides every version of a claim the GM later made private", async () => {
        await withAudience(app, A1, audience, async (tx) => {
          const versions = await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.hiddenLater));
          expect(versions).toEqual([]);
        });
      });

      it("hides the history of a retracted claim", async () => {
        await withAudience(app, A1, audience, async (tx) => {
          expect(await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.retracted))).toEqual([]);
        });
      });

      it("hides evidence that points into a source they cannot see", async () => {
        await withAudience(app, A1, audience, async (tx) => {
          const rows = await tx.select().from(s.evidence);
          expect(rows.map((e) => e.claimId)).toEqual([ids.openClaim]);
        });
      });

      it("never shows proposals, even when asking to review", async () => {
        const asReviewer = audience.kind === "person" ? { ...audience, reviewing: true } : audience;
        await withAudience(app, A1, asReviewer as Audience, async (tx) => {
          const rows = await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.proposal));
          expect(rows).toEqual([]);
        });
      });

      it("cannot write campaign content", async () => {
        await rejectsWith(
          withAudience(app, A1, audience, (tx) =>
            tx.insert(s.entity).values({ ...A1, id: randomUUID(), typeKey: "character", canonicalName: "Forged", visibility: "player" }),
          ),
          /row-level security/,
        );
      });

      it("sees no redaction ledger", async () => {
        expect((await visibleCounts(A1, audience))["redaction"]).toBe(0);
      });
    });
  }
});

describe("review state (PIPE-05)", () => {
  it("hides proposals from the GM outside review", async () => {
    await withAudience(app, A1, gm, async (tx) => {
      expect(await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.proposal))).toEqual([]);
    });
  });

  it("shows proposals to the GM in review", async () => {
    await withAudience(app, A1, reviewing, async (tx) => {
      const rows = await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.proposal));
      expect(rows.map((r) => r.state)).toEqual(["proposed"]);
    });
  });

  it("keeps proposals out of the current record", async () => {
    await withAudience(app, A1, reviewing, async (tx) => {
      expect(await tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, ids.proposal))).toEqual([]);
    });
  });
});

describe("the current record", () => {
  it("follows corrections and retractions", async () => {
    await withAudience(app, A1, gm, async (tx) => {
      const [hidden] = await tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, ids.hiddenLater));
      expect(hidden).toMatchObject({ version: 2, value: "the Hollow Court", visibility: "gm" });
      expect(await tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, ids.retracted))).toEqual([]);
    });
  });

  it("is not changed by an accepted version older than the current one", async () => {
    const id = randomUUID();
    await withAudience(app, A1, gm, async (tx) => {
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 2, value: "newer" }));
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 1, value: "older" }));
      const [row] = await tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, id));
      expect(row).toMatchObject({ version: 2, value: "newer" });
    });
  });
});

describe("append-only history (decision 0006)", () => {
  it("gives the application role no way to change or delete history", async () => {
    for (const statement of [
      sql`update claim_version set value = '"edited"' where claim_id = ${ids.openClaim}`,
      sql`delete from claim_version where claim_id = ${ids.openClaim}`,
      sql`update source_block set text = 'edited' where block_key = ${ids.recordingBlock}`,
      sql`delete from evidence where claim_id = ${ids.openClaim}`,
      sql`delete from source_version where id = ${ids.recordingV1}`,
    ]) {
      await rejectsWith(
withAudience(app, A1, gm, (tx) => tx.execute(statement)),
/permission denied/,
);
    }
  });

  it("refuses changes to history even from the schema owner", async () => {
    const owner = new pg.Client({ connectionString: env.migrate });
    await owner.connect();
    try {
      await rejectsWith(
        owner.query(`update claim_version set value = '"edited"' where claim_id = $1`, [ids.openClaim]),
        /append-only/,
      );
    } finally {
      await owner.end();
    }
  });

  it("lets the redaction role erase, within its audience", async () => {
    const id = randomUUID();
    await withAudience(app, A1, gm, async (tx) => {
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 1, state: "proposed", change: "extraction", personId: null, pipelineRunId: randomUUID() }));
      await tx.insert(s.evidence).values({ ...A1, claimId: id, claimVersion: 1, ordinal: 0, sourceVersionId: ids.recordingV1, startMs: 0, endMs: 1000 });
    });
    const deleted = await withAudience(redact, A1, reviewing, async (tx) => {
      await tx.delete(s.evidence).where(eq(s.evidence.claimId, id));
      return tx.delete(s.claimVersion).where(eq(s.claimVersion.claimId, id)).returning();
    });
    expect(deleted).toHaveLength(1);
    // Outside its audience, the redaction role sees nothing to erase.
    const none = await withAudience(redact, A2, reviewing, (tx) =>
      tx.delete(s.claimVersion).where(eq(s.claimVersion.claimId, ids.openClaim)).returning(),
    );
    expect(none).toEqual([]);
  });
});

describe("writes by readers (review H1, H2)", () => {
  for (const [name, audience] of [
    ["a player", playerA],
    ["the table", table],
  ] as const) {
    it(`${name} cannot delete or change anything they can read`, async () => {
      const before = await visibleCounts(A1, gm);
      const changed = await withAudience(app, A1, audience, async (tx) => [
        (await tx.delete(s.entityAlias).returning()).length,
        (await tx.delete(s.campaignMember).returning()).length,
        (await tx.update(s.entity).set({ canonicalName: "Renamed" }).returning()).length,
        (await tx.update(s.campaign).set({ rawMedia: "retain" }).returning()).length,
        (await tx.update(s.person).set({ displayName: "Impostor" }).returning()).length,
        (await tx.update(s.tenant).set({ name: "Taken" }).returning()).length,
      ]);
      expect(changed).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await visibleCounts(A1, gm)).toEqual(before);
    });

    it(`${name} cannot create campaigns or people`, async () => {
      await rejectsWith(
        withAudience(app, A1, audience, (tx) => tx.insert(s.campaign).values({ tenantId: ids.tenantA, name: "Rogue" })),
        /row-level security/,
      );
      await rejectsWith(
        withAudience(app, A1, audience, (tx) => tx.insert(s.person).values({ tenantId: ids.tenantA, displayName: "Rogue" })),
        /row-level security/,
      );
    });
  }

  it("lets the GM change their own campaign's settings, and no other campaign's", async () => {
    const [mine, other] = await withAudience(app, A1, gm, async (tx) => [
      (await tx.update(s.campaign).set({ rawMedia: "retain" }).where(eq(s.campaign.id, ids.campaignA1)).returning()).length,
      (await tx.update(s.campaign).set({ rawMedia: "retain" }).where(eq(s.campaign.id, ids.campaignA2)).returning()).length,
    ]);
    expect([mine, other]).toEqual([1, 0]);
    await withAudience(app, A1, gm, (tx) => tx.update(s.campaign).set({ rawMedia: "delete" }).where(eq(s.campaign.id, ids.campaignA1)));
  });

  it("gives no audience a way to write the current record directly", async () => {
    for (const statement of [
      sql`update claim_current set visibility = 'public'`,
      sql`delete from claim_current`,
      sql`insert into claim_current select * from claim_current`,
    ]) {
      await rejectsWith(withAudience(app, A1, gm, (tx) => tx.execute(statement)), /permission denied/);
    }
  });
});

describe("the current record is computed from history (review M1, M2)", () => {
  it("is not revived by an older accepted version arriving after a retraction", async () => {
    const id = randomUUID();
    await withAudience(app, A1, gm, async (tx) => {
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 2, state: "retracted", change: "correction" }));
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 1 }));
    });
    const rows = await withAudience(app, A1, gm, (tx) => tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, id)));
    expect(rows).toEqual([]);
  });

  it("applies a retraction even when the GM cannot currently see the claim", async () => {
    const id = randomUUID();
    // The subject is an unreviewed entity, so outside review the GM's reads do not see the claim.
    await withAudience(app, A1, gm, async (tx) => {
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 1, subjectId: ids.proposedEntity }));
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 2, state: "retracted", change: "correction", subjectId: ids.proposedEntity }));
    });
    const rows = await withAudience(app, A1, reviewing, (tx) =>
      tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, id)),
    );
    expect(rows).toEqual([]);
  });

  it("does not re-expose an older version when the private current one is redacted (re-review M1)", async () => {
    const id = randomUUID();
    await withAudience(app, A1, gm, async (tx) => {
      await tx.insert(s.claimVersion).values(claim({ claimId: id, version: 1, value: "Briarwell", visibility: "player" }));
      await tx.insert(s.claimVersion).values(
        claim({ claimId: id, version: 2, change: "correction", value: "the Hollow Court", visibility: "gm" }),
      );
    });
    await withAudience(redact, A1, gm, (tx) =>
      tx.delete(s.claimVersion).where(and(eq(s.claimVersion.claimId, id), eq(s.claimVersion.version, 2))),
    );
    // The claim leaves the current record and waits for the GM; nothing older is promoted.
    const current = await withAudience(app, A1, gm, (tx) => tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, id)));
    expect(current).toEqual([]);
    const seenByPlayer = await withAudience(app, A1, playerA, (tx) =>
      tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, id)),
    );
    expect(seenByPlayer).toEqual([]);
  });

  it("refuses to write claim versions under a fixed snapshot", async () => {
    const client = await appPool.connect();
    try {
      await client.query("begin isolation level repeatable read");
      await client.query(
        `select set_config('skaldryne.tenant_id', $1, true), set_config('skaldryne.campaign_id', $2, true),
                set_config('skaldryne.audience', 'gm', true)`,
        [ids.tenantA, ids.campaignA1],
      );
      await rejectsWith(
        client.query(
          `insert into claim_version (tenant_id, campaign_id, claim_id, version, state, change, subject_id,
             predicate, value, person_id) values ($1, $2, $3, 1, 'accepted', 'review', $4, 'is', '"x"', $5)`,
          [ids.tenantA, ids.campaignA1, randomUUID(), ids.ally, ids.gmPerson],
        ),
        /READ COMMITTED/,
      );
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("lets the GM act on unreviewed rows only in review", async () => {
    const outside = await withAudience(app, A1, gm, (tx) =>
      tx.update(s.entity).set({ canonicalName: "Renamed" }).where(eq(s.entity.id, ids.proposedEntity)).returning(),
    );
    expect(outside).toEqual([]);
    await rejectsWith(
      withAudience(app, A1, gm, (tx) => tx.update(s.entity).set({ state: "rejected" }).where(eq(s.entity.id, ids.ally))),
      /row-level security/,
    );
    const inReview = await withAudience(app, A1, reviewing, (tx) =>
      tx.update(s.entity).set({ canonicalName: "Reviewed" }).where(eq(s.entity.id, ids.proposedEntity)).returning(),
    );
    expect(inReview).toHaveLength(1);
  });

  it("lets a tenant reader list campaigns but write nothing", async () => {
    await rejectsWith(
      withTenant(app, ids.tenantA, (tx) => tx.insert(s.campaign).values({ tenantId: ids.tenantA, name: "Sneaky" })),
      /row-level security/,
    );
    const renamed = await withTenant(app, ids.tenantA, (tx) => tx.update(s.tenant).set({ name: "Renamed" }).returning());
    expect(renamed).toEqual([]);
  });
});

describe("narrow redaction and owner rights (review L1, L2)", () => {
  it("lets the redaction role erase but never rewrite history", async () => {
    for (const statement of [
      sql`update claim_version set visibility = 'public' where claim_id = ${ids.secretClaim}`,
      sql`update evidence set end_ms = 1 where claim_id = ${ids.openClaim}`,
      sql`update entity set visibility = 'public' where id = ${ids.villain}`,
      sql`delete from entity_alias`,
      sql`update source_block set speaker_label = 'x' where block_key = ${ids.recordingBlock}`,
    ]) {
      await rejectsWith(withAudience(redact, A1, gm, (tx) => tx.execute(statement)), /permission denied/);
    }
  });

  it("refuses to truncate history, even for the schema owner", async () => {
    const owner = new pg.Client({ connectionString: env.migrate });
    await owner.connect();
    try {
      for (const t of ["claim_version", "evidence", "source_block", "source_version", "redaction"]) {
        await rejectsWith(owner.query(`truncate ${t} cascade`), /append-only/);
      }
    } finally {
      await owner.end();
    }
  });
});

describe("visibility gaps found in review", () => {
  it("hides a relationship to a GM-private entity from players (L3)", async () => {
    await withAudience(app, A1, playerA, async (tx) => {
      expect(await tx.select().from(s.claimCurrent).where(eq(s.claimCurrent.claimId, ids.pointsAtSecret))).toEqual([]);
      expect(await tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.pointsAtSecret))).toEqual([]);
    });
  });

  it("hides evidence of a GM-private claim even when the cited source is visible", async () => {
    await withAudience(app, A1, playerA, async (tx) => {
      expect(await tx.select().from(s.evidence).where(eq(s.evidence.claimId, ids.secretClaim))).toEqual([]);
    });
    await withAudience(app, A1, gm, async (tx) => {
      expect(await tx.select().from(s.evidence).where(eq(s.evidence.claimId, ids.secretClaim))).toHaveLength(1);
    });
  });

  it("hides proposed entities from the GM outside review, and shows them in review", async () => {
    const outside = await withAudience(app, A1, gm, (tx) => tx.select().from(s.entity).where(eq(s.entity.id, ids.proposedEntity)));
    const inside = await withAudience(app, A1, reviewing, (tx) => tx.select().from(s.entity).where(eq(s.entity.id, ids.proposedEntity)));
    expect([outside.length, inside.length]).toEqual([0, 1]);
  });

  it("shows players a claim's accepted versions but never its rejected ones", async () => {
    const versions = await withAudience(app, A1, playerA, (tx) =>
      tx.select().from(s.claimVersion).where(eq(s.claimVersion.claimId, ids.openClaim)),
    );
    expect(versions.map((v) => [v.version, v.state])).toEqual([[1, "accepted"]]);
  });

  it("ignores a reviewing flag set directly by a person, and an unknown audience kind", async () => {
    const client = await appPool.connect();
    try {
      for (const kind of ["person", "admin", "GM"]) {
        await client.query("begin");
        await client.query(
          `select set_config('skaldryne.tenant_id', $1, true), set_config('skaldryne.campaign_id', $2, true),
                  set_config('skaldryne.audience', $3, true), set_config('skaldryne.reviewing', 'on', true)`,
          [ids.tenantA, ids.campaignA1, kind],
        );
        const proposals = await client.query(`select 1 from claim_version where state in ('proposed', 'rejected')`);
        const secrets = await client.query(`select 1 from entity where visibility = 'gm'`);
        await client.query("rollback");
        expect({ kind, proposals: proposals.rowCount, secrets: secrets.rowCount }).toEqual({ kind, proposals: 0, secrets: 0 });
      }
    } finally {
      client.release();
    }
  });
});

describe("withAudience", () => {
  it("rejects identifiers that are not UUIDs before touching the database", async () => {
    await expect(withAudience(app, { tenantId: "x' or 1=1 --", campaignId: ids.campaignA1 }, gm, async () => 1)).rejects.toThrow(
      /tenantId must be a UUID/,
    );
  });

  it("does not leak the audience past the transaction", async () => {
    await withAudience(app, A1, gm, async () => undefined);
    const r = await appPool.query<{ n: number }>("select count(*)::int as n from entity");
    expect(r.rows[0]!.n).toBe(0);
  });
});
