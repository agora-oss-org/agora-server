// Integration: who may post in a space's chat, who learns of a mute, what "read" means, and what reaches
// someone who does not have the chat open. Runs a real HTTP + socket.io server and a webhook receiver.
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import { INBOX_NEWER_LIMIT } from "../../src/lib/chat-messages.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { chatMessages, conversationMembers, conversations, profiles, projects, reports, spaceMembers, spaces } from "../../src/db/schema/index.js";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";

type TestUser = { id: string; token: string };

let projectId: string;
let B: string;
let owner: TestUser;
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
let receiver: http.Server;
const hooks: string[] = []; // raw webhook bodies
const open: Socket[] = [];

function connect(u: TestUser): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connectClient(`http://localhost:${port}`, { auth: { token: u.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    open.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}
function record(s: Socket) {
  const events: { event: string; payload: any }[] = [];
  s.onAny((event, payload) => events.push({ event, payload }));
  return events;
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
async function joinRoom(s: Socket, conversationId: string) {
  s.emit("join:conversation", { conversationId });
  await settle();
}

const newSpace = async (body: Record<string, unknown> = {}) =>
  (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "Space", ...body } })).body.id as string;
const patchSpace = (id: string, body: Record<string, unknown>) => api("PATCH", `${B}/spaces/${id}`, { token: owner.token, body });
const setRole = (spaceId: string, u: TestUser, role: string) =>
  api("PATCH", `${B}/spaces/${spaceId}/members/${u.id}/role`, { token: owner.token, body: { role } });
const openChat = (u: TestUser, spaceId: string) => api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token });
const C = (id: string) => `${B}/chat/conversations/${id}`;
const get = (u: TestUser, path: string) => api("GET", path, { token: u.token });
const send = (u: TestUser, id: string, content = "hi", extra = {}) => api("POST", `${C(id)}/messages`, { token: u.token, body: { content, ...extra } });
const read = (u: TestUser, id: string, body?: unknown) => api("POST", `${C(id)}/read`, { token: u.token, ...(body ? { body } : {}) });
const inboxRow = async (u: TestUser, id: string) => (await get(u, `${B}/chat/conversations?limit=100`)).body.conversations.find((x: any) => x.id === id);
const badge = async (u: TestUser) => (await get(u, `${B}/chat/conversations/unread-count`)).body;
const outcome = (r: { status: number; body: any }) => (r.status === 201 ? 201 : [r.status, r.body.code]);
const REFUSED = [403, "chat/posting-restricted"];

async function spaceMember(spaceId: string, role?: string): Promise<TestUser> {
  const u = await createUser(projectId);
  await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  if (role) await setRole(spaceId, u, role);
  await openChat(u, spaceId);
  return u;
}
async function group(...members: TestUser[]) {
  return (await api("POST", `${B}/chat/conversations`, { token: owner.token, body: { type: "group", name: "G", memberIds: members.map((m) => m.id) } })).body.id as string;
}

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  owner = await createUser(projectId);
  receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => { hooks.push(body); res.end("{}"); });
  });
  await new Promise<void>((r) => receiver.listen(0, r));
  await getDb().update(projects).set({
    webhookUrl: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`, webhookSecret: "s",
    webhookEvents: ["message.created.complete", "space.updated.complete"],
  }).where(eq(projects.id, projectId));
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createApp().fetch, port: 0 }, (info) => { port = info.port; resolve(); });
  });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
});
afterEach(() => { setStorageForTest(null); for (const s of open.splice(0)) s.close(); });
afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (receiver) await new Promise<void>((r) => receiver.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

describe("who may post in a space's chat", () => {
  it("admins only: members are refused; the owner, admins and moderators are not", async () => {
    const spaceId = await newSpace({ postingPermission: "admins" });
    const [member, moderator, admin] = [await spaceMember(spaceId), await spaceMember(spaceId, "moderator"), await spaceMember(spaceId, "admin")];
    const id = (await openChat(owner, spaceId)).body.id;
    expect(outcome(await send(member, id))).toEqual(REFUSED);
    for (const u of [moderator, admin, owner]) {
      expect(outcome(await send(u, id))).toBe(201);
      // The same answer the space gives for posts.
      expect((await get(u, `${B}/spaces/${spaceId}/membership/me`)).body.permissions.canPost).toBe(true);
    }
    expect((await get(member, `${B}/spaces/${spaceId}/membership/me`)).body.permissions.canPost).toBe(false);
    // A moderator may post, and is still not the chat's admin.
    expect((await get(moderator, C(id))).body.currentMember.role).toBe("member");
    await setRole(spaceId, moderator, "member");
    expect(outcome(await send(moderator, id))).toEqual(REFUSED);
  });

  it("follows the space at once, in every response and in the open chat", async () => {
    const spaceId = await newSpace();
    const member = await spaceMember(spaceId);
    const id = (await openChat(owner, spaceId)).body.id;
    const sock = await connect(member);
    await joinRoom(sock, id);
    const seen = record(sock);
    const shown = async () => {
      const renamed = await api("PATCH", C(id), { token: owner.token, body: { name: "Chat" } });
      const all = [(await openChat(member, spaceId)).body, (await get(member, C(id))).body, (await get(member, `${C(id)}/preview`)).body, await inboxRow(member, id), renamed.body];
      return [...new Set(all.map((b) => b.postingPermission))];
    };
    expect(outcome(await send(member, id))).toBe(201);
    expect(await shown()).toEqual(["members"]);

    expect((await patchSpace(spaceId, { postingPermission: "admins" })).status).toBe(200);
    expect(outcome(await send(member, id))).toEqual(REFUSED);
    expect(await shown()).toEqual(["admins"]);

    // "anyone" still means anyone in the space.
    await patchSpace(spaceId, { postingPermission: "anyone" });
    expect(outcome(await send(member, id))).toBe(201);
    expect(await shown()).toEqual(["members"]);
    expect(outcome(await send(await createUser(projectId), id))).toEqual([403, "chat/not-a-member"]);

    await patchSpace(spaceId, { postingPermission: "members" }); // the same thing to a chat
    await patchSpace(spaceId, { name: "Renamed" });
    await settle();
    expect(seen.filter((e) => e.event === "conversation:updated" && "postingPermission" in e.payload).map((e) => e.payload))
      .toEqual([{ id, postingPermission: "admins" }, { id, postingPermission: "members" }]);
  });

  it("the rule stored on the conversation decides nothing for a space, and everything for a group", async () => {
    const spaceId = await newSpace();
    const member = await spaceMember(spaceId);
    const id = (await openChat(member, spaceId)).body.id;
    await getDb().update(conversations).set({ postingPermission: "admins" }).where(eq(conversations.id, id));
    expect(outcome(await send(member, id))).toBe(201);

    const g = await group(member);
    await getDb().update(conversations).set({ postingPermission: "admins", spaceId }).where(eq(conversations.id, g)); // tied to an open space
    expect(outcome(await send(member, g))).toEqual(REFUSED);
    expect((await get(member, C(g))).body.postingPermission).toBe("admins");
  });
});

describe("mute state is private", () => {
  const MUTE = /muted(Until|Forever)|muted_(until|forever)/;

  it("is on the caller's own row and in nothing anyone else receives", async () => {
    const spaceId = await newSpace();
    const [muter, other, late] = [await spaceMember(spaceId), await spaceMember(spaceId), await createUser(projectId)];
    const id = (await openChat(owner, spaceId)).body.id;
    const sockets = await Promise.all([owner, muter, other].map(connect));
    for (const s of sockets) await joinRoom(s, id);
    const inboxOnly = await connect(other);
    const seen = [...sockets, inboxOnly].map(record);
    hooks.length = 0;

    expect((await api("POST", `${C(id)}/mute`, { token: muter.token, body: { duration: "8h" } })).body.currentMember.mutedUntil).toEqual(expect.any(String));
    // Everything that makes an event, by and about the person who muted.
    const said = (await send(muter, id, "one")).body;
    await send(owner, id, "two", { quotedMessageId: said.id, parentMessageId: said.id });
    await api("PATCH", `${C(id)}/messages/${said.id}`, { token: muter.token, body: { content: "edited" } });
    await api("POST", `${C(id)}/messages/${said.id}/reactions`, { token: other.token, body: { emoji: "🔥" } });
    await api("DELETE", `${C(id)}/messages/${said.id}`, { token: muter.token });
    await api("PATCH", C(id), { token: owner.token, body: { name: "N" } });
    await patchSpace(spaceId, { postingPermission: "admins" });
    await read(muter, id);
    await api("POST", `${B}/spaces/${spaceId}/join`, { token: late.token });
    await openChat(late, spaceId);
    await api("DELETE", `${C(id)}/leave`, { token: muter.token });
    const back = await openChat(muter, spaceId); // member:joined for a row that still carries the mute
    const readded = await api("POST", `${C(id)}/members`, { token: owner.token, body: { userId: muter.id } });
    const g = await group(other); // conversation:created
    await send(owner, g);
    await api("POST", `${C(g)}/members`, { token: owner.token, body: { userId: muter.id } }); // and again, with a member row
    const bad = (await send(owner, id, "bad")).body.id;
    const report = await api("POST", `${B}/reports`, { token: muter.token, body: { targetType: "message", targetId: bad, reason: "spam" } });
    expect(report.status).toBe(201);
    const [{ id: reportId }] = await getDb().select().from(reports).where(eq(reports.targetId, bad)) as [{ id: string }];
    const moderator = await spaceMember(spaceId, "moderator");
    expect((await api("PATCH", `${B}/spaces/${spaceId}/chat/reports/${reportId}`, { token: moderator.token, body: { actions: ["remove-message"] } })).status).toBe(200);
    await settle(500);

    expect(back.body.currentMember.mutedUntil).toEqual(expect.any(String)); // it was there to leak
    const names = new Set(seen.flat().map((e) => e.event));
    for (const name of ["message:created", "message:updated", "message:deleted", "message:removed", "message:reaction", "thread:reply_count", "conversation:updated", "conversation:created", "member:joined", "member:left"]) {
      expect(names).toContain(name);
    }
    // One exception: the preview sent to someone added to a group holds their own row, in their own room.
    const own = seen[1]!.filter((e) => e.event === "conversation:created");
    expect(own.map((e) => e.payload.currentMember.userId)).toEqual([muter.id]);
    for (const e of own) delete e.payload.currentMember;
    expect(JSON.stringify(seen)).not.toMatch(MUTE);
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.join()).not.toMatch(MUTE);

    expect(JSON.stringify(readded.body)).not.toMatch(MUTE);
    for (const viewer of [muter, other, owner]) {
      const { data } = (await get(viewer, `${C(id)}/members`)).body;
      expect(data.filter((m: any) => MUTE.test(JSON.stringify(m))).map((m: any) => m.userId)).toEqual([viewer.id]);
    }
    for (const viewer of [other, owner]) {
      for (const body of [(await get(viewer, C(id))).body, (await get(viewer, `${C(id)}/preview`)).body, await inboxRow(viewer, id), (await openChat(viewer, spaceId)).body]) {
        expect(body.currentMember).toMatchObject({ userId: viewer.id, mutedUntil: null, mutedForever: false });
        const { currentMember: _own, ...rest } = body;
        expect(JSON.stringify(rest)).not.toMatch(MUTE);
      }
    }
    for (const body of [(await get(muter, C(id))).body, (await get(muter, `${C(id)}/preview`)).body, await inboxRow(muter, id)]) {
      expect(body.currentMember.mutedUntil).toEqual(expect.any(String));
    }
  });

  it("changing someone's role in a group does not answer their mute", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    await api("POST", `${C(g)}/mute`, { token: bob.token, body: { duration: "forever" } });
    const r = await api("PATCH", `${C(g)}/members/${bob.id}/role`, { token: owner.token, body: { role: "admin" } });
    expect([r.status, r.body.role]).toEqual([200, "admin"]);
    expect(JSON.stringify(r.body)).not.toMatch(MUTE);
  });

  it("is not readable over RLS either (migration 0072, safe to run again)", async () => {
    const [bob, carol] = [await createUser(projectId), await createUser(projectId)];
    const g = await group(bob, carol);
    const authUserId = crypto.randomUUID();
    await getDb().update(profiles).set({ authUserId }).where(eq(profiles.id, bob.id));
    const asBob = (columns: string) => getDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: authUserId })}, true), set_config('request.jwt.claim.sub', ${authUserId}, true)`);
      await tx.execute(sql`set local role authenticated`); // the table owner bypasses RLS and grants
      return (await tx.execute(sql`select ${sql.raw(columns)} from conversation_members where conversation_id = ${g}::uuid`)) as any[];
    });
    const can = async (role: string, column: string) =>
      ((await getDb().execute(sql`select has_column_privilege(${role}, 'conversation_members', ${column}, 'select') as ok`)) as any)[0].ok;
    const check = async () => {
      for (const role of ["anon", "authenticated"]) for (const c of ["muted_until", "muted_forever"]) expect([role, c, await can(role, c)]).toEqual([role, c, false]);
      const rows = await asBob("id, project_id, conversation_id, user_id, role, last_read_at, is_active, left_at, created_at, updated_at");
      expect(rows.map((r) => r.user_id).sort()).toEqual([owner.id, bob.id, carol.id].sort());
      for (const c of ["muted_until", "muted_forever", "*"]) {
        const err = await asBob(c).then(() => null, (e) => e);
        expect([c, err?.cause?.code]).toEqual([c, "42501"]); // permission denied
      }
    };
    await check(); // as the migrations left it
    const file = readFileSync(new URL("../../drizzle/0072_private_mute_state.sql", import.meta.url), "utf8");
    for (const s of file.split("--> statement-breakpoint")) if (s.trim()) await getDb().execute(sql.raw(s));
    await check();
  });
});

describe("marking a conversation read", () => {
  const position = async (id: string, u: TestUser) => ((await getDb().execute(sql`
    select last_read_at::text as at from conversation_members where conversation_id = ${id}::uuid and user_id = ${u.id}::uuid`)) as any)[0].at as string | null;
  const createdAt = async (messageId: string) => ((await getDb().execute(sql`select created_at::text as at from chat_messages where id = ${messageId}::uuid`)) as any)[0].at as string;

  it("reads up to the message and no further, and never backwards", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    const ids: string[] = [];
    for (const t of ["one", "two", "three"]) ids.push((await send(owner, g, t)).body.id);

    expect((await read(bob, g, { messageId: ids[1] })).body).toEqual({ success: true });
    expect(await position(g, bob)).toBe(await createdAt(ids[1]!)); // to the microsecond
    expect((await inboxRow(bob, g)).unreadCount).toBe(1);
    expect(await badge(bob)).toEqual({ totalUnread: 1, unreadConversationCount: 1 });

    await read(bob, g, { messageId: ids[0] });
    expect(await position(g, bob)).toBe(await createdAt(ids[1]!));

    await read(bob, g); // an older client: everything
    expect(await badge(bob)).toEqual({ totalUnread: 0, unreadConversationCount: 0 });
    const everything = await position(g, bob);
    await read(bob, g, { messageId: ids[2] });
    expect(await position(g, bob)).toBe(everything);
  });

  it("a thread reply after the last top-level message is neither unread nor the inbox's last message", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    const top = (await send(owner, g, "top")).body.id;
    await send(owner, g, "reply", { parentMessageId: top });
    expect(await inboxRow(bob, g)).toMatchObject({ unreadCount: 1, lastMessage: { id: top } });
    expect(await badge(bob)).toEqual({ totalUnread: 1, unreadConversationCount: 1 });
    await read(bob, g, { messageId: top }); // the newest message the SDK's list holds
    expect((await inboxRow(bob, g)).unreadCount).toBe(0);
    expect((await get(bob, `${C(g)}/preview`)).body).toMatchObject({ unreadCount: 0, lastMessage: { id: top } });
    expect(await badge(bob)).toEqual({ totalUnread: 0, unreadConversationCount: 0 });
  });

  it("a deleted message is not unread, and the inbox shows none of it", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    const id = (await send(owner, g, "secret")).body.id;
    await api("DELETE", `${C(g)}/messages/${id}`, { token: owner.token });
    expect(await inboxRow(bob, g)).toMatchObject({ unreadCount: 0, lastMessage: { id, content: null } });
    expect((await badge(bob)).totalUnread).toBe(0);
  });

  it("refuses a broken body instead of reading everything", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    await send(owner, g);
    const post = (body?: string) => fetch(`http://localhost:${port}${C(g)}/read`, {
      method: "POST", headers: { authorization: `Bearer ${bob.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body }),
    });
    for (const body of ['{"messageId":', "null", "[]x"]) expect([body, (await post(body)).status]).toEqual([body, 400]);
    expect(await position(g, bob)).toBeNull();
    expect((await post()).status).toBe(200);
    expect(await position(g, bob)).not.toBeNull();
  });

  it("refuses a message that is not in this conversation, and changes nothing", async () => {
    const bob = await createUser(projectId);
    const [g, elsewhere, notHis] = [await group(bob), await group(bob), await group()];
    await send(owner, g);
    const other = await createProject();
    try {
      const outsider = await createUser(other);
      const foreign = (await api("POST", `${base(other)}/chat/conversations`, { token: outsider.token, body: { type: "group", name: "X" } })).body.id;
      const inOtherProject = (await api("POST", `${base(other)}/chat/conversations/${foreign}/messages`, { token: outsider.token, body: { content: "x" } })).body.id;
      for (const messageId of [(await send(owner, elsewhere)).body.id, (await send(owner, notHis)).body.id, inOtherProject, crypto.randomUUID()]) {
        const r = await read(bob, g, { messageId });
        expect([r.status, r.body.code]).toEqual([404, "chat/message-not-found"]);
      }
    } finally {
      await deleteProject(other);
    }
    for (const messageId of ["nope", 7, null]) {
      const r = await read(bob, g, { messageId });
      expect([r.status, r.body.code, r.body.field]).toEqual([400, "chat/invalid-body", "messageId"]);
    }
    expect(await position(g, bob)).toBeNull();
    expect((await read(await createUser(projectId), g)).body.code).toBe("chat/not-a-member");
  });
});

describe("the inbox preview", () => {
  it("counts the members with access, and only other people's visible messages as unread", async () => {
    const spaceId = await newSpace();
    const [ann, ben] = [await spaceMember(spaceId), await spaceMember(spaceId)];
    const id = (await openChat(owner, spaceId)).body.id;
    await send(ann, id, "my own");
    await send(ben, id, "counts");
    const deleted = (await send(ben, id, "deleted")).body.id;
    const removed = (await send(ben, id, "removed")).body.id;
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.id, deleted));
    await getDb().update(chatMessages).set({ moderationStatus: "removed" }).where(eq(chatMessages.id, removed));

    for (const p of [(await get(ann, `${C(id)}/preview`)).body, await inboxRow(ann, id)]) expect(p).toMatchObject({ unreadCount: 1, memberCount: 3 });
    expect(await badge(ann)).toEqual({ totalUnread: 1, unreadConversationCount: 1 });

    // A row that outlived the space membership is not a member.
    await getDb().delete(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, ben.id)));
    expect((await get(ann, `${C(id)}/preview`)).body.memberCount).toBe(2);
  });

  it("a new conversation's event carries the count", async () => {
    const bob = await createUser(projectId);
    const seen = record(await connect(bob));
    await group(bob, await createUser(projectId));
    await settle();
    expect(seen.map((e) => [e.event, e.payload.memberCount])).toEqual([["conversation:created", 3]]);
  });
});

describe("a conversation in a response carries the count and the caller's row", () => {
  it("after an edit", async () => {
    const g = await group(await createUser(projectId));
    const r = await api("PATCH", C(g), { token: owner.token, body: { name: "New" } });
    expect(r.body).toMatchObject({ name: "New", memberCount: 2, currentMember: { userId: owner.id, role: "admin", mutedForever: false } });
  });

  it("when a direct chat is created and when it is found", async () => {
    const [bob, carol] = [await createUser(projectId), await createUser(projectId)];
    const direct = (u: TestUser, other: TestUser) => api("POST", `${B}/chat/conversations/direct`, { token: u.token, body: { userId: other.id } });
    for (const [u, other, status] of [[bob, carol, 201], [bob, carol, 200], [carol, bob, 200]] as const) {
      const r = await direct(u, other);
      expect(r.status).toBe(status);
      expect(r.body).toMatchObject({ type: "direct", memberCount: 2, currentMember: { userId: u.id, isActive: true } });
    }
  });

  it("when a group is created: the preview the creator would fetch, as the SDK puts it in the inbox", async () => {
    const [creator, bob] = [await createUser(projectId), await createUser(projectId)];
    const r = await api("POST", `${B}/chat/conversations`, { token: creator.token, body: { type: "group", name: "Crew", memberIds: [bob.id] } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      type: "group", name: "Crew", createdById: creator.id, memberCount: 2, unreadCount: 0, lastMessage: null,
      currentMember: { userId: creator.id, role: "admin", isActive: true }, otherMembers: [{ id: bob.id }],
    });
    expect(r.body).toEqual((await get(creator, `${C(r.body.id)}/preview`)).body);
  });
});

describe("someone added to an existing conversation", () => {
  const add = (g: string, u: TestUser, token = owner.token) => api("POST", `${C(g)}/members`, { token, body: { userId: u.id } });

  it("gets the preview they would fetch themselves, once, and nobody else gets one", async () => {
    const [bob, dana, bystander] = [await createUser(projectId), await createUser(projectId), await createUser(projectId)];
    const g = await group(bob);
    await api("POST", `${C(g)}/mute`, { token: owner.token, body: { duration: "forever" } });
    const visible = (await send(bob, g, "visible")).body.id;
    await api("POST", `${C(g)}/messages/${visible}/reactions`, { token: owner.token, body: { emoji: "🔥" } });
    const removed = (await send(bob, g, "removed words")).body.id;
    await getDb().update(chatMessages).set({ moderationStatus: "removed" }).where(eq(chatMessages.id, removed));
    const [danaSees, bobSees, ownerSees, bystanderSees] = (await Promise.all([dana, bob, owner, bystander].map(connect))).map(record);

    // The admin adding them is a project admin, who does see removed messages.
    expect((await add(g, dana, await signToken(owner.id, "visitor", true))).status).toBe(201);
    const fetched = (await get(dana, `${C(g)}/preview`)).body;
    expect((await add(g, dana)).status).toBe(201); // already in: not news
    await settle();
    expect(danaSees!.map((e) => e.event)).toEqual(["conversation:created"]);
    const { payload } = danaSees![0]!;
    expect(payload).toMatchObject({
      id: g, memberCount: 3, unreadCount: 1, currentMember: { userId: dana.id, role: "member", isActive: true, mutedForever: false },
      lastMessage: { id: visible, content: "visible", userReactions: [], reactionCounts: { "🔥": 1 } },
    });
    expect(payload).toEqual(fetched);
    const { currentMember: _own, ...rest } = payload;
    expect(JSON.stringify(rest)).not.toMatch(/muted/);
    for (const events of [bobSees, ownerSees, bystanderSees]) expect(events!.filter((e) => e.event === "conversation:created")).toEqual([]);
  });

  it("is told again on coming back, without the words of a deleted last message", async () => {
    const bob = await createUser(projectId);
    const g = await group(bob);
    const id = (await send(owner, g, "secret words", { metadata: { k: "secret meta" } })).body.id;
    await api("DELETE", `${C(g)}/messages/${id}`, { token: owner.token });
    await api("DELETE", `${C(g)}/leave`, { token: bob.token });
    const seen = record(await connect(bob));
    await add(g, bob);
    await settle();
    expect(seen.map((e) => e.event)).toEqual(["conversation:created"]);
    expect(seen[0]!.payload).toMatchObject({ unreadCount: 0, lastMessage: { id, content: null, mentions: [], metadata: {} } });
    expect(JSON.stringify(seen)).not.toContain("secret");
  });

  it("is not told in a space's chat, nor when the add is refused", async () => {
    const spaceId = await newSpace();
    const [stranger, joined] = [await createUser(projectId), await createUser(projectId)];
    await api("POST", `${B}/spaces/${spaceId}/join`, { token: joined.token });
    const id = (await openChat(owner, spaceId)).body.id;
    const g = await group(joined);
    const seen = (await Promise.all([stranger, joined].map(connect))).map(record);
    expect(outcome(await add(id, stranger))).toEqual([403, "chat/space-not-member"]);
    expect(outcome(await add(id, joined))).toBe(201);
    expect(outcome(await add(g, stranger, joined.token))).toEqual([403, "chat/not-admin"]);
    await settle();
    expect(seen.flat()).toEqual([]);
  });
});

describe("a conversation that is gone", () => {
  type Ending = (ids: { id: string; spaceId: string }) => Promise<{ status: number }>;
  const ENDINGS: [string, Ending][] = [
    ["deleting the chat", ({ id }) => api("DELETE", C(id), { token: owner.token })],
    ["deleting the space", ({ spaceId }) => api("DELETE", `${B}/spaces/${spaceId}`, { token: owner.token })],
  ];

  it.each(ENDINGS)("%s tells everyone who had access once, and nobody else", async (_label, end) => {
    const spaceId = await newSpace();
    const [member, left, banned, outlived] = [await spaceMember(spaceId), await spaceMember(spaceId), await spaceMember(spaceId), await spaceMember(spaceId)];
    const never = await createUser(projectId);
    const id = (await openChat(owner, spaceId)).body.id;
    await send(owner, id, "secret words");
    await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: left.token });
    await api("PATCH", `${B}/spaces/${spaceId}/members/${banned.id}/ban`, { token: owner.token });
    await getDb().delete(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, outlived.id)));

    const inRoom = await connect(member);
    await joinRoom(inRoom, id);
    const told = [inRoom, await connect(member), await connect(owner)].map(record); // the last two never opened it
    const notTold = (await Promise.all([left, banned, outlived, never].map(connect))).map(record);

    expect((await end({ id, spaceId })).status).toBe(200);
    await settle();
    for (const events of told) expect(events).toEqual([{ event: "conversation:deleted", payload: { conversationId: id } }]);
    for (const events of notTold) expect(events).toEqual([]);
    expect(await io.in(`conversation:${id}`).fetchSockets()).toHaveLength(0);
  });

  it("a refused delete tells nobody", async () => {
    const spaceId = await newSpace();
    const [member, moderator] = [await spaceMember(spaceId), await spaceMember(spaceId, "moderator")];
    const id = (await openChat(owner, spaceId)).body.id;
    const seen = record(await connect(owner));
    for (const u of [member, moderator]) {
      expect((await api("DELETE", C(id), { token: u.token })).status).toBe(403);
      expect((await api("DELETE", `${B}/spaces/${spaceId}`, { token: u.token })).status).toBe(403);
    }
    await settle();
    expect(seen).toEqual([]);
    expect(outcome(await send(member, id))).toBe(201);
  });

  it("deleting a space whose chat was never opened works", async () => {
    const spaceId = await newSpace();
    expect((await api("DELETE", `${B}/spaces/${spaceId}`, { token: owner.token })).status).toBe(200);
    expect((await getDb().select().from(spaces).where(eq(spaces.id, spaceId)))[0]!.deletedAt).not.toBeNull();
  });
});

/** A space's chat with the space's owner, an author and a member in it. */
async function scene() {
  const spaceId = await newSpace();
  const [author, member] = [await spaceMember(spaceId), await spaceMember(spaceId)];
  return { spaceId, author, member, id: (await openChat(owner, spaceId)).body.id as string };
}
/** People who were in the space's chat and are not any more (left, removed, banned, a chat row that outlived the
 *  space membership), and someone who never was. */
async function withoutAccess(spaceId: string): Promise<TestUser[]> {
  const [left, removed, banned, outlived] = [await spaceMember(spaceId), await spaceMember(spaceId), await spaceMember(spaceId), await spaceMember(spaceId)];
  await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: left.token });
  await api("DELETE", `${B}/spaces/${spaceId}/members/${removed.id}`, { token: owner.token });
  await api("PATCH", `${B}/spaces/${spaceId}/members/${banned.id}/ban`, { token: owner.token });
  await getDb().delete(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, outlived.id)));
  return [left, removed, banned, outlived, await createUser(projectId)];
}

describe("editing the message an inbox shows", () => {
  const edit = (u: TestUser, id: string, messageId: string, body: Record<string, unknown>) => api("PATCH", `${C(id)}/messages/${messageId}`, { token: u.token, body });

  it("tells everyone with access once, with the payload the open chat gets, and nobody else", async () => {
    const s = await scene();
    const outsiders = await withoutAccess(s.spaceId);
    // Their role lets them read more elsewhere, and is no membership.
    const [admin, steward] = [await createUser(projectId), await createUser(projectId)];
    const staff = [{ ...admin, token: await signToken(admin.id, "visitor", true) }, { ...steward, token: await signToken(steward.id, "visitor", false, true) }];
    const messageId = (await send(s.author, s.id, "old words", { metadata: { k: 1 } })).body.id;
    const inRoom = await connect(s.member); // in the conversation's room and in its own
    await joinRoom(inRoom, s.id);
    const told = [inRoom, await connect(s.member), await connect(owner)].map(record); // the last two never opened it
    const notTold = (await Promise.all([...outsiders, ...staff].map(connect))).map(record);

    const r = await edit(s.author, s.id, messageId, { content: "new words" });
    expect(r.status).toBe(200);
    await settle();
    const payload = { messageId, conversationId: s.id, content: "new words", gif: null, mentions: [], metadata: { k: 1 }, editedAt: r.body.editedAt };
    for (const events of told) expect(events).toEqual([{ event: "message:updated", payload }]);
    for (const events of notTold) expect(events).toEqual([]);
  });

  it("tells inboxes while fewer than the limit are newer; past it, and for a thread reply, only the open chat", async () => {
    const s = await scene();
    const [old, recent] = [(await send(s.author, s.id, "old")).body.id, (await send(s.author, s.id, "recent")).body.id];
    for (let i = 1; i < INBOX_NEWER_LIMIT; i++) await send(s.author, s.id, `newer ${i}`);
    const reply = (await send(s.author, s.id, "reply", { parentMessageId: recent })).body.id;
    const inRoom = await connect(s.member);
    await joinRoom(inRoom, s.id);
    const [room, inbox] = [record(inRoom), record(await connect(s.member))];
    for (const messageId of [old, recent, reply]) expect((await edit(s.author, s.id, messageId, { content: `edited ${messageId}` })).status).toBe(200);
    await settle();
    const got = (events: ReturnType<typeof record>) => events.map((e) => [e.event, e.payload.messageId, e.payload.content]);
    expect(got(room)).toEqual([old, recent, reply].map((id) => ["message:updated", id, `edited ${id}`]));
    expect(got(inbox)).toEqual([["message:updated", recent, `edited ${recent}`]]);
  });

  it("a refused edit tells nobody: a deleted message, a removed one, someone else's", async () => {
    const s = await scene();
    const [deleted, removed, kept] = [(await send(s.author, s.id)).body.id, (await send(s.author, s.id)).body.id, (await send(s.author, s.id)).body.id];
    await api("DELETE", `${C(s.id)}/messages/${deleted}`, { token: s.author.token });
    await getDb().update(chatMessages).set({ moderationStatus: "removed" }).where(eq(chatMessages.id, removed));
    const inRoom = await connect(s.member);
    await joinRoom(inRoom, s.id);
    const seen = [inRoom, await connect(owner)].map(record);
    expect(outcome(await edit(s.author, s.id, deleted, { content: "back" }))).toEqual([400, "chat/message-deleted"]);
    expect(outcome(await edit(s.author, s.id, removed, { content: "back" }))).toEqual([400, "chat/message-removed"]);
    expect(outcome(await edit(s.member, s.id, kept, { content: "mine" }))).toEqual([403, "chat/not-author"]);
    await settle();
    expect(seen.flat()).toEqual([]);
  });

  it.each([
    ["the chat", (s: { id: string }) => C(s.id)],
    ["the space", (s: { spaceId: string }) => `${B}/spaces/${s.spaceId}`],
  ])("tells nobody once %s is deleted", async (_label, path) => {
    const s = await scene();
    const messageId = (await send(s.author, s.id)).body.id;
    expect((await api("DELETE", path(s), { token: owner.token })).status).toBe(200);
    const seen = (await Promise.all([owner, s.author, s.member].map(connect))).map(record);
    expect(outcome(await edit(s.author, s.id, messageId, { content: "late" }))).toEqual([404, "chat/conversation-not-found"]);
    await settle();
    expect(seen.flat()).toEqual([]);
  });

  it("does not reach someone who left a group", async () => {
    const [bob, carol] = [await createUser(projectId), await createUser(projectId)];
    const g = await group(bob, carol);
    const messageId = (await send(bob, g)).body.id;
    await api("DELETE", `${C(g)}/leave`, { token: carol.token });
    const [carolSees, ownerSees] = (await Promise.all([carol, owner].map(connect))).map(record);
    expect((await edit(bob, g, messageId, { content: "after" })).status).toBe(200);
    await settle();
    expect(carolSees).toEqual([]);
    expect(ownerSees!.map((e) => e.payload.content)).toEqual(["after"]);
  });
});

describe("hiding the message an inbox shows", () => {
  type Hide = (at: { id: string; spaceId: string; author: TestUser; messageId: string }) => Promise<{ status: number }>;
  const reported = async (at: { messageId: string }) =>
    (await api("POST", `${B}/reports`, { token: owner.token, body: { targetType: "message", targetId: at.messageId, reason: "spam" } })).body.id as string;
  const byAuthor: Hide = ({ id, author, messageId }) => api("DELETE", `${C(id)}/messages/${messageId}`, { token: author.token });
  const byModerator: Hide = async (at) =>
    api("PATCH", `${B}/spaces/${at.spaceId}/chat/reports/${await reported(at)}`, { token: owner.token, body: { actions: ["remove-message"] } });
  const byProjectAdmin: Hide = async (at) =>
    api("PATCH", `${B}/reports/${await reported(at)}/resolve`, { token: await signToken((await createUser(projectId)).id, "visitor", true), body: { action: "removed" } });
  const bySteward: Hide = async ({ messageId }) => {
    const token = await signToken((await createUser(projectId)).id, "visitor", false, true);
    const opened = await api("POST", `${B}/steward/cases`, { token, body: { subjectType: "message", subjectId: messageId, summary: "x" } });
    return api("POST", `${B}/steward/cases/${opened.body.id}/escalate`, { token, body: {} });
  };
  const PATHS: [string, string, Hide][] = [
    ["its author deletes it", "message:deleted", byAuthor],
    ["a space moderator removes it", "message:removed", byModerator],
    ["a project admin removes it", "message:removed", byProjectAdmin],
    ["a steward removes it", "message:removed", bySteward],
  ];
  const hiddenOnly = (events: ReturnType<typeof record>) => events.filter((e) => e.event === "message:deleted" || e.event === "message:removed");
  it.each(PATHS)("when %s, everyone with access is told once, by ids only, and nobody else", async (_label, event, hide) => {
    const s = await scene();
    const outsiders = await withoutAccess(s.spaceId);
    const messageId = (await send(s.author, s.id, "secret words", { metadata: { k: "secret meta" } })).body.id;

    const inRoom = await connect(s.member); // in the conversation's room and in its own
    await joinRoom(inRoom, s.id);
    const told = [inRoom, await connect(s.member), await connect(owner)].map(record); // the last two never opened it
    const notTold = (await Promise.all(outsiders.map(connect))).map(record);

    expect((await hide({ ...s, messageId })).status).toBe(200);
    await settle();
    const payload = { messageId, conversationId: s.id, ...(event === "message:deleted" ? { userDeletedAt: expect.any(String) } : {}) };
    for (const events of told) expect(hiddenOnly(events)).toEqual([{ event, payload }]);
    expect(JSON.stringify(told.map(hiddenOnly))).not.toContain("secret");
    for (const events of notTold) expect(events).toEqual([]);
  });

  it.each(PATHS)("when it is a much older message or a thread reply and %s, only the open chat is told", async (_label, event, hide) => {
    const s = await scene();
    const older = (await send(s.author, s.id, "older")).body.id;
    let newest = "";
    for (let i = 0; i < INBOX_NEWER_LIMIT; i++) newest = (await send(s.author, s.id, `newer ${i}`)).body.id;
    const reply = (await send(s.author, s.id, "reply", { parentMessageId: newest })).body.id; // the latest of all, and in no inbox
    const inRoom = await connect(s.member);
    await joinRoom(inRoom, s.id);
    const [room, inbox] = [record(inRoom), record(await connect(s.member))];
    for (const messageId of [older, reply]) expect((await hide({ ...s, messageId })).status).toBe(200);
    await settle();
    expect(hiddenOnly(room).map((e) => [e.event, e.payload.messageId])).toEqual([[event, older], [event, reply]]);
    expect(hiddenOnly(inbox)).toEqual([]);
  });

  it("follows what the inbox shows: later replies and removed messages do not count, later deleted ones do", async () => {
    const s = await scene();
    const old = (await send(s.author, s.id, "0")).body.id;
    const [first, second, third] = [(await send(s.author, s.id, "1")).body.id, (await send(s.author, s.id, "2")).body.id, (await send(s.author, s.id, "3")).body.id];
    await send(s.author, s.id, "reply", { parentMessageId: first });
    const inbox = record(await connect(s.member));
    const shown = async () => (await inboxRow(s.member, s.id)).lastMessage;

    expect((await byModerator({ ...s, messageId: third })).status).toBe(200);
    expect(await shown()).toMatchObject({ id: second, content: "2" }); // a removed one gives way to the one before
    await byAuthor({ ...s, messageId: second });
    expect(await shown()).toMatchObject({ id: second, content: null }); // a deleted one keeps its place, blank
    await byAuthor({ ...s, messageId: second }); // again: not news
    for (let i = 3; i < INBOX_NEWER_LIMIT; i++) await send(s.author, s.id, "more");
    await byAuthor({ ...s, messageId: first }); // one short of the limit: the reply and the removed one are not counted
    await send(s.author, s.id, "one more");
    await byAuthor({ ...s, messageId: old }); // past it, with the deleted ones counted
    await settle();
    expect(hiddenOnly(inbox).map((e) => [e.event, e.payload.messageId]))
      .toEqual([["message:removed", third], ["message:deleted", second], ["message:deleted", first]]);
  });

  it("reaches an inbox that shows an older message, because its upload was slow and it was announced last", async () => {
    const s = await scene();
    const inbox = record(await connect(s.member));
    let finish!: () => void;
    const uploaded = new Promise<void>((r) => { finish = r; });
    setStorageForTest({ put: async () => { await uploaded; return "https://api.test/slow"; }, publicUrl: () => "", move: async () => true, get: async () => null, remove: async () => {} });
    const form = new FormData();
    form.set("content", "slow");
    form.set("files", new File(["x"], "a.txt", { type: "text/plain" }));
    const sending = fetch(`http://localhost:${port}${C(s.id)}/messages`, { method: "POST", headers: { authorization: `Bearer ${s.author.token}` }, body: form });
    let slow: string | undefined;
    for (let i = 0; i < 100 && !slow; i++) {
      await settle(20);
      slow = (await getDb().select({ id: chatMessages.id }).from(chatMessages).where(eq(chatMessages.conversationId, s.id)))[0]?.id;
    }
    const quick = (await send(s.author, s.id, "quick")).body.id;
    finish();
    expect((await sending).status).toBe(201);
    await settle();
    expect(inbox.filter((e) => e.event === "message:created").map((e) => e.payload.id)).toEqual([quick, slow]); // so the row shows the slow one
    expect((await inboxRow(s.member, s.id)).lastMessage.id).toBe(quick);

    expect((await byAuthor({ ...s, messageId: slow! })).status).toBe(200);
    await settle();
    expect(hiddenOnly(inbox).map((e) => [e.event, e.payload.messageId])).toEqual([["message:deleted", slow]]);
  });

  it("a steward's escalation of a removed message announces nothing and keeps the first removal's record", async () => {
    const s = await scene();
    const messageId = (await send(s.author, s.id)).body.id;
    const removal = async () => {
      const [m] = await getDb().select().from(chatMessages).where(eq(chatMessages.id, messageId));
      return [m!.moderationStatus, m!.moderationReason, m!.moderatedById, m!.moderatedAt];
    };
    const inbox = record(await connect(s.member));
    expect((await byModerator({ ...s, messageId })).status).toBe(200);
    const first = await removal();
    expect(first[2]).toBe(owner.id);
    const token = await signToken((await createUser(projectId)).id, "visitor", false, true);
    const opened = await api("POST", `${B}/steward/cases`, { token, body: { subjectType: "message", subjectId: messageId, summary: "x" } });
    for (const reason of ["mine", "again"]) { // the second is a repeated escalation
      const r = await api("POST", `${B}/steward/cases/${opened.body.id}/escalate`, { token, body: { reason } });
      expect([r.status, r.body.state, r.body.outcome]).toEqual([200, "closed", "escalated"]);
    }
    expect(await removal()).toEqual(first);
    await settle();
    expect(hiddenOnly(inbox)).toHaveLength(1);

    // A message that is not there is still a 404.
    const missing = await api("POST", `${B}/steward/cases`, { token, body: { subjectType: "message", subjectId: crypto.randomUUID(), summary: "x" } });
    expect(outcome(await api("POST", `${B}/steward/cases/${missing.body.id}/escalate`, { token, body: {} }))).toEqual([404, "steward/subject-not-found"]);
  });

  it("removed together with a ban, the banned author hears that they are out and not of the removal", async () => {
    const s = await scene();
    const messageId = (await send(s.author, s.id)).body.id;
    const reportId = await reported({ messageId });
    const inRoom = await connect(s.author);
    await joinRoom(inRoom, s.id);
    const authorSees = [inRoom, await connect(s.author)].map(record);
    const memberSees = record(await connect(s.member));
    expect((await api("PATCH", `${B}/spaces/${s.spaceId}/chat/reports/${reportId}`, { token: owner.token, body: { actions: ["remove-message", "ban-user"] } })).status).toBe(200);
    await settle();
    for (const events of authorSees) expect(events).toEqual([{ event: "member:left", payload: { conversationId: s.id, userId: s.author.id } }]);
    expect(memberSees.map((e) => e.event)).toEqual(["message:removed"]);
  });

  it("reaches the other person of a direct chat, and nobody who left a group", async () => {
    const [bob, carol] = [await createUser(projectId), await createUser(projectId)];
    const direct = (await api("POST", `${B}/chat/conversations/direct`, { token: bob.token, body: { userId: carol.id } })).body.id;
    const g = await group(bob, carol);
    await api("DELETE", `${C(g)}/leave`, { token: carol.token });
    const sent = [(await send(bob, direct)).body.id, (await send(bob, g)).body.id];
    const seen = record(await connect(carol));
    await byAuthor({ id: direct, spaceId: "", author: bob, messageId: sent[0] });
    await byAuthor({ id: g, spaceId: "", author: bob, messageId: sent[1] });
    await settle();
    expect(seen.map((e) => [e.event, e.payload.messageId])).toEqual([["message:deleted", sent[0]]]);
  });

  it.each([
    ["the chat", (s: { id: string }) => C(s.id)],
    ["the space", (s: { spaceId: string }) => `${B}/spaces/${s.spaceId}`],
  ])("tells nobody once %s is deleted", async (_label, path) => {
    const s = await scene();
    const messageId = (await send(s.author, s.id)).body.id;
    expect((await api("DELETE", path(s), { token: owner.token })).status).toBe(200);
    const seen = (await Promise.all([owner, s.author, s.member].map(connect))).map(record);
    expect((await byAuthor({ ...s, messageId })).status).toBe(404);
    expect((await bySteward({ ...s, messageId })).status).toBe(200); // still removed, for the record
    await settle();
    expect(seen.flat()).toEqual([]);
  });
});

it("a project admin who is a plain member may post where admins only may, as with posts", async () => {
  const spaceId = await newSpace({ postingPermission: "admins" });
  const member = await spaceMember(spaceId);
  const id = (await openChat(member, spaceId)).body.id;
  expect(outcome(await send({ id: member.id, token: await signToken(member.id, "visitor", true) }, id))).toBe(201);
  // But never without being in the chat.
  const outside = await createUser(projectId);
  expect(outcome(await send({ id: outside.id, token: await signToken(outside.id, "visitor", true) }, id))).toEqual([403, "chat/not-a-member"]);
  expect(await getDb().select().from(conversationMembers).where(eq(conversationMembers.userId, outside.id))).toEqual([]);
});
