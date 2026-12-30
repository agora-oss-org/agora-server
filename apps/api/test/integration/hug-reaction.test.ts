// The `hug` reaction end to end: counts, reputation (+2, as `love`) and both score functions, on rows stored
// before the type existed (no "hug" key in reaction_counts) as well as new ones.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../../src/db/index.js";
import { comments, entities, profiles } from "../../src/db/schema/index.js";
import { DEFAULT_WEIGHTS } from "../../src/lib/ranking.js";
import { api, base, createProject, createUser, deleteProject } from "./helpers.js";

describe("hug reaction (integration)", () => {
  let projectId: string;
  let reactor: { id: string; token: string };
  beforeAll(async () => {
    projectId = await createProject();
    reactor = await createUser(projectId);
  });
  afterAll(async () => {
    if (projectId) await deleteProject(projectId);
  });

  const reputation = async (id: string) =>
    (await getDb().select({ r: profiles.reputation }).from(profiles).where(eq(profiles.id, id)))[0]!.r;
  const post = async (token: string) =>
    (await api("POST", `${base(projectId)}/entities`, { token, body: { title: "t" } })).body;

  it("a new row starts with hug: 0 stored", async () => {
    const author = await createUser(projectId);
    const { id } = await post(author.token);
    const [row] = await getDb().select().from(entities).where(eq(entities.id, id));
    expect(row!.reactionCounts).toMatchObject({ hug: 0 });
  });

  it.each(["entities", "comments"] as const)("works on %s stored without the key", async (kind) => {
    const author = await createUser(projectId);
    const entity = await post(author.token);
    const id = kind === "entities" ? entity.id
      : (await api("POST", `${base(projectId)}/comments`, { token: author.token, body: { entityId: entity.id, content: "c" } })).body.id;
    const table = kind === "entities" ? entities : comments;
    await getDb().update(table).set({ reactionCounts: sql`${table.reactionCounts} - 'hug'` }).where(eq(table.id, id));
    const url = `${base(projectId)}/${kind}/${id}`;
    const react = (reactionType: string) => api("POST", `${url}/reactions`, { token: reactor.token, body: { reactionType } });

    const read = await api("GET", url, { token: reactor.token });
    expect((read.body.comment ?? read.body).reactionCounts.hug).toBe(0);
    // Another type's answer fills the key in too.
    expect((await react("upvote")).body.reactionCounts).toMatchObject({ upvote: 1, hug: 0 });
    expect(await reputation(author.id)).toBe(1);

    const hug = await react("hug");
    expect(hug.status).toBe(200);
    expect(hug.body).toMatchObject({ userReaction: "hug", reactionCounts: { upvote: 0, hug: 1 } });
    expect(await reputation(author.id)).toBe(2);
    const listed = await api("GET", `${url}/reactions?reactionType=hug`, { token: reactor.token });
    expect(listed.body.data.map((r: any) => [r.userId, r.reactionType])).toEqual([[reactor.id, "hug"]]);

    const off = await react("hug");
    expect(off.body).toMatchObject({ userReaction: null, reactionCounts: { hug: 0 } });
    expect(await reputation(author.id)).toBe(0);
  });

  it("moves both scores exactly as love does", async () => {
    const [r] = await getDb().execute<Record<string, number>>(sql`
      select hot_score('{"hug":50}', now()) as hug, hot_score('{"love":50}', now()) as love, hot_score('{}', now()) as none`);
    expect(r!.hug).toBe(r!.love);
    expect(r!.hug! - r!.none!).toBeCloseTo(2, 6); // log10(50 × 2)

    const author = await createUser(projectId);
    const ids = [(await post(author.token)).id, (await post(author.token)).id];
    const created = new Date();
    await getDb().update(entities).set({ reactionCounts: { hug: 50 }, createdAt: created }).where(eq(entities.id, ids[0]));
    await getDb().update(entities).set({ reactionCounts: { love: 50 }, createdAt: created }).where(eq(entities.id, ids[1]));
    await getDb().execute(sql`select recompute_decay_scores(${projectId}::uuid, 24, ${JSON.stringify(DEFAULT_WEIGHTS)}::jsonb)`);
    const scores = await Promise.all(ids.map(async (id) =>
      (await getDb().select({ s: entities.score }).from(entities).where(eq(entities.id, id)))[0]!.s));
    expect(scores[0]).toBeCloseTo(scores[1]!, 9);
    expect(scores[0]).toBeGreaterThan(1.9);
  });
});
