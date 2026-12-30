// Integration: an author deletes a chat message. The row and its words stay for moderation review, and
// nothing of them reaches anyone through chat, search or RLS, the author included. Real HTTP + socket.io
// server for the events; REST calls go in-process.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import {
  chatMessageReactions, chatMessages, contentEmbeddings, conversationMembers, files, pendingEmbeddings, profiles, reports, spaceMembers,
} from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { api, createProject, createUser, deleteProject, base } from "./helpers.js";

type TestUser = { id: string; token: string };
const ORIGINAL_MODE = env.CONTENT_DELETE_MODE;
const setMode = (mode: string) => { (env as { CONTENT_DELETE_MODE: string }).CONTENT_DELETE_MODE = mode; };
const app = createApp();
let projectId: string;
let B: string;
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
const open: Socket[] = [];

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  await new Promise<void>((ok) => { server = serve({ fetch: app.fetch, port: 0 }, (i) => { port = i.port; ok(); }); });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
});
afterEach(() => { setMode(ORIGINAL_MODE); setStorageForTest(null); while (open.length) open.pop()!.close(); });
afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

const settle = () => new Promise((r) => setTimeout(r, 300));
const M = (convo: string) => `${B}/chat/conversations/${convo}/messages`;
const send = (u: TestUser, convo: string, body: Record<string, unknown> = { content: "hi" }) => api("POST", M(convo), { token: u.token, body });
const del = (u: TestUser, convo: string, id: string) => api("DELETE", `${M(convo)}/${id}`, { token: u.token });
const react = (u: TestUser, convo: string, id: string, emoji = "🔥") => api("POST", `${M(convo)}/${id}/reactions`, { token: u.token, body: { emoji } });
const report = (u: TestUser, id: string) => api("POST", `${B}/reports`, { token: u.token, body: { targetType: "message", targetId: id, reason: "harassment" } });
const row = async (id: string) => (await getDb().select().from(chatMessages).where(eq(chatMessages.id, id)))[0]!;
const outcome = (r: { status: number; body: any }) => [r.status, r.body.code];
const join = async (u: TestUser, spaceId: string) => {
  await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  return (await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token })).body.id as string;
};

/** A space's chat with its owner (who moderates it), an author and a member. */
async function scene() {
  const [owner, author, member] = await Promise.all([1, 2, 3].map(() => createUser(projectId))) as [TestUser, TestUser, TestUser];
  const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "S" } })).body.id as string;
  let convo = "";
  for (const u of [owner, author, member]) convo = await join(u, spaceId);
  return { owner, author, member, spaceId, convo };
}

// Every part of a message that says something, each recognisable in a response.
const LEAK = /cruelwords|crueltag|cruelgif|cruelfile/;
const GIF = { id: "g", url: "https://giphy.com/cruelgif", gifUrl: "https://media.giphy.com/cruelgif.gif", gifPreviewUrl: "https://media.giphy.com/cruelgif-s.gif", altText: "cruelgif", aspectRatio: "1.5" };
async function fullMessage(s: { author: TestUser; owner: TestUser; convo: string }) {
  const sent = await send(s.author, s.convo, {
    content: "cruelwords", gif: GIF, metadata: { k: "crueltag" }, mentions: [{ type: "user", id: s.owner.id, username: "x" }],
  });
  expect(sent.status).toBe(201);
  expect(sent.body.mentions).toHaveLength(1);
  const id = sent.body.id as string;
  await getDb().insert(files).values({ projectId, userId: s.author.id, chatMessageId: id, type: "document", originalPath: `https://api.test/${projectId}/cruelfile.pdf` });
  return id;
}

describe.each(["hard", "soft"])("deleting a message with CONTENT_DELETE_MODE=%s", (mode) => {
  it("keeps the row, words, files and stored objects, and serves none of it to anyone in the chat", async () => {
    setMode(mode);
    const removedObjects: string[] = [];
    setStorageForTest({ put: async () => "", publicUrl: () => "", remove: async (keys) => { removedObjects.push(...keys); } });
    const s = await scene();
    const id = await fullMessage(s);
    const quote = (await send(s.member, s.convo, { content: "re", quotedMessageId: id })).body.id;
    const reply = (await send(s.member, s.convo, { content: "reply", parentMessageId: id })).body.id;
    const sock = connectClient(`http://localhost:${port}`, { auth: { token: s.member.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    open.push(sock);
    await new Promise<void>((ok, no) => { sock.on("connect", ok); sock.on("connect_error", no); });
    const events: [string, any][] = [];
    sock.onAny((event, payload) => events.push([event, payload]));
    sock.emit("join:conversation", { conversationId: s.convo });
    await settle();

    const r = await del(s.author, s.convo, id);
    expect([r.status, r.body]).toEqual([200, { success: true }]);
    await settle();
    const stored = await row(id);
    expect(events).toEqual([["message:deleted", { messageId: id, conversationId: s.convo, userDeletedAt: stored.userDeletedAt!.toISOString() }]]);

    expect(stored).toMatchObject({ content: "cruelwords", metadata: { k: "crueltag" }, gif: { id: "g" }, mentions: [{ id: s.owner.id }], moderationStatus: null });
    expect(await getDb().select().from(files).where(eq(files.chatMessageId, id))).toHaveLength(1);
    expect(removedObjects).toEqual([]);

    const blank = { id, content: null, gif: null, mentions: [], metadata: {}, threadReplyCount: 1 };
    for (const u of [s.author, s.member, s.owner]) {
      const get = async (path: string) => (await api("GET", `${B}/chat/conversations${path}`, { token: u.token })).body;
      const list = await get(`/${s.convo}/messages`);
      const [deleted, quoting] = [id, quote].map((x) => list.messages.find((m: any) => m.id === x));
      expect(deleted).toMatchObject(blank);
      expect(deleted).not.toHaveProperty("files");
      expect(deleted.userDeletedAt).toBeTruthy();
      expect(quoting.quotedMessage).toMatchObject(blank);
      expect(quoting.quotedMessage).not.toHaveProperty("files");
      const thread = await get(`/${s.convo}/messages?parentId=${id}`);
      expect(thread.messages).toMatchObject([{ id: reply, content: "reply", parentMessage: blank }]);
      expect(JSON.stringify([list, thread, await get(""), await get(`/${s.convo}/preview`)])).not.toMatch(LEAK);
    }
  });
});

describe("a deleted message", () => {
  it("as the newest one, leaves the inbox a blank preview and no unread", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    await del(s.author, s.convo, id);
    const preview = (await api("GET", `${B}/chat/conversations/${s.convo}/preview`, { token: s.member.token })).body;
    expect(preview).toMatchObject({ unreadCount: 0, lastMessage: { id, content: null, metadata: {}, mentions: [] } });
    expect(JSON.stringify(preview)).not.toMatch(LEAK);
  });

  it("can be deleted only by its author, and again without effect", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    for (const u of [s.member, s.owner]) expect(outcome(await del(u, s.convo, id))).toEqual([403, "chat/not-author"]);
    expect((await row(id)).userDeletedAt).toBeNull();
    await del(s.author, s.convo, id);
    const first = (await row(id)).userDeletedAt;
    expect(await del(s.author, s.convo, id)).toMatchObject({ status: 200, body: { success: true } });
    expect((await row(id)).userDeletedAt).toEqual(first);
    expect(outcome(await del(s.member, s.convo, id))).toEqual([403, "chat/not-author"]);
  });

  it("can't be quoted, replied to, reacted to or given a file; one's own reaction can be taken back", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    await react(s.member, s.convo, id);
    await del(s.author, s.convo, id);
    for (const u of [s.author, s.member]) {
      expect(outcome(await send(u, s.convo, { content: "x", quotedMessageId: id }))).toEqual([400, "chat/invalid-quote"]);
      expect(outcome(await send(u, s.convo, { content: "x", parentMessageId: id }))).toEqual([400, "chat/invalid-parent"]);
      expect(outcome(await react(u, s.convo, id, "👍"))).toEqual([404, "chat/message-not-found"]);
    }
    expect(await row(id)).toMatchObject({ threadReplyCount: 0, reactionCounts: { "🔥": 1 } });
    expect((await react(s.member, s.convo, id)).body).toEqual({ reactionCounts: {}, userReactions: [], delta: -1 });
    expect((await react(s.member, s.convo, id)).status).toBe(404);
    expect(await getDb().select().from(chatMessageReactions).where(eq(chatMessageReactions.messageId, id))).toHaveLength(0);

    setStorageForTest({ put: async () => "https://api.test/late", publicUrl: () => "", remove: async () => {} });
    const form = new FormData();
    form.append("file", new File(["x"], "late.txt", { type: "text/plain" }));
    form.append("chatMessageId", id);
    const res = await app.request(`${B}/storage`, { method: "POST", headers: { authorization: `Bearer ${s.author.token}` }, body: form });
    expect(outcome({ status: res.status, body: await res.json() })).toEqual([403, "storage/message-not-yours"]);
  });

  it("deleted while its files were still uploading, is answered and broadcast blank", async () => {
    const s = await scene();
    const sock = connectClient(`http://localhost:${port}`, { auth: { token: s.member.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    open.push(sock);
    await new Promise<void>((ok, no) => { sock.on("connect", ok); sock.on("connect_error", no); });
    const created: any[] = [];
    sock.on("message:created", (m) => created.push(m));
    setStorageForTest({
      put: async () => {
        const [m] = await getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, s.convo));
        expect((await del(s.author, s.convo, m!.id)).status).toBe(200);
        return "https://api.test/cruelfile";
      },
      publicUrl: () => "", remove: async () => {},
    });
    const form = new FormData();
    form.append("content", "cruelwords");
    form.append("files", new File(["x"], "f.txt", { type: "text/plain" }));
    const res = await app.request(M(s.convo), { method: "POST", headers: { authorization: `Bearer ${s.author.token}` }, body: form });
    expect(res.status).toBe(201);
    await settle();
    expect(created).toHaveLength(1);
    expect(JSON.stringify([await res.json(), created])).not.toMatch(LEAK);
  });

  it("is out of search, and what was derived from its words is gone", async () => {
    const s = await scene();
    const [id, kept] = [await fullMessage(s), (await send(s.author, s.convo)).body.id as string];
    const embedding = [1, ...new Array(1023).fill(0)];
    for (const sourceId of [id, kept]) {
      await getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId, embedding });
      await getDb().insert(pendingEmbeddings).values({ projectId, sourceType: "message", sourceId, text: "cruelwords" });
    }
    const search = async (privileged: boolean) => ((await getDb().execute(sql`
      select source_id from match_content(${projectId}::uuid, ${JSON.stringify(embedding)}::vector, 50, null, null, ${s.member.id}::uuid, ${privileged}, false)`)) as any[])
      .map((r) => r.source_id);
    expect(await search(false)).toEqual(expect.arrayContaining([id, kept]));
    await del(s.author, s.convo, id);
    for (const t of [contentEmbeddings, pendingEmbeddings]) {
      const left = await getDb().select({ id: t.sourceId }).from(t).where(and(eq(t.projectId, projectId), eq(t.sourceType, "message")));
      expect(left.map((r) => r.id)).toEqual([kept]);
    }
    // An embedding written late (it is made in the background) finds nothing either, for an admin included.
    await getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId: id, embedding });
    for (const privileged of [false, true]) {
      const found = await search(privileged);
      expect(found).toContain(kept);
      expect(found).not.toContain(id);
    }
  });

  it("can't be read over RLS, nor its files or reactions, by a member or its author", async () => {
    const s = await scene();
    const [id, kept] = [await fullMessage(s), await fullMessage(s)];
    for (const m of [id, kept]) await react(s.member, s.convo, m);
    const as = async (u: TestUser) => {
      const authUserId = crypto.randomUUID();
      await getDb().update(profiles).set({ authUserId }).where(eq(profiles.id, u.id));
      return () => getDb().transaction(async (tx) => {
        await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: authUserId })}, true), set_config('request.jwt.claim.sub', ${authUserId}, true)`);
        await tx.execute(sql`set local role authenticated`);
        const ids = async (q: ReturnType<typeof sql>) => ((await tx.execute(q)) as any[]).map((r) => r.id).sort();
        return {
          messages: await ids(sql`select id from chat_messages`),
          files: await ids(sql`select chat_message_id as id from files`),
          reactions: await ids(sql`select message_id as id from chat_message_reactions`),
        };
      });
    };
    const [author, member] = [await as(s.author), await as(s.member)];
    const both = [id, kept].sort();
    expect(await author()).toEqual({ messages: both, files: both, reactions: both });
    await del(s.author, s.convo, id);
    expect(await author()).toEqual({ messages: [kept], files: [kept], reactions: [kept] });
    expect(await member()).toEqual({ messages: [kept], files: [], reactions: [kept] });
  });
});

describe("reporting a message its author has deleted", () => {
  const moderated = (u: TestUser, spaceId = "") => api("GET", `${B}/reports/moderated${spaceId && `?spaceId=${spaceId}`}`, { token: u.token });

  it("works for someone who was there: the moderator gets the words, the reporter and author nothing", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    await del(s.author, s.convo, id);
    const filed = await report(s.member, id);
    expect(filed.status).toBe(201);
    const again = await report(s.member, id);
    expect([again.status, again.body.id]).toEqual([200, filed.body.id]);
    expect(outcome(await report(s.author, id))).toEqual([400, "reports/self-report"]);

    const item = (await moderated(s.owner)).body.data[0];
    expect(item).toMatchObject({
      id: filed.body.id, snapshot: { content: "cruelwords" }, author: { id: s.author.id },
      target: { content: "cruelwords", metadata: { k: "crueltag" }, mentions: [{ id: s.owner.id }], files: [{ chatMessageId: id }] },
      targetState: { deleted: true, edited: false, removed: false, gone: false },
    });

    const seen: unknown[] = [filed.body, again.body];
    for (const u of [s.member, s.author]) {
      expect(outcome(await moderated(u, s.spaceId))).toEqual([403, "reports/forbidden"]);
      for (const list of ["moderated", "pending", "resolved"]) seen.push((await api("GET", `${B}/reports/${list}`, { token: u.token })).body);
    }
    expect(JSON.stringify(seen)).not.toMatch(LEAK);
  });

  it("is refused to someone who came after the delete, or left and came back after it, on both routes", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    await api("DELETE", `${B}/spaces/${s.spaceId}/leave`, { token: s.member.token });
    await del(s.author, s.convo, id);
    const late = await createUser(projectId);
    for (const u of [late, s.member]) {
      expect(outcome(await report(u, id))).toEqual([403, "chat/not-a-member"]);
      await join(u, s.spaceId);
      expect(outcome(await report(u, id))).toEqual([404, "chat/message-not-found"]);
      expect((await api("POST", `${M(s.convo)}/${id}/report`, { token: u.token, body: { reason: "spam" } })).status).toBe(404);
    }
    // In the space all along, but the chat was never open to them before the delete.
    const [cm] = await getDb().select().from(conversationMembers).where(and(eq(conversationMembers.conversationId, s.convo), eq(conversationMembers.userId, late.id)));
    await getDb().update(spaceMembers).set({ joinedAt: new Date(0) }).where(and(eq(spaceMembers.spaceId, s.spaceId), eq(spaceMembers.userId, late.id)));
    expect(cm!.createdAt.getTime()).toBeGreaterThan((await row(id)).userDeletedAt!.getTime());
    expect((await report(late, id)).status).toBe(404);
    expect(await getDb().select().from(reports).where(eq(reports.targetId, id))).toHaveLength(0);
    expect((await report(s.owner, id)).status).toBe(201); // the owner, who needs no space_members row
  });

  it("in a group: a member from before may, one added after may not", async () => {
    const [a, b, late] = await Promise.all([1, 2, 3].map(() => createUser(projectId))) as [TestUser, TestUser, TestUser];
    const group = (await api("POST", `${B}/chat/conversations`, { token: a.token, body: { type: "group", memberIds: [b.id] } })).body.id;
    const id = (await send(a, group, { content: "cruelwords" })).body.id;
    await del(a, group, id);
    expect((await api("POST", `${B}/chat/conversations/${group}/members`, { token: a.token, body: { userId: late.id } })).status).toBeLessThan(300);
    expect(outcome(await report(late, id))).toEqual([404, "chat/message-not-found"]);
    const r = await report(b, id);
    expect(r.status).toBe(201);
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
  });

  it("a removed message stays unreportable, deleted or not, and a delete does not touch the removal", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    await getDb().update(chatMessages).set({ moderationStatus: "removed", moderationReason: "rule 1" }).where(eq(chatMessages.id, id));
    await del(s.author, s.convo, id);
    expect(await row(id)).toMatchObject({ moderationStatus: "removed", moderationReason: "rule 1" });
    expect(outcome(await report(s.member, id))).toEqual([404, "chat/message-not-found"]);
  });
});
