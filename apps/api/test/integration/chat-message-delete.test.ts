// Integration: an author deletes a chat message. The row and its words stay for moderation review, and
// nothing of them reaches anyone through chat, search or RLS, the author included. Real HTTP + socket.io
// server for the events; REST calls go in-process.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import {
  chatMessageReactions, chatMessages, contentEmbeddings, conversationMembers, files, pendingEmbeddings, profiles, projects, reports, spaceMembers,
} from "../../src/db/schema/index.js";
import { indexContent } from "../../src/lib/embeddings.js";
import { _configure, _reset } from "../../src/lib/embed-throttle.js";
import { env } from "../../src/lib/env.js";
import { drainPendingEmbeddings } from "../../src/lib/pending-embeddings.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { invalidateConfig } from "../../src/lib/webhooks.js";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";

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
  it("keeps the row, words and files, erases no stored object, and serves none of it to anyone in the chat", async () => {
    setMode(mode);
    const removedObjects: string[] = [];
    setStorageForTest({ put: async () => "", publicUrl: () => "", move: async () => true, get: async () => null, remove: async (keys) => { removedObjects.push(...keys); } });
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

    setStorageForTest({ put: async () => "https://api.test/late", publicUrl: () => "", move: async () => true, get: async () => null, remove: async () => {} });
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
      publicUrl: () => "", move: async () => true, get: async () => null, remove: async () => {},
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

  // Deleting takes effect while the provider is still answering: the embedding is stored after the delete.
  it.each(["written at once", "from the queue"])("leaves no embedding that was made during the delete, %s", async (how) => {
    const s = await scene();
    const [id, kept] = [await fullMessage(s), (await send(s.author, s.convo)).body.id as string];
    const voyage = env as { VOYAGE_API_KEY?: string };
    const key = voyage.VOYAGE_API_KEY;
    const embed = async (sourceId: string) => {
      if (how === "written at once") return indexContent(projectId, "message", sourceId, "cruelwords");
      await getDb().insert(pendingEmbeddings).values({ projectId, sourceType: "message", sourceId, text: "cruelwords", createdAt: new Date(0) });
      expect(await drainPendingEmbeddings(1)).toEqual({ drained: 1, failed: 0 });
    };
    const answer = () => new Response(JSON.stringify({ data: [{ embedding: [1, ...new Array(1023).fill(0)] }] }));
    const provider = vi.spyOn(globalThis, "fetch");
    try {
      voyage.VOYAGE_API_KEY = "test";
      provider.mockImplementationOnce(async () => answer());
      await embed(kept);
      provider.mockImplementationOnce(async () => { expect((await del(s.author, s.convo, id)).status).toBe(200); return answer(); });
      await embed(id);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally { voyage.VOYAGE_API_KEY = key; provider.mockRestore(); }
    for (const [sourceId, n] of [[kept, 1], [id, 0]] as const) {
      expect(await getDb().select().from(contentEmbeddings).where(eq(contentEmbeddings.sourceId, sourceId))).toHaveLength(n);
      expect(await getDb().select().from(pendingEmbeddings).where(eq(pendingEmbeddings.sourceId, sourceId))).toHaveLength(0);
    }
  });

  it("leaves no queued text when embedding is paused and it was deleted before the text was queued", async () => {
    const s = await scene();
    const [id, kept] = [await fullMessage(s), (await send(s.author, s.convo)).body.id as string];
    await del(s.author, s.convo, id);
    const voyage = env as { VOYAGE_API_KEY?: string };
    const key = voyage.VOYAGE_API_KEY;
    _configure("write", { windowSeconds: 1, spikeRate: 0, rateMax: 0, resumeRate: 0, resumeMs: 60_000 }); // always paused
    try {
      voyage.VOYAGE_API_KEY = "test";
      for (const m of [id, kept]) await indexContent(projectId, "message", m, "cruelwords");
    } finally { voyage.VOYAGE_API_KEY = key; _reset(); }
    const queued = await getDb().select().from(pendingEmbeddings).where(eq(pendingEmbeddings.projectId, projectId));
    expect(queued.map((r) => r.sourceId).filter((x) => x === id || x === kept)).toEqual([kept]);
  });

  it("deleted before the send is announced, goes out blank to members and the webhook", async () => {
    const s = await scene();
    const hooks: any[] = [];
    const receiver = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; }).on("end", () => { hooks.push(JSON.parse(body)); res.end("{}"); });
    });
    await new Promise<void>((ok) => receiver.listen(0, ok));
    const hook = (webhookUrl: string | null) => getDb().update(projects)
      .set({ webhookUrl, webhookSecret: "s", webhookEvents: ["message.created.complete"] }).where(eq(projects.id, projectId))
      .then(() => invalidateConfig(projectId));
    const sock = connectClient(`http://localhost:${port}`, { auth: { token: s.member.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    open.push(sock);
    await new Promise<void>((ok, no) => { sock.on("connect", ok); sock.on("connect_error", no); });
    const created: any[] = [];
    sock.on("message:created", (m) => created.push(m));
    // Stands in for the author's other device: the row is deleted right after the insert has answered.
    await getDb().execute(sql`create or replace function test_delete_at_once_fn() returns trigger language plpgsql as $$
      begin update chat_messages set user_deleted_at = now() where id = new.id; return null; end $$`);
    await getDb().execute(sql`create trigger test_delete_at_once after insert on chat_messages for each row
      when (new.content = 'cruelwords at once') execute function test_delete_at_once_fn()`);
    try {
      await hook(`http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`);
      const plain = await send(s.author, s.convo, { content: "fine" });
      const res = await send(s.author, s.convo, { content: "cruelwords at once", metadata: { k: "crueltag" } });
      expect([plain.status, res.status]).toEqual([201, 201]);
      await settle();
      expect(created.map((m) => [m.id, m.content])).toEqual([[plain.body.id, "fine"], [res.body.id, null]]);
      expect(hooks.map((h) => [h.data.id, h.data.content]).sort()).toEqual([[plain.body.id, "fine"], [res.body.id, null]].sort());
      expect(JSON.stringify([res.body, created, hooks])).not.toMatch(LEAK);
      expect((await row(res.body.id)).content).toBe("cruelwords at once");
    } finally {
      await getDb().execute(sql`drop trigger if exists test_delete_at_once on chat_messages`);
      await getDb().execute(sql`drop function if exists test_delete_at_once_fn()`);
      await hook(null);
      await new Promise((r) => receiver.close(r));
    }
  });

  it("is blank in the answer to an edit of a message that quotes it", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    const quote = (await send(s.member, s.convo, { content: "re", quotedMessageId: id })).body.id;
    await del(s.author, s.convo, id);
    const edited = await api("PATCH", `${M(s.convo)}/${quote}`, { token: s.member.token, body: { content: "re 2" } });
    expect(edited).toMatchObject({ status: 200, body: { content: "re 2", quotedMessage: { id, content: null, gif: null, mentions: [], metadata: {} } } });
    expect(JSON.stringify(edited.body)).not.toMatch(LEAK);
  });

  it("is blank as the subject of a steward's case", async () => {
    const s = await scene();
    const id = await fullMessage(s);
    const steward = await signToken((await createUser(projectId)).id, "visitor", false, true, false, false, projectId);
    const opened = await api("POST", `${B}/steward/cases`, { token: steward, body: { subjectType: "message", subjectId: id, summary: "s" } });
    expect(opened.status).toBe(201);
    const view = async () => (await api("GET", `${B}/steward/cases/${opened.body.id}`, { token: steward })).body;
    expect((await view()).subject.message.content).toBe("cruelwords");
    await del(s.author, s.convo, id);
    const after = await view();
    expect(after.subject.message).toMatchObject({ id, content: null, gif: null, mentions: [], metadata: {} });
    expect(JSON.stringify(after)).not.toMatch(LEAK);
  });

  it("deleted before migration 0073, loses its embedding and queued text there; a live one keeps them", async () => {
    const s = await scene();
    const [id, kept, gone] = [await fullMessage(s), await fullMessage(s), crypto.randomUUID()];
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.id, id));
    const entity = crypto.randomUUID(); // not a message, so not the purge's business
    const purge = readFileSync(new URL("../../drizzle/0073_deleted_messages_stay_private.sql", import.meta.url), "utf8")
      .split("--> statement-breakpoint").filter((q) => /^delete from/m.test(q));
    expect(purge).toHaveLength(2);
    const undo = new Error("undo"); // it reaches every project, so nothing of it is kept
    await expect(getDb().transaction(async (tx) => {
      for (const sourceId of [id, kept, gone, entity]) {
        const row = { projectId, sourceType: sourceId === entity ? "entity" as const : "message" as const, sourceId };
        await tx.insert(contentEmbeddings).values({ ...row, embedding: [1, ...new Array(1023).fill(0)] });
        await tx.insert(pendingEmbeddings).values({ ...row, text: "cruelwords" });
      }
      for (const q of purge) await tx.execute(sql.raw(q));
      for (const t of [contentEmbeddings, pendingEmbeddings]) {
        const left = (await tx.select({ id: t.sourceId }).from(t)).map((r) => r.id);
        expect([id, kept, gone, entity].filter((x) => left.includes(x))).toEqual([kept, entity]);
      }
      throw undo;
    })).rejects.toBe(undo);
  });

  it("can't be read over RLS, nor its files or reactions, by a member or its author; nor can a removed one", async () => {
    const s = await scene();
    const [id, removed, kept] = [await fullMessage(s), await fullMessage(s), await fullMessage(s)];
    for (const m of [id, removed, kept]) await react(s.member, s.convo, m);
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
    const all = [id, removed, kept].sort();
    expect(await author()).toEqual({ messages: all, files: all, reactions: all });
    await getDb().update(chatMessages).set({ moderationStatus: "removed" }).where(eq(chatMessages.id, removed));
    const rest = [id, kept].sort();
    expect(await author()).toEqual({ messages: rest, files: rest, reactions: rest });
    expect(await member()).toEqual({ messages: rest, files: [], reactions: rest });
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
      target: { content: "cruelwords", metadata: { k: "crueltag" }, mentions: [{ id: s.owner.id }] },
      targetState: { deleted: true, edited: false, removed: false, gone: false },
    });

    expect(item.target).not.toHaveProperty("files"); // moved, and its address is told to nobody
    expect(JSON.stringify(item)).not.toContain("cruelfile");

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

  it("is refused to someone banned, or waiting for approval, when it was deleted", async () => {
    const s = await scene();
    const act = async (u: TestUser, action: string) =>
      expect((await api("PATCH", `${B}/spaces/${s.spaceId}/members/${u.id}/${action}`, { token: s.owner.token })).status).toBe(200);
    const waiting = await createUser(projectId);
    await join(waiting, s.spaceId); // opened the chat, left, and asked to come back
    await api("DELETE", `${B}/spaces/${s.spaceId}/leave`, { token: waiting.token });
    await api("PATCH", `${B}/spaces/${s.spaceId}`, { token: s.owner.token, body: { requireJoinApproval: true } });
    expect((await api("POST", `${B}/spaces/${s.spaceId}/join`, { token: waiting.token })).body.membership.status).toBe("pending");
    await act(s.member, "ban");

    const id = await fullMessage(s);
    await del(s.author, s.convo, id);
    await act(s.member, "unban");
    await act(waiting, "approve");
    for (const u of [s.member, waiting]) {
      // They are in the chat again, so it is the join time that refuses.
      expect((await api("GET", `${B}/spaces/${s.spaceId}/conversation`, { token: u.token })).status).toBeLessThan(300);
      expect(outcome(await report(u, id))).toEqual([404, "chat/message-not-found"]);
      const later = (await send(s.author, s.convo)).body.id;
      await del(s.author, s.convo, later);
      expect((await report(u, later)).status).toBe(201);
    }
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
