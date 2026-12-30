// Integration: a space's chat is open to exactly the people in the space. Leaving, being removed and
// being banned must end every way in: the routes, the room join, live events and push. Runs a real
// HTTP + socket.io server; REST calls go in-process and fan out through the module-global io handle.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import webpush from "web-push";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import {
  chatMessages, contentEmbeddings, conversations, conversationMembers, profiles, projectIntegrations, pushDevices, spaceMembers, spaces, stewardCases,
} from "../../src/db/schema/index.js";
import { conversationRecipientIds, findConversationAccess } from "../../src/lib/conversation-access.js";
import { closeMediationForCase, openCaucusChannels } from "../../src/lib/mediation.js";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";

type TestUser = { id: string; token: string };

let projectId: string;
let B: string;
let owner: TestUser;
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
const open: Socket[] = [];

function connect(token: string, project = projectId): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connectClient(`http://localhost:${port}`, { auth: { token }, query: { projectId: project }, transports: ["websocket"], reconnection: false });
    open.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}
/** Every event the socket receives from now on. */
function record(s: Socket) {
  const events: { event: string; payload: any }[] = [];
  s.onAny((event, payload) => events.push({ event, payload }));
  return { events, named: (name: string) => events.filter((e) => e.event === name).map((e) => e.payload) };
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const inRoom = async (conversationId: string, userId: string) =>
  (await io.in(`conversation:${conversationId}`).fetchSockets()).some((s) => s.data.userId === userId);
async function joinRoom(s: Socket, conversationId: string) {
  s.emit("join:conversation", { conversationId });
  await settle();
}

const newSpace = async (body: Record<string, unknown> = {}) =>
  (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "Space", ...body } })).body.id as string;
const joinSpace = (u: TestUser, spaceId: string) => api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
const openChat = (u: TestUser, spaceId: string) => api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token });
const send = (u: TestUser, id: string, content = "hi") => api("POST", `${B}/chat/conversations/${id}/messages`, { token: u.token, body: { content } });
const memberRow = async (conversationId: string, userId: string) => (await getDb().select().from(conversationMembers)
  .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId))))[0];

/** A space with a chat both the owner and a new member have opened, and a message from the owner. */
async function spaceChat(body: Record<string, unknown> = {}) {
  const member = await createUser(projectId);
  const spaceId = await newSpace(body);
  await joinSpace(member, spaceId);
  const convo = (await openChat(owner, spaceId)).body.id as string;
  expect((await openChat(member, spaceId)).status).toBe(200);
  const messageId = (await send(owner, convo)).body.id as string;
  return { spaceId, convo, member, messageId };
}

/** Everything a person without access must be refused, on every route behind the member gate. */
async function expectShutOut(u: TestUser, convo: string, messageId: string, answer: [number, string] = [403, "chat/not-a-member"]) {
  const C = `${B}/chat/conversations/${convo}`;
  const calls: [string, string, unknown?][] = [
    ["GET", C], ["GET", `${C}/preview`], ["GET", `${C}/members`], ["GET", `${C}/messages`],
    ["POST", `${C}/messages`, { content: "still here" }],
    ["POST", `${C}/messages/${messageId}/reactions`, { emoji: "🔥" }],
    ["PATCH", `${C}/messages/${messageId}`, { content: "x" }], ["DELETE", `${C}/messages/${messageId}`],
    ["POST", `${C}/messages/${messageId}/report`, { reason: "spam" }],
    ["POST", `${C}/read`], ["POST", `${C}/mute`, { duration: "8h" }],
    ["PATCH", C, { name: "mine" }], ["POST", `${C}/members`, { userId: u.id }],
    ["DELETE", `${C}/members/${owner.id}`], ["PATCH", `${C}/members/${owner.id}/role`, { role: "member" }],
    ["DELETE", `${C}/leave`], ["DELETE", C],
  ];
  for (const [method, path, body] of calls) {
    const r = await api(method, path, { token: u.token, ...(body ? { body } : {}) });
    expect([method, path, r.status, r.body.code]).toEqual([method, path, ...answer]);
  }
  const inbox = await api("GET", `${B}/chat/conversations`, { token: u.token });
  expect(inbox.body.conversations.map((c: any) => c.id)).not.toContain(convo);
  const unread = await api("GET", `${B}/chat/conversations/unread-count`, { token: u.token });
  expect(unread.body).toEqual({ totalUnread: 0, unreadConversationCount: 0 });
}

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  owner = await createUser(projectId);
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createApp().fetch, port: 0 }, (info) => { port = info.port; resolve(); });
  });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
});
afterEach(() => { for (const s of open.splice(0)) s.close(); });
afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

const EXITS: [string, (spaceId: string, u: TestUser) => Promise<{ status: number }>, (spaceId: string, u: TestUser) => Promise<unknown>][] = [
  ["leaving", (s, u) => api("DELETE", `${B}/spaces/${s}/leave`, { token: u.token }), (s, u) => joinSpace(u, s)],
  ["being removed", (s, u) => api("DELETE", `${B}/spaces/${s}/members/${u.id}`, { token: owner.token }), (s, u) => joinSpace(u, s)],
  ["being banned", (s, u) => api("PATCH", `${B}/spaces/${s}/members/${u.id}/ban`, { token: owner.token }),
    (s, u) => api("PATCH", `${B}/spaces/${s}/members/${u.id}/unban`, { token: owner.token })],
  // Postgres matches the id in any case; the socket rooms must too.
  ["being banned by an upper-case id", (s, u) => api("PATCH", `${B}/spaces/${s}/members/${u.id.toUpperCase()}/ban`, { token: owner.token }),
    (s, u) => api("PATCH", `${B}/spaces/${s}/members/${u.id}/unban`, { token: owner.token })],
];

describe.each(EXITS)("%s the space", (_label, exit, comeBack) => {
  it("ends the chat everywhere, and coming back restores it", async () => {
    const { spaceId, convo, member, messageId } = await spaceChat();
    const [theirs, theirInbox, ownerSock] = [await connect(member.token), await connect(member.token), await connect(owner.token)];
    await joinRoom(theirs, convo);
    await joinRoom(ownerSock, convo);
    expect(await inRoom(convo, member.id)).toBe(true);
    const [seen, inbox, room] = [record(theirs), record(theirInbox), record(ownerSock)];

    expect((await exit(spaceId, member)).status).toBe(200);
    await settle();
    // Told once each: the room, the open chat, and a device that never opened it.
    const left = [{ conversationId: convo, userId: member.id }];
    expect(room.named("member:left")).toEqual(left);
    expect(seen.named("member:left")).toEqual(left);
    expect(inbox.named("member:left")).toEqual(left);
    expect(await inRoom(convo, member.id)).toBe(false);
    expect(await memberRow(convo, member.id)).toMatchObject({ isActive: false, leftAt: expect.any(Date) });

    await expectShutOut(member, convo, messageId);

    await joinRoom(theirs, convo);
    expect(await inRoom(convo, member.id)).toBe(false);
    seen.events.length = 0; inbox.events.length = 0;
    const said = await send(owner, convo, "after they left");
    await api("POST", `${B}/chat/conversations/${convo}/messages/${said.body.id}/reactions`, { token: owner.token, body: { emoji: "🔥" } });
    ownerSock.emit("typing:start", { conversationId: convo });
    await settle(600);
    expect(room.named("message:created")).toHaveLength(1); // the events did go out
    expect(seen.events).toEqual([]);
    expect(inbox.events).toEqual([]);

    await comeBack(spaceId, member);
    expect((await openChat(member, spaceId)).body.currentMember).toMatchObject({ isActive: true, leftAt: null });
    expect((await send(member, convo, "back")).status).toBe(201);
    await joinRoom(theirs, convo);
    expect(await inRoom(convo, member.id)).toBe(true);
  });
});

it("an upper-case id does not get past the rule that an owner cannot be banned", async () => {
  const spaceId = await newSpace();
  const r = await api("PATCH", `${B}/spaces/${spaceId}/members/${owner.id.toUpperCase()}/ban`, { token: await signToken((await createUser(projectId)).id, "visitor", true) });
  expect([r.status, r.body.code]).toEqual([403, "spaces/cannot-ban-owner"]);
});

describe("a chat member row that outlived the space membership", () => {
  it.each(["none", "pending", "banned", "rejected"] as const)("grants nothing with a space membership of: %s", async (status) => {
    const { spaceId, convo, member, messageId } = await spaceChat();
    const where = and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, member.id));
    if (status === "none") await getDb().delete(spaceMembers).where(where);
    else await getDb().update(spaceMembers).set({ status }).where(where);
    // Even marked as the chat's admin and its creator.
    await getDb().update(conversationMembers).set({ role: "admin" }).where(eq(conversationMembers.userId, member.id));
    await getDb().update(conversations).set({ createdById: member.id }).where(eq(conversations.id, convo));
    await send(owner, convo, "unread");

    await expectShutOut(member, convo, messageId);
    const sock = await connect(member.token);
    await joinRoom(sock, convo);
    expect(await inRoom(convo, member.id)).toBe(false);
    const seen = record(sock);
    await send(owner, convo);
    await settle();
    expect(seen.events).toEqual([]);

    const C = `${B}/chat/conversations/${convo}`;
    const roster = await api("GET", `${C}/members`, { token: owner.token });
    expect(roster.body.data.map((m: any) => m.userId)).toEqual([owner.id]);
    expect((await api("GET", C, { token: owner.token })).body.memberCount).toBe(1);
  });

  it("gets no push", async () => {
    const { spaceId, convo, member } = await spaceChat();
    await settle(); // the push for that first message is fire-and-forget; let it find no device
    const keys = webpush.generateVAPIDKeys();
    await getDb().insert(projectIntegrations).values({ projectId, name: "vapid", data: { ...keys, subject: "mailto:t@x" } });
    await getDb().insert(pushDevices).values({
      projectId, userId: member.id, platform: "web", subscription: { endpoint: `https://push.example/${member.id}`, keys: { p256dh: "p", auth: "a" } },
    });
    const spy = vi.spyOn(webpush, "sendNotification").mockResolvedValue({} as any);
    try {
      await send(owner, convo);
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1)); // push works while they are in
      await getDb().delete(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, member.id)));
      await send(owner, convo);
      await settle(600);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("finds nothing through semantic search or the RLS self-access policies", async () => {
    const { spaceId, member, messageId } = await spaceChat();
    const authUserId = crypto.randomUUID();
    await getDb().update(profiles).set({ authUserId }).where(eq(profiles.id, member.id));
    const embedding = [1, ...new Array(1023).fill(0)];
    await getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId: messageId, embedding }).onConflictDoNothing();
    const search = async () => ((await getDb().execute(sql`
      select source_id from match_content(${projectId}::uuid, ${JSON.stringify(embedding)}::vector, 50, null, null, ${member.id}::uuid, false, true)`)) as any[])
      .map((r) => r.source_id);
    const rls = () => getDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: authUserId })}, true), set_config('request.jwt.claim.sub', ${authUserId}, true)`);
      await tx.execute(sql`set local role authenticated`); // the table owner bypasses RLS; this role does not
      return ((await tx.execute(sql`select id from chat_messages`)) as any[]).map((r) => r.id);
    });
    expect(await search()).toContain(messageId);
    expect(await rls()).toEqual([messageId]);
    await getDb().delete(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, member.id)));
    expect(await search()).not.toContain(messageId);
    expect(await rls()).toEqual([]);
  });
});

// The rule is written twice: lib/conversation-access.ts for the app, space_chat_open_to() (migration 0069)
// for search and RLS. Every case goes through both.
describe("the TypeScript and SQL access rules agree", () => {
  type Case = { type?: "group"; row?: "inactive" | "absent"; owns?: true; status?: "active" | "pending" | "banned" | "rejected"; deleted?: true; detached?: true; open: boolean };
  const CASES: [string, Case][] = [
    ["owner without a member row", { owns: true, open: true }],
    ["active member", { status: "active", open: true }],
    ["active member who left the chat", { status: "active", row: "inactive", open: false }],
    ["active member who never opened the chat", { status: "active", row: "absent", open: false }],
    ["pending", { status: "pending", open: false }],
    ["banned", { status: "banned", open: false }],
    ["rejected", { status: "rejected", open: false }],
    ["left the space", { row: "inactive", open: false }],
    ["never in the space, with a chat row", { open: false }],
    ["never in either", { row: "absent", open: false }],
    ["owner of a deleted space", { owns: true, deleted: true, open: false }],
    ["active member of a deleted space", { status: "active", deleted: true, open: false }],
    ["chat with no space", { owns: true, status: "active", detached: true, open: false }],
    ["group", { type: "group", open: true }],
    ["group they left", { type: "group", row: "inactive", open: false }],
    ["group tied to a space they are banned from", { type: "group", status: "banned", open: true }],
  ];
  it.each(CASES)("%s", async (_label, k) => {
    const u = await createUser(projectId);
    const [space] = await getDb().insert(spaces).values({
      projectId, name: "S", shortId: crypto.randomUUID().slice(0, 12), userId: k.owns ? u.id : owner.id, deletedAt: k.deleted ? new Date() : null,
    }).returning();
    if (k.status) await getDb().insert(spaceMembers).values({ projectId, spaceId: space!.id, userId: u.id, role: "member", status: k.status });
    const [convo] = await getDb().insert(conversations).values({ projectId, type: k.type ?? "space", spaceId: k.detached ? null : space!.id }).returning();
    if (k.row !== "absent") await getDb().insert(conversationMembers).values({ projectId, conversationId: convo!.id, userId: u.id, isActive: k.row !== "inactive" });

    const [inSql] = (await getDb().execute(sql`select exists (
      select 1 from conversation_members cm where cm.conversation_id = ${convo!.id}::uuid and cm.user_id = ${u.id}::uuid
        and cm.is_active and space_chat_open_to(cm.conversation_id, cm.user_id)) as open`)) as any[];
    expect({
      app: !!(await findConversationAccess(projectId, convo!.id, u.id)),
      recipients: (await conversationRecipientIds(convo!.id)).includes(u.id),
      sql: inSql.open,
    }).toEqual({ app: k.open, recipients: k.open, sql: k.open });
  });
});

describe("a database failure while access is ending", () => {
  const membershipId = async (spaceId: string, u: TestUser) =>
    (await getDb().select().from(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, u.id))))[0]!.id;
  // Each call is built before anything ends, so a retry sends the very same request.
  const ENDINGS: [string, (spaceId: string, u: TestUser) => Promise<[string, string, string]>][] = [
    ["leave", async (s, u) => ["DELETE", `${B}/spaces/${s}/leave`, u.token]],
    ["remove by membership id", async (s, u) => ["DELETE", `${B}/spaces/${s}/members/${await membershipId(s, u)}`, owner.token]],
    ["ban by membership id", async (s, u) => ["PATCH", `${B}/spaces/${s}/members/${await membershipId(s, u)}/ban`, owner.token]],
    ["delete the space", async (s) => ["DELETE", `${B}/spaces/${s}`, owner.token]],
  ];
  const boom = () => { throw new Error("forced failure"); };
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(ENDINGS)("%s: a failure after the write undoes it, and a retry finishes the job", async (label, build) => {
    const { spaceId, convo, member } = await spaceChat();
    const [method, path, token] = await build(spaceId, member);
    const sock = await connect(member.token);
    await joinRoom(sock, convo);
    const db = getDb();
    const real = db.transaction.bind(db);
    // The first read after the write fails. Every ending has one.
    let wrote = false;
    vi.spyOn(db, "transaction").mockImplementationOnce(((fn: any) => real((tx) =>
      fn(new Proxy(tx, { get: (t, p) => {
        if (p === "select" && wrote) return boom;
        if (p === "insert" || p === "update" || p === "delete") wrote = true;
        return Reflect.get(t, p, t);
      } })))) as any);

    expect((await api(method, path, { token })).status).toBe(500);
    expect((await send(member, convo, "still in")).status).toBe(201); // nothing was committed

    expect((await api(method, path, { token })).status).toBe(200);
    expect(await inRoom(convo, member.id)).toBe(false);
    expect((await send(member, convo)).status).toBe(label === "delete the space" ? 404 : 403);
  });

  it.each(ENDINGS)("%s: nothing after the commit can keep the socket in the room", async (_label, build) => {
    const { spaceId, convo, member } = await spaceChat();
    const [method, path, token] = await build(spaceId, member);
    const sock = await connect(member.token);
    await joinRoom(sock, convo);
    const db = getDb();
    const real = db.transaction.bind(db);
    let committed = false;
    vi.spyOn(db, "transaction").mockImplementationOnce((async (fn: any) => {
      const result = await real(fn);
      committed = true;
      for (const m of ["select", "update", "insert", "delete", "execute"] as const) vi.spyOn(db, m).mockImplementation(boom as any);
      return result;
    }) as any);

    await api(method, path, { token });
    vi.restoreAllMocks();
    expect(committed).toBe(true);
    expect(await inRoom(convo, member.id)).toBe(false);
  });
});

describe("a space chat nobody can be in", () => {
  it("a chat with no space is closed to its members and its creator", async () => {
    const [planter, guest] = await Promise.all([createUser(projectId), createUser(projectId)]);
    const [convo] = await getDb().insert(conversations).values({ projectId, type: "space", createdById: planter.id }).returning();
    await getDb().insert(conversationMembers).values([
      { projectId, conversationId: convo!.id, userId: planter.id, role: "admin" },
      { projectId, conversationId: convo!.id, userId: guest.id, role: "member" },
    ]);
    const [msg] = await getDb().insert(chatMessages).values({ projectId, conversationId: convo!.id, userId: owner.id, content: "x" }).returning();
    for (const u of [planter, guest]) {
      await expectShutOut(u, convo!.id, msg!.id);
      const sock = await connect(u.token);
      await joinRoom(sock, convo!.id);
      expect(await inRoom(convo!.id, u.id)).toBe(false);
    }
  });

  it("deleting the space closes its chat to everyone, owner included, and empties the room", async () => {
    const { spaceId, convo, member, messageId } = await spaceChat();
    // The owner is in every test's chats: start their unread count at zero, then add one from this chat.
    await getDb().update(conversationMembers).set({ lastReadAt: new Date() }).where(eq(conversationMembers.userId, owner.id));
    await send(member, convo, "unread for the owner");
    const sock = await connect(member.token);
    await joinRoom(sock, convo);
    expect((await api("DELETE", `${B}/spaces/${spaceId}`, { token: owner.token })).status).toBe(200);
    expect(await io.in(`conversation:${convo}`).fetchSockets()).toHaveLength(0);
    for (const u of [owner, member]) {
      await expectShutOut(u, convo, messageId, [404, "chat/conversation-not-found"]); // as a deleted chat answers
      const again = await connect(u.token);
      await joinRoom(again, convo);
      expect(await inRoom(convo, u.id)).toBe(false);
    }
    const [row] = await getDb().select().from(spaces).where(eq(spaces.id, spaceId));
    expect(row!.deletedAt).not.toBeNull();
  });
});

describe("admin rights in a space's chat come from the space", () => {
  it("whoever opened the chat first, stored as its admin, gains nothing", async () => {
    const planter = await createUser(projectId);
    const other = await createUser(projectId);
    const spaceId = await newSpace({ postingPermission: "admins" });
    await joinSpace(planter, spaceId);
    await joinSpace(other, spaceId);
    const convo = (await openChat(planter, spaceId)).body.id;
    await openChat(other, spaceId);
    await getDb().update(conversationMembers).set({ role: "admin" }).where(eq(conversationMembers.userId, planter.id));

    const C = `${B}/chat/conversations/${convo}`;
    for (const [method, path, body] of [
      ["DELETE", C], ["PATCH", C, { name: "mine" }], ["POST", `${C}/members`, { userId: other.id }],
      ["DELETE", `${C}/members/${other.id}`], ["PATCH", `${C}/members/${other.id}/role`, { role: "admin" }],
    ] as [string, string, unknown?][]) {
      const r = await api(method, path, { token: planter.token, ...(body ? { body } : {}) });
      expect([method, path, r.status, r.body.code]).toEqual([method, path, 403, "chat/not-admin"]);
    }
    expect((await send(planter, convo)).body.code).toBe("chat/posting-restricted");
    // And nothing tells a client otherwise.
    expect((await api("GET", C, { token: planter.token })).body.currentMember.role).toBe("member");
    const inbox = await api("GET", `${B}/chat/conversations`, { token: planter.token });
    expect(inbox.body.conversations[0].currentMember.role).toBe("member");
    const roster = await api("GET", `${C}/members`, { token: planter.token });
    expect(roster.body.data.find((m: any) => m.userId === planter.id).role).toBe("member");
  });

  it("a space admin has them at once, and loses them with the role", async () => {
    const { spaceId, convo, member } = await spaceChat();
    const C = `${B}/chat/conversations/${convo}`;
    const rename = () => api("PATCH", C, { token: member.token, body: { name: "Renamed" } });
    const setRole = (role: string) => api("PATCH", `${B}/spaces/${spaceId}/members/${member.id}/role`, { token: owner.token, body: { role } });
    expect((await rename()).status).toBe(403);
    await setRole("admin");
    expect((await rename()).status).toBe(200);
    await setRole("moderator");
    expect((await rename()).status).toBe(403);
    expect((await api("DELETE", C, { token: member.token })).status).toBe(403);
    await setRole("admin");
    expect((await api("DELETE", C, { token: member.token })).status).toBe(200);
  });

  it("only people in the space can be added, and roles are changed in the space", async () => {
    const { spaceId, convo, member } = await spaceChat();
    const stranger = await createUser(projectId);
    const C = `${B}/chat/conversations/${convo}`;
    const add = (u: TestUser) => api("POST", `${C}/members`, { token: owner.token, body: { userId: u.id, role: "admin" } });
    const refused = await add(stranger);
    expect([refused.status, refused.body.code]).toEqual([403, "chat/space-not-member"]);
    expect(await memberRow(convo, stranger.id)).toBeUndefined();
    await joinSpace(stranger, spaceId);
    const added = await add(stranger);
    expect([added.status, added.body.role]).toEqual([201, "member"]);
    const role = await api("PATCH", `${C}/members/${member.id}/role`, { token: owner.token, body: { role: "admin" } });
    expect([role.status, role.body.code]).toEqual([400, "chat/space-role"]);
  });

  it("the owner keeps the chat after leaving, having no membership to lose", async () => {
    const { spaceId, convo } = await spaceChat();
    await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: owner.token });
    expect((await send(owner, convo)).status).toBe(201);
  });
});

describe("leaving an ordinary group", () => {
  it.each(["leave", "removal"])("%s takes their open device out of the room", async (how) => {
    const bob = await createUser(projectId);
    const { body: group } = await api("POST", `${B}/chat/conversations`, { token: owner.token, body: { type: "group", name: "G", memberIds: [bob.id] } });
    const sock = await connect(bob.token);
    await joinRoom(sock, group.id);
    const seen = record(sock);
    const C = `${B}/chat/conversations/${group.id}`;
    const r = how === "leave" ? await api("DELETE", `${C}/leave`, { token: bob.token }) : await api("DELETE", `${C}/members/${bob.id}`, { token: owner.token });
    expect(r.status).toBe(200);
    await send(owner, group.id);
    await settle();
    expect(seen.events).toEqual([{ event: "member:left", payload: { conversationId: group.id, userId: bob.id } }]);
  });

  it("the creator of a group can still delete it without being its admin", async () => {
    const { body: group } = await api("POST", `${B}/chat/conversations`, { token: owner.token, body: { type: "group", name: "G" } });
    await getDb().update(conversationMembers).set({ role: "member" }).where(eq(conversationMembers.conversationId, group.id));
    expect((await api("DELETE", `${B}/chat/conversations/${group.id}`, { token: owner.token })).status).toBe(200);
  });
});

describe("member:joined when someone opens the space's chat", () => {
  it("goes out once, with the user and without mute state, and again only after they left", async () => {
    const { spaceId, convo } = await spaceChat();
    const carol = await createUser(projectId);
    await joinSpace(carol, spaceId);
    const sock = await connect(owner.token);
    await joinRoom(sock, convo);
    const seen = record(sock);

    await Promise.all([openChat(carol, spaceId), openChat(carol, spaceId)]);
    await openChat(carol, spaceId);
    await settle();
    expect(seen.named("member:joined")).toHaveLength(1);
    const [{ conversationId, member }] = seen.named("member:joined");
    expect(conversationId).toBe(convo);
    expect(member).toMatchObject({ userId: carol.id, role: "member", isActive: true, user: { id: carol.id } });
    expect(member).not.toHaveProperty("mutedUntil");
    expect(member).not.toHaveProperty("mutedForever");

    await api("DELETE", `${B}/chat/conversations/${convo}/leave`, { token: carol.token });
    await openChat(carol, spaceId);
    await settle();
    expect(seen.named("member:joined")).toHaveLength(2);
  });
});

describe("closing a mediation channel with lock-leave", () => {
  it("takes the dropped party's open device out of the room", async () => {
    const party = await createUser(projectId);
    const [kase] = await getDb().insert(stewardCases).values({ projectId, complainantId: party.id }).returning();
    const [convo] = await openCaucusChannels({ id: kase!.id, projectId, complainantId: party.id, respondentId: null, asymmetry: false }, owner.id);
    const sock = await connect(party.token);
    await joinRoom(sock, convo!.id);
    expect(await inRoom(convo!.id, party.id)).toBe(true);
    const seen = record(sock);
    await closeMediationForCase(projectId, kase!.id, "lock-leave");
    await settle();
    expect(seen.named("member:left")).toEqual([{ conversationId: convo!.id, userId: party.id }]);
    expect(await inRoom(convo!.id, party.id)).toBe(false);
  });
});

describe("socket hardening", () => {
  it("does not leave someone in the room who was banned while their join was in progress", async () => {
    const { spaceId, convo, member } = await spaceChat();
    const sock = await connect(member.token);
    // Open the gap between the access check and the join on purpose, and ban them inside it.
    const [serverSide] = [...io.sockets.sockets.values()].filter((s) => s.data.userId === member.id);
    const join = serverSide!.join.bind(serverSide);
    let banned = 0;
    serverSide!.join = async (rooms) => {
      banned = (await api("PATCH", `${B}/spaces/${spaceId}/members/${member.id}/ban`, { token: owner.token })).status;
      await join(rooms);
    };
    await joinRoom(sock, convo);
    await vi.waitFor(() => expect(banned).toBe(200));
    await settle();
    expect(await inRoom(convo, member.id)).toBe(false);
  });

  it("relays typing only from a socket in the room", async () => {
    const { convo, member } = await spaceChat();
    const stranger = await createUser(projectId);
    const [ownerSock, memberSock, strangerSock] = [await connect(owner.token), await connect(member.token), await connect(stranger.token)];
    await joinRoom(ownerSock, convo);
    await joinRoom(strangerSock, convo); // refused
    const seen = record(ownerSock);
    for (const s of [strangerSock, memberSock]) for (const e of ["typing:start", "typing:stop"]) s.emit(e, { conversationId: convo });
    await settle();
    expect(seen.events).toEqual([]);
    await joinRoom(memberSock, convo);
    memberSock.emit("typing:start", { conversationId: convo });
    await settle();
    expect(seen.events).toEqual([{ event: "typing:start", payload: { userId: member.id, conversationId: convo } }]);
  });

  it("refuses a token minted for another project, and takes one from before the claim", async () => {
    const other = await createProject();
    try {
      await expect(connect(owner.token, other)).rejects.toMatchObject({ message: "unauthorized" });
      expect((await connect(await signToken(owner.id))).connected).toBe(true);
    } finally {
      await deleteProject(other);
    }
  });
});
