// Integration: a space's one conversation. Served at the SDK's path (GET /spaces/:id/conversation,
// useFetchSpaceConversation) and at the older /chat/spaces/:id/conversation, with the same gates;
// one row per space however many people open it first; and nobody can plant one through
// POST /chat/conversations. The last block runs migration 0067 over rows that break the rule.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb, runWithDb } from "../../src/db/index.js";
import { getOrCreateSpaceConversation } from "../../src/lib/space-conversation.js";
import { conversations, conversationMembers, spaceMembers, spaces } from "../../src/db/schema/index.js";
import { api, createProject, createUser, deleteProject, base } from "./helpers.js";
import { normalizeConnString } from "./db-url.js";

type TestUser = { id: string; token: string };

describe("space conversation (integration)", () => {
  let projectId: string;
  let B: string;
  let owner: TestUser;
  let alice: TestUser;
  let bob: TestUser;
  let stranger: TestUser;

  beforeAll(async () => {
    projectId = await createProject();
    B = base(projectId);
    [owner, alice, bob, stranger] = await Promise.all([
      createUser(projectId), createUser(projectId), createUser(projectId), createUser(projectId),
    ]);
  });
  afterAll(async () => { if (projectId) await deleteProject(projectId); });

  const newSpace = async (body: Record<string, unknown> = {}) => {
    const r = await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "Space", ...body } });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const join = (u: TestUser, spaceId: string) => api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  const rowsFor = (spaceId: string) => getDb().select().from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.spaceId, spaceId)));

  const PATHS: [string, (id: string) => string][] = [
    ["/spaces/:id/conversation (the SDK's path)", (id) => `${B}/spaces/${id}/conversation`],
    ["/chat/spaces/:id/conversation (older clients)", (id) => `${B}/chat/spaces/${id}/conversation`],
  ];

  describe.each(PATHS)("GET %s", (_label, path) => {
    it("opens the chat for a member and joins them to it", async () => {
      const spaceId = await newSpace();
      await join(alice, spaceId);

      const first = await api("GET", path(spaceId), { token: alice.token });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ type: "space", spaceId, projectId, memberCount: 1 });
      expect(first.body.currentMember).toMatchObject({ userId: alice.id, role: "member", isActive: true });

      const asOwner = await api("GET", path(spaceId), { token: owner.token });
      expect(asOwner.status).toBe(200);
      expect(asOwner.body.id).toBe(first.body.id);
      expect(asOwner.body.memberCount).toBe(2);
      expect(asOwner.body.currentMember.role).toBe("admin");
    });

    it("refuses an anonymous caller", async () => {
      expect((await api("GET", path(await newSpace()))).status).toBe(401);
    });

    it("refuses a non-member, and creates nothing", async () => {
      const spaceId = await newSpace();
      const r = await api("GET", path(spaceId), { token: stranger.token });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("chat/space-not-member");
      expect(await rowsFor(spaceId)).toHaveLength(0);
    });

    it.each(["pending", "banned", "rejected"] as const)("refuses a %s membership", async (status) => {
      const spaceId = await newSpace();
      await getDb().insert(spaceMembers).values({ projectId, spaceId, userId: bob.id, role: "member", status });
      const r = await api("GET", path(spaceId), { token: bob.token });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("chat/space-not-member");
      expect(await rowsFor(spaceId)).toHaveLength(0);
    });

    it("answers a private space's non-member as if it did not exist", async () => {
      const spaceId = await newSpace({ visibility: "private" });
      const r = await api("GET", path(spaceId), { token: stranger.token });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe("spaces/not-found");
    });

    it("does not find a deleted space, even for its owner with an existing chat", async () => {
      const spaceId = await newSpace();
      expect((await api("GET", path(spaceId), { token: owner.token })).status).toBe(201);
      await getDb().update(spaces).set({ deletedAt: new Date() }).where(eq(spaces.id, spaceId));
      const r = await api("GET", path(spaceId), { token: owner.token });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe("spaces/not-found");
    });

    it("does not find an unknown space, a malformed id, or another project's space", async () => {
      const otherProject = await createProject();
      try {
        const outsider = await createUser(otherProject);
        const foreign = await api("POST", `${base(otherProject)}/spaces`, { token: outsider.token, body: { name: "Elsewhere" } });
        for (const id of [randomUUID(), "not-a-uuid", foreign.body.id]) {
          const r = await api("GET", path(id), { token: owner.token });
          expect(r.status).toBe(404);
          expect(r.body.code).toBe("spaces/not-found");
        }
      } finally {
        await deleteProject(otherProject);
      }
    });
  });

  it("answers the same conversation on both paths", async () => {
    const spaceId = await newSpace();
    const [sdk, old] = [
      await api("GET", PATHS[0]![1](spaceId), { token: owner.token }),
      await api("GET", PATHS[1]![1](spaceId), { token: owner.token }),
    ];
    // Each open touches the caller's member row, so only its updatedAt may move between the two.
    const { updatedAt: _a, ...sdkMember } = sdk.body.currentMember;
    const { updatedAt: _b, ...oldMember } = old.body.currentMember;
    expect({ ...old.body, currentMember: oldMember }).toEqual({ ...sdk.body, currentMember: sdkMember });
  });

  it("gives everyone one conversation when they open it first at the same moment", async () => {
    // Several rounds: a single round can pass by luck when the requests happen to serialize.
    for (let round = 0; round < 5; round++) {
      const spaceId = await newSpace();
      await Promise.all([join(alice, spaceId), join(bob, spaceId)]);
      const answers = await Promise.all(
        [owner, alice, bob].flatMap((u) => PATHS.map(([, path]) => api("GET", path(spaceId), { token: u.token }))),
      );
      for (const a of answers) expect([200, 201]).toContain(a.status);
      expect(new Set(answers.map((a) => a.body.id)).size).toBe(1);
      expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
      expect(await rowsFor(spaceId)).toHaveLength(1);
    }
  });

  describe("when the winning conversation is deleted before the loser reads it", () => {
    // The real window is between two statements. This handle opens it on purpose: around each of the
    // first `losses` inserts it adds a rival row, lets the real insert lose to it, then deletes it.
    const losingDb = (losses: number) => {
      const real = getDb();
      const state = { inserts: 0 };
      const db = new Proxy(real, {
        get(target, prop) {
          if (prop !== "insert") return Reflect.get(target, prop, target);
          return (table: typeof conversations) => ({
            values: (v: typeof conversations.$inferInsert) => ({
              onConflictDoNothing: () => ({
                returning: async () => {
                  const attempt = () => real.insert(table).values(v).onConflictDoNothing().returning();
                  if (++state.inserts > losses) return attempt();
                  const [rival] = await attempt();
                  const lost = await attempt();
                  await real.delete(conversations).where(eq(conversations.id, rival!.id));
                  return lost;
                },
              }),
            }),
          });
        },
      });
      return { db, state };
    };
    const open = async (losses: number) => {
      const spaceId = await newSpace();
      const [space] = await getDb().select().from(spaces).where(eq(spaces.id, spaceId));
      const { db, state } = losingDb(losses);
      return { spaceId, state, result: runWithDb(db, () => getOrCreateSpaceConversation(space!, owner.id)) };
    };

    it("tries once more and creates it", async () => {
      const { spaceId, state, result } = await open(1);
      expect((await result).created).toBe(true);
      expect(state.inserts).toBe(2);
      expect(await rowsFor(spaceId)).toHaveLength(1);
    });

    it("answers a conflict when that happens twice", async () => {
      const { state, result } = await open(2);
      await expect(result).rejects.toMatchObject({ status: 409, code: "chat/space-conversation-changed" });
      expect(state.inserts).toBe(2);
    });
  });

  it("refuses to create a space conversation through POST /chat/conversations", async () => {
    const spaceId = await newSpace();
    for (const u of [stranger, owner]) {
      const r = await api("POST", `${B}/chat/conversations`, { token: u.token, body: { type: "space", spaceId } });
      expect(r.status).toBe(400);
      expect(r.body.field).toBe("type");
    }
    expect(await rowsFor(spaceId)).toHaveLength(0);
  });

  it("the database refuses a second space conversation, but not a group tied to the space", async () => {
    const spaceId = await newSpace();
    await getDb().insert(conversations).values({ projectId, type: "space", spaceId });
    const err = await getDb().insert(conversations).values({ projectId, type: "space", spaceId }).then(() => null, (e) => e);
    // Drizzle wraps the driver's error and keeps it as `cause`.
    expect(err?.cause).toMatchObject({ code: "23505", constraint_name: "conversations_space_unique" });
    await getDb().insert(conversations).values({ projectId, type: "group", spaceId });
    expect(await rowsFor(spaceId)).toHaveLength(2);
  });

  describe("migration 0067 over existing duplicates", () => {
    it("keeps the busiest chat made by someone in the space, detaches the others, and deletes nothing", async () => {
      const spaceId = await newSpace();
      const untouchedSpaceId = await newSpace();
      const memberSpaceId = await newSpace();
      await join(alice, memberSpaceId);
      await getDb().insert(spaceMembers).values({ projectId, spaceId: memberSpaceId, userId: bob.id, role: "member", status: "banned" });
      const statements = readFileSync("drizzle/0067_one_conversation_per_space.sql", "utf8").split("--> statement-breakpoint");
      const sql = postgres(normalizeConnString(process.env.TEST_DATABASE_URL!), { max: 1, prepare: false, onnotice: () => {} });
      const ROLLBACK = new Error("rollback");
      try {
        // All inside one rolled-back transaction, so the index is never really dropped.
        await sql.begin(async (tx) => {
          await tx`drop index conversations_space_unique`;
          const plant = async (space: string, createdAt: string, creator: TestUser) => {
            const [row] = await tx`insert into conversations (project_id, type, space_id, created_at, created_by_id, metadata)
              values (${projectId}, 'space', ${space}, ${createdAt}, ${creator.id}, '{"kept":true}') returning id`;
            await tx`insert into conversation_members (project_id, conversation_id, user_id, role)
              values (${projectId}, ${row!.id}, ${alice.id}, 'member')`;
            return row!.id as string;
          };
          const say = (convo: string) => tx`insert into chat_messages (project_id, conversation_id, user_id, content)
            values (${projectId}, ${convo}, ${alice.id}, 'hi')`;
          const oldest = await plant(spaceId, "2026-01-01", owner);
          const busiest = await plant(spaceId, "2026-01-02", owner);
          const empty = await plant(spaceId, "2026-01-03", owner);
          // A stranger's plant: older and busier than every real one, and it still loses.
          const planted = await plant(spaceId, "2025-12-01", stranger);
          // The same where the real creator is an active member and the other one is banned.
          const byMember = await plant(memberSpaceId, "2026-01-02", alice);
          const byBanned = await plant(memberSpaceId, "2026-01-01", bob);
          const single = await plant(untouchedSpaceId, "2026-01-04", stranger);
          await say(oldest); await say(busiest); await say(busiest);
          for (let i = 0; i < 3; i++) await say(planted);
          await say(byBanned);
          const all = [oldest, busiest, empty, planted, byMember, byBanned, single];

          // Twice: the repo's custom migrations are idempotent.
          for (let run = 0; run < 2; run++) for (const s of statements) await tx.unsafe(s);

          const rows = await tx`select id, type, space_id, metadata from conversations where id in ${tx(all)}`;
          const byId = new Map(rows.map((r) => [r.id as string, r]));
          expect(byId.get(busiest)).toMatchObject({ space_id: spaceId, metadata: { kept: true } });
          expect(byId.get(single)).toMatchObject({ space_id: untouchedSpaceId, metadata: { kept: true } });
          expect(byId.get(byMember)).toMatchObject({ space_id: memberSpaceId, metadata: { kept: true } });
          expect(byId.get(byBanned)).toMatchObject({
            space_id: null, metadata: { duplicateSpaceConversation: { spaceId: memberSpaceId, keptConversationId: byMember } },
          });
          for (const id of [oldest, empty, planted]) {
            expect(byId.get(id)).toMatchObject({
              type: "space", space_id: null,
              metadata: { kept: true, duplicateSpaceConversation: { spaceId, keptConversationId: busiest } },
            });
          }
          const [{ messages, members } = {} as any] = await tx`select
            (select count(*)::int from chat_messages where conversation_id in ${tx(all)}) as messages,
            (select count(*)::int from conversation_members where conversation_id in ${tx(all)}) as members`;
          expect({ messages, members }).toEqual({ messages: 7, members: 7 });
          throw ROLLBACK;
        }).catch((err) => { if (err !== ROLLBACK) throw err; });
      } finally {
        await sql.end();
      }
    });
  });

  it("a returning member is made active again without a second row", async () => {
    const spaceId = await newSpace();
    await join(alice, spaceId);
    const { body: convo } = await api("GET", PATHS[0]![1](spaceId), { token: alice.token });
    await api("DELETE", `${B}/chat/conversations/${convo.id}/leave`, { token: alice.token });
    const back = await api("GET", PATHS[0]![1](spaceId), { token: alice.token });
    expect(back.body.currentMember).toMatchObject({ isActive: true, leftAt: null });
    const rows = await getDb().select().from(conversationMembers).where(eq(conversationMembers.conversationId, convo.id));
    expect(rows).toHaveLength(1);
  });
});
