// Integration: deleting a whole chat. Everything in it stays stored for moderation review, and it is open to
// nobody, on any path, answering what a chat that never existed answers. A new one can take its place. Real
// HTTP + socket.io server for the events; REST calls go in-process.
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import {
  chatMessageReactions, chatMessages, contentEmbeddings, conversationMembers, conversations, files, pendingEmbeddings, profiles, projects,
  reports,
} from "../../src/db/schema/index.js";
import { findMessage } from "../../src/lib/chat-messages.js";
import { findConversationAccess } from "../../src/lib/conversation-access.js";
import { indexContent } from "../../src/lib/embeddings.js";
import { env } from "../../src/lib/env.js";
import { drainPendingEmbeddings } from "../../src/lib/pending-embeddings.js";
import { dispatchChatMessagePush } from "../../src/lib/push/index.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { invalidateConfig } from "../../src/lib/webhooks.js";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";

vi.mock("../../src/lib/push/index.js", async (original) => ({
  ...(await original<typeof import("../../src/lib/push/index.js")>()), dispatchChatMessagePush: vi.fn(),
}));
// Real, but a test can run something at the moment one is called (`during`).
vi.mock("../../src/lib/conversation-access.js", async (original) => {
  const real = await original<typeof import("../../src/lib/conversation-access.js")>();
  return { ...real, findConversationAccess: vi.fn(real.findConversationAccess) };
});
vi.mock("../../src/lib/chat-messages.js", async (original) => {
  const real = await original<typeof import("../../src/lib/chat-messages.js")>();
  return { ...real, findMessage: vi.fn(real.findMessage) };
});

type TestUser = { id: string; token: string };
const app = createApp();
const voyage = env as { VOYAGE_API_KEY?: string };
const ORIGINAL_KEY = voyage.VOYAGE_API_KEY;
const llm = env as { ANTHROPIC_API_KEY?: string };
const ORIGINAL_LLM_KEY = llm.ANTHROPIC_API_KEY;
const VECTOR = [1, ...new Array(1023).fill(0)];
const NOT_FOUND = [404, "chat/conversation-not-found"];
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
afterEach(() => {
  voyage.VOYAGE_API_KEY = ORIGINAL_KEY;
  llm.ANTHROPIC_API_KEY = ORIGINAL_LLM_KEY;
  vi.restoreAllMocks();
  vi.mocked(dispatchChatMessagePush).mockClear();
  for (const fn of [findConversationAccess, findMessage]) vi.mocked(fn).mockReset(); // back to the real one
  setStorageForTest(null);
  while (open.length) open.pop()!.close();
});
afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

const settle = () => new Promise((r) => setTimeout(r, 300));
const users = (n: number) => Promise.all(Array.from({ length: n }, () => createUser(projectId))) as Promise<TestUser[]>;
const C = (convo: string) => `${B}/chat/conversations/${convo}`;
const send = (u: TestUser, convo: string, body: Record<string, unknown> = { content: "hi" }) => api("POST", `${C(convo)}/messages`, { token: u.token, body });
const deleteChat = (u: TestUser, convo: string) => api("DELETE", C(convo), { token: u.token });
const report = (u: TestUser, id: string) => api("POST", `${B}/reports`, { token: u.token, body: { targetType: "message", targetId: id, reason: "harassment" } });
const outcome = (r: { status: number; body: any }) => [r.status, r.body.code];
const openChat = (u: TestUser, spaceId: string) => api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token });
const inbox = async (u: TestUser) => (await api("GET", `${B}/chat/conversations`, { token: u.token })).body.conversations.map((c: any) => c.id);
const direct = (a: TestUser, b: TestUser) => api("POST", `${B}/chat/conversations/direct`, { token: a.token, body: { userId: b.id } });

/** A space's chat: its owner, a space admin and a member, with a message by the member. */
async function scene() {
  const [owner, spaceAdmin, member] = await users(3) as [TestUser, TestUser, TestUser];
  const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "S" } })).body.id as string;
  for (const u of [spaceAdmin, member]) await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  expect((await api("PATCH", `${B}/spaces/${spaceId}/members/${spaceAdmin.id}/role`, { token: owner.token, body: { role: "admin" } })).status).toBe(200);
  let convo = "";
  for (const u of [owner, spaceAdmin, member]) convo = (await openChat(u, spaceId)).body.id;
  const messageId = (await send(member, convo, { content: "cruelwords" })).body.id as string;
  return { owner, spaceAdmin, member, spaceId, convo, messageId };
}

async function connect(u: TestUser) {
  const sock = connectClient(`http://localhost:${port}`, { auth: { token: u.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
  open.push(sock);
  await new Promise<void>((ok, no) => { sock.on("connect", ok); sock.on("connect_error", no); });
  const events: [string, any][] = [];
  sock.onAny((event, payload) => events.push([event, payload]));
  const named = (name: string) => events.filter(([e]) => e === name).map(([, p]) => p);
  return { sock, events, named, join: async (convo: string) => { sock.emit("join:conversation", { conversationId: convo }); await settle(); } };
}

/** What a member reads straight from the database, under RLS. */
async function overRls(u: TestUser) {
  const authUserId = crypto.randomUUID();
  await getDb().update(profiles).set({ authUserId }).where(eq(profiles.id, u.id));
  return () => getDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: authUserId })}, true), set_config('request.jwt.claim.sub', ${authUserId}, true)`);
    await tx.execute(sql`set local role authenticated`);
    const n = async (q: ReturnType<typeof sql>) => Number(((await tx.execute(q)) as any[])[0].n);
    return [
      await n(sql`select count(*) n from conversations`), await n(sql`select count(*) n from conversation_members`),
      await n(sql`select count(*) n from chat_messages`), await n(sql`select count(*) n from chat_message_reactions`),
      await n(sql`select count(*) n from files`),
    ];
  });
}

describe("a deleted chat", () => {
  it("answers everyone, the admins included, exactly what a chat that never existed answers", async () => {
    const s = await scene();
    const admin = { ...(await createUser(projectId)) } as TestUser;
    admin.token = await signToken(admin.id, "visitor", true, false, false, false, projectId);
    expect(outcome(await deleteChat(s.member, s.convo))).toEqual([403, "chat/not-admin"]);
    expect(await deleteChat(s.spaceAdmin, s.convo)).toMatchObject({ status: 200, body: { success: true } });

    const calls = (convo: string, m: string): [string, string, unknown?][] => [
      ["GET", ""], ["GET", "/preview"], ["GET", "/members"], ["GET", "/messages"], ["GET", `/messages?parentId=${m}`],
      ["PATCH", "", { name: "x" }], ["DELETE", ""], ["DELETE", "/leave"], ["POST", "/read", {}], ["POST", "/read", { messageId: m }],
      ["POST", "/mute", { duration: "8h" }], ["POST", "/members", { userId: s.owner.id }], ["DELETE", `/members/${s.owner.id}`],
      ["PATCH", `/members/${s.owner.id}/role`, { role: "admin" }], ["POST", "/messages", { content: "x" }],
      ["PATCH", `/messages/${m}`, { content: "x" }], ["DELETE", `/messages/${m}`], ["POST", `/messages/${m}/reactions`, { emoji: "🔥" }],
      ["POST", `/messages/${m}/report`, { reason: "spam" }],
    ];
    const never = crypto.randomUUID();
    for (const u of [s.owner, s.spaceAdmin, s.member, admin]) {
      for (const [method, path, body] of calls(s.convo, s.messageId)) {
        const r = await api(method, C(s.convo) + path, { token: u.token, body });
        const missing = await api(method, C(never) + path, { token: u.token, body });
        expect([method, path, ...outcome(r)]).toEqual([method, path, ...NOT_FOUND]);
        expect(r.body).toEqual(missing.body);
      }
      expect(await inbox(u)).toEqual([]);
      expect((await api("GET", `${B}/chat/conversations/unread-count`, { token: u.token })).body).toEqual({ totalUnread: 0, unreadConversationCount: 0 });
      // POST /reports names the message only.
      expect((await report(u, s.messageId)).body).toEqual((await report(u, never)).body);
      expect(outcome(await report(u, s.messageId))).toEqual([404, "chat/message-not-found"]);
    }
    expect(await getDb().select().from(reports).where(eq(reports.targetId, s.messageId))).toHaveLength(0);

    const form = new FormData();
    form.append("file", new File(["x"], "late.txt", { type: "text/plain" }));
    form.append("chatMessageId", s.messageId);
    const upload = await app.request(`${B}/storage`, { method: "POST", headers: { authorization: `Bearer ${s.member.token}` }, body: form });
    expect([upload.status, (await upload.json() as any).code]).toEqual([403, "storage/message-not-yours"]);
  });

  it.each(["hard", "soft"])("keeps everything stored with CONTENT_DELETE_MODE=%s, and RLS returns none of it", async (mode) => {
    const setMode = (m: string) => { (env as { CONTENT_DELETE_MODE: string }).CONTENT_DELETE_MODE = m; };
    const original = env.CONTENT_DELETE_MODE;
    const s = await scene();
    const removedObjects: string[] = [];
    setStorageForTest({ put: async () => "", publicUrl: () => "", move: async () => true, get: async () => null, remove: async (keys) => { removedObjects.push(...keys); } });
    await getDb().insert(files).values({ projectId, userId: s.member.id, chatMessageId: s.messageId, type: "document", originalPath: `https://api.test/${projectId}/cruelfile.pdf` });
    await api("POST", `${C(s.convo)}/messages/${s.messageId}/reactions`, { token: s.owner.token, body: { emoji: "🔥" } });
    const stored = async () => [
      await getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, s.convo)),
      await getDb().select().from(chatMessageReactions).where(eq(chatMessageReactions.messageId, s.messageId)),
      await getDb().select().from(conversationMembers).where(eq(conversationMembers.conversationId, s.convo)).orderBy(conversationMembers.id),
      await getDb().select().from(files).where(eq(files.chatMessageId, s.messageId)),
    ];
    const before = await stored();
    expect(before.map((r) => r.length)).toEqual([1, 1, 3, 1]);
    const read = await overRls(s.member);
    expect(await read()).toEqual([1, 3, 1, 1, 1]);
    setMode(mode);
    try { expect((await deleteChat(s.owner, s.convo)).status).toBe(200); } finally { setMode(original); }
    // The file's row stays as well, but moves to a new address (chat-file-move.test.ts).
    await vi.waitFor(async () => expect((await stored())[3]).toMatchObject([{ relocatedAt: expect.any(Date) }]));
    expect((await stored()).slice(0, 3)).toEqual(before.slice(0, 3));
    expect(removedObjects).toEqual([]);
    expect(await read()).toEqual([0, 0, 0, 0, 0]);
    const [row] = await getDb().select().from(conversations).where(eq(conversations.id, s.convo));
    expect(row).toMatchObject({ spaceId: s.spaceId, type: "space" });
    expect(row!.deletedAt).toBeInstanceOf(Date);
  });

  it("is announced once, empties the room and lets nobody back in", async () => {
    const s = await scene();
    const [inRoom, elsewhere] = [await connect(s.member), await connect(s.owner)];
    await inRoom.join(s.convo);
    // Two deletes at once: both succeed or find it gone, and one is announced.
    const both = await Promise.all([deleteChat(s.owner, s.convo), deleteChat(s.spaceAdmin, s.convo)]);
    for (const r of both) expect([200, 404]).toContain(r.status);
    expect(both.some((r) => r.status === 200)).toBe(true);
    await settle();
    for (const c of [inRoom, elsewhere]) expect(c.events).toEqual([["conversation:deleted", { conversationId: s.convo }]]);
    // The member, the owner, a space admin and someone who was never in it.
    const [spaceAdmin, outsider] = [await connect(s.spaceAdmin), await connect((await users(1))[0]!)];
    const everyone = [inRoom, elsewhere, spaceAdmin, outsider];
    for (const c of everyone) { c.events.length = 0; await c.join(s.convo); }
    io.to(`conversation:${s.convo}`).emit("typing:start", { userId: s.owner.id, conversationId: s.convo });
    await settle();
    expect(everyone.map((c) => c.named("typing:start"))).toEqual([[], [], [], []]);
    expect((await io.in(`conversation:${s.convo}`).fetchSockets()).length).toBe(0);
  });

  it("a group is deleted by its creator, even one who is no admin in it, and by no other member", async () => {
    const [creator, member] = await users(2) as [TestUser, TestUser];
    const group = (await api("POST", `${B}/chat/conversations`, { token: creator.token, body: { name: "G", memberIds: [member.id] } })).body.id;
    await send(member, group);
    await getDb().update(conversationMembers).set({ role: "member" }).where(and(eq(conversationMembers.conversationId, group), eq(conversationMembers.userId, creator.id)));
    expect(outcome(await deleteChat(member, group))).toEqual([403, "chat/not-admin"]);
    expect((await deleteChat(creator, group)).status).toBe(200);
    for (const u of [creator, member]) {
      expect(outcome(await api("GET", `${C(group)}/messages`, { token: u.token }))).toEqual(NOT_FOUND);
      expect(await inbox(u)).toEqual([]);
    }
    expect(await getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, group))).toHaveLength(1);
  });

  it("is out of search for members and project admins, and what was derived from its words is gone", async () => {
    const s = await scene();
    const other = await scene();
    const both = [s.messageId, other.messageId];
    for (const sourceId of both) {
      await getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId, embedding: VECTOR });
      await getDb().insert(pendingEmbeddings).values({ projectId, sourceType: "message", sourceId, text: "cruelwords" });
    }
    const admin = await signToken(s.owner.id, "visitor", true, false, false, false, projectId);
    voyage.VOYAGE_API_KEY = "test";
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [{ embedding: VECTOR }] })));
    const search = async (token: string) => {
      const r = await api("POST", `${B}/search/content`, { token, body: { query: "q", sourceTypes: ["message"], limit: 50 } });
      expect(r.status).toBe(200);
      return r.body.map((x: any) => x.record.id).filter((id: string) => both.includes(id)).sort();
    };
    const inside = [s.member.token, s.owner.token, s.spaceAdmin.token];
    const outsider = (await users(1))[0]!.token;
    for (const token of inside) expect(await search(token)).toEqual([s.messageId]);
    expect(await search(outsider)).toEqual([]);
    expect(await search(admin)).toEqual([...both].sort());
    await deleteChat(s.owner, s.convo);
    for (const t of [contentEmbeddings, pendingEmbeddings]) {
      const left = await getDb().select({ id: t.sourceId }).from(t).where(and(eq(t.projectId, projectId), inArray(t.sourceId, both)));
      expect(left.map((r) => r.id)).toEqual([other.messageId]);
    }
    // Even with an embedding that was written late.
    await getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId: s.messageId, embedding: VECTOR });
    for (const token of [...inside, outsider]) expect(await search(token)).toEqual([]);
    expect(await search(admin)).toEqual([other.messageId]);
  });

  it("leaves no embedding that was being made while it was deleted", async () => {
    const s = await scene();
    voyage.VOYAGE_API_KEY = "test";
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      expect((await deleteChat(s.owner, s.convo)).status).toBe(200);
      return new Response(JSON.stringify({ data: [{ embedding: VECTOR }] }));
    });
    await indexContent(projectId, "message", s.messageId, "cruelwords");
    expect(await getDb().select().from(contentEmbeddings).where(eq(contentEmbeddings.sourceId, s.messageId))).toHaveLength(0);
  });
});

describe("the chat of a deleted space", () => {
  const deleteSpace = async (u: TestUser, spaceId: string) => expect((await api("DELETE", `${B}/spaces/${spaceId}`, { token: u.token })).status).toBe(200);

  it("answers as a deleted chat does, to members and project admins", async () => {
    const s = await scene();
    const admin = await signToken((await createUser(projectId)).id, "visitor", true, false, false, false, projectId);
    await deleteSpace(s.owner, s.spaceId);
    for (const token of [s.owner.token, s.member.token, admin]) {
      for (const [method, path, body] of [["GET", ""], ["GET", "/messages"], ["POST", "/messages", { content: "x" }], ["DELETE", ""]] as const) {
        expect(outcome(await api(method, C(s.convo) + path, { token, body }))).toEqual(NOT_FOUND);
      }
    }
    expect(outcome(await report(s.owner, s.messageId))).toEqual([404, "chat/message-not-found"]);
  });

  it("is out of a project admin's search and ask, what was derived from its words is gone, and the words are kept", async () => {
    const s = await scene();
    const other = await scene();
    // A group that only carries the space's id is not its chat, and stays.
    const group = (await api("POST", `${B}/chat/conversations`, { token: s.owner.token, body: { type: "group", name: "G", spaceId: s.spaceId } })).body.id as string;
    const inGroup = (await send(s.owner, group, { content: "groupwords" })).body.id as string;
    const all = [s.messageId, other.messageId, inGroup];
    const embed = (sourceId: string) => getDb().insert(contentEmbeddings).values({ projectId, sourceType: "message", sourceId, embedding: VECTOR });
    for (const sourceId of all) {
      await embed(sourceId);
      await getDb().insert(pendingEmbeddings).values({ projectId, sourceType: "message", sourceId, text: "cruelwords" });
    }
    const admin = await signToken((await createUser(projectId)).id, "visitor", true, false, false, false, projectId);
    voyage.VOYAGE_API_KEY = "test";
    llm.ANTHROPIC_API_KEY = "test";
    const prompts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url instanceof Request ? url.url : url).includes("anthropic")) return new Response(JSON.stringify({ data: [{ embedding: VECTOR }] }));
      prompts.push(String(init?.body));
      return new Response("", { status: 500 });
    });
    const query = { query: "q", sourceTypes: ["message"], limit: 50 };
    const search = async (token: string) => (await api("POST", `${B}/search/content`, { token, body: query })).body
      .map((x: any) => x.record.id).filter((id: string) => all.includes(id)).sort();
    const ask = async () => {
      prompts.length = 0;
      const res = await app.request(`${B}/search/ask`, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: JSON.stringify(query) });
      const answer = await res.text();
      expect(prompts.length).toBeGreaterThan(0);
      return prompts[0]! + answer;
    };
    await getDb().update(chatMessages).set({ content: "spacewords" }).where(eq(chatMessages.id, s.messageId));
    expect(await search(admin)).toEqual([...all].sort());
    expect(await ask()).toContain("spacewords");

    await deleteSpace(s.owner, s.spaceId);
    for (const t of [contentEmbeddings, pendingEmbeddings]) {
      const left = await getDb().select({ id: t.sourceId }).from(t).where(and(eq(t.projectId, projectId), inArray(t.sourceId, all)));
      expect(left.map((r) => r.id).sort()).toEqual([other.messageId, inGroup].sort());
    }
    // Even with an embedding from before this rule, or written late.
    await embed(s.messageId);
    expect(await search(admin)).toEqual([other.messageId, inGroup].sort());
    const asked = await ask();
    expect(asked).toContain("groupwords");
    expect(asked).not.toContain("spacewords");
    for (const u of [s.owner, s.member]) expect(await search(u.token)).not.toContain(s.messageId);
    const [row] = await getDb().select().from(chatMessages).where(eq(chatMessages.id, s.messageId));
    expect(row).toMatchObject({ content: "spacewords", userDeletedAt: null });
  });

  it("sends none of its queued words out, and keeps no embedding made meanwhile", async () => {
    const s = await scene();
    voyage.VOYAGE_API_KEY = "test";
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await deleteSpace(s.owner, s.spaceId);
      return new Response(JSON.stringify({ data: [{ embedding: VECTOR }] }));
    });
    await indexContent(projectId, "message", s.messageId, "cruelwords");
    expect(await getDb().select().from(contentEmbeddings).where(eq(contentEmbeddings.sourceId, s.messageId))).toHaveLength(0);
    // Queued late: the drain drops it unsent.
    provider.mockClear();
    await getDb().insert(pendingEmbeddings).values({ projectId, sourceType: "message", sourceId: s.messageId, text: "queuedwords", createdAt: new Date(0) });
    await drainPendingEmbeddings(1);
    expect(provider).not.toHaveBeenCalled();
    expect(await getDb().select().from(pendingEmbeddings).where(eq(pendingEmbeddings.sourceId, s.messageId))).toHaveLength(0);
  });

  it("shows no message in a steward's case, and an open report on one is still handled with its words and files", async () => {
    const objects = new Map<string, Uint8Array>();
    setStorageForTest({
      put: async (k, bytes) => { objects.set(k, bytes); return `https://media.test/${k}`; }, publicUrl: (k) => `https://media.test/${k}`,
      get: async (k) => { const b = objects.get(k); return b ? { body: new Response(b as Uint8Array<ArrayBuffer>).body!, size: b.length } : null; },
      move: async (from, to) => { const b = objects.get(from); if (b) { objects.set(to, b); objects.delete(from); } return objects.has(to); }, remove: async () => {},
    });
    const s = await scene();
    const form = new FormData();
    form.append("content", "reported words");
    form.append("quotedMessageId", s.messageId);
    form.append("files", new File(["evidence"], "f.txt", { type: "text/plain" }));
    const sent = await app.request(`${C(s.convo)}/messages`, { method: "POST", headers: { authorization: `Bearer ${s.member.token}` }, body: form });
    const id = (await sent.json() as any).id as string;
    const filed = (await report(s.owner, id)).body.id as string;
    const steward = await signToken((await createUser(projectId)).id, "visitor", false, true, false, false, projectId);
    const admin = await signToken((await createUser(projectId)).id, "visitor", true, false, false, false, projectId);
    const { body: kase } = await api("POST", `${B}/steward/cases`, { token: steward, body: { subjectType: "message", subjectId: id, summary: "s" } });
    const subject = async () => (await api("GET", `${B}/steward/cases/${kase.id}`, { token: steward })).body.subject;
    expect((await subject()).message.content).toBe("reported words");

    await deleteSpace(s.owner, s.spaceId);
    expect(await subject()).toEqual({ type: "message", id, message: null });
    await vi.waitFor(async () => expect((await getDb().select().from(files).where(eq(files.chatMessageId, id)))[0]!.relocatedAt).toBeInstanceOf(Date), 5000);
    const list = async () => (await api("GET", `${B}/reports/moderated?targetId=${id}`, { token: admin })).body.data;
    const [item] = await list();
    expect(item).toMatchObject({ status: "pending", snapshot: { content: "reported words" }, target: { content: "reported words", quotedMessage: null }, files: [{ type: "document" }] });
    expect(JSON.stringify(item)).not.toMatch(/cruelwords|media\.test|withheld/);
    const file = await app.request(`${B}/reports/${filed}/files/${item.files[0].id}`, { headers: { authorization: `Bearer ${admin}` } });
    expect([file.status, await file.text()]).toEqual([200, "evidence"]);
    expect((await api("PATCH", `${B}/reports/${filed}/resolve`, { token: admin, body: { action: "removed" } })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ status: "actioned", targetState: { removed: true } });
  });

  it("is not opened for the first time while its space is being deleted", async () => {
    const [owner, member] = await users(2) as [TestUser, TestUser];
    for (let i = 0; i < 5; i += 1) {
      const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "S" } })).body.id as string;
      await api("POST", `${B}/spaces/${spaceId}/join`, { token: member.token });
      const [opened] = await Promise.all([openChat(member, spaceId), deleteSpace(owner, spaceId)]);
      expect([200, 201, 404, 409]).toContain(opened.status);
      if (opened.body.id) expect(outcome(await send(member, opened.body.id))).toEqual(NOT_FOUND);
    }
  });
});

describe("a new chat after a deleted one", () => {
  it("a space opens a fresh one, once, with none of the old messages", async () => {
    const s = await scene();
    await deleteChat(s.owner, s.convo);
    const opened = await Promise.all([openChat(s.member, s.spaceId), openChat(s.owner, s.spaceId)]);
    const ids = new Set(opened.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const [fresh] = ids;
    expect(fresh).not.toBe(s.convo);
    expect(opened.map((r) => r.status).sort()).toEqual([200, 201]);
    expect((await api("GET", `${C(fresh)}/messages`, { token: s.member.token })).body.messages).toEqual([]);
    expect((await send(s.member, fresh, { content: "x", quotedMessageId: s.messageId })).body.code).toBe("chat/invalid-quote");
    expect((await send(s.member, fresh)).status).toBe(201);
    expect(await inbox(s.member)).toEqual([fresh]);
    expect(outcome(await api("GET", C(s.convo), { token: s.member.token }))).toEqual(NOT_FOUND);
    // And again: any number of deleted ones may stand behind the live one.
    await deleteChat(s.owner, fresh);
    expect((await openChat(s.member, s.spaceId)).status).toBe(201);
    // Deleting the space closes the live one only.
    const watcher = await connect(s.member);
    expect((await api("DELETE", `${B}/spaces/${s.spaceId}`, { token: s.owner.token })).status).toBe(200);
    await settle();
    expect(watcher.named("conversation:deleted")).toHaveLength(1);
    expect([s.convo, fresh]).not.toContain(watcher.named("conversation:deleted")[0].conversationId);
  });

  it("someone joining at the moment it is deleted is told to try again, and gets the new one", async () => {
    const s = await scene();
    const late = await createUser(projectId);
    await api("POST", `${B}/spaces/${s.spaceId}/join`, { token: late.token });
    // Stands in for the delete landing between finding the chat and joining it.
    await getDb().execute(sql.raw(`create or replace function test_delete_on_join_fn() returns trigger language plpgsql as $$
      begin update conversations set deleted_at = now() where id = new.conversation_id; return null; end $$`));
    await getDb().execute(sql.raw(`create trigger test_delete_on_join after insert on conversation_members for each row
      when (new.conversation_id = '${s.convo}') execute function test_delete_on_join_fn()`));
    try {
      expect(outcome(await openChat(late, s.spaceId))).toEqual([409, "chat/space-conversation-changed"]);
      const again = await openChat(late, s.spaceId);
      expect(again.status).toBe(201);
      expect(again.body.id).not.toBe(s.convo);
    } finally {
      await getDb().execute(sql`drop trigger if exists test_delete_on_join on conversation_members`);
      await getDb().execute(sql`drop function if exists test_delete_on_join_fn()`);
    }
  });

  it("the same two people start a new direct chat", async () => {
    const [a, b] = await users(2) as [TestUser, TestUser];
    const first = (await direct(a, b)).body.id;
    await send(a, first, { content: "cruelwords" });
    expect((await direct(b, a)).body.id).toBe(first);
    expect((await deleteChat(a, first)).status).toBe(200);
    const second = await direct(b, a);
    expect(second.status).toBe(201);
    expect(second.body.id).not.toBe(first);
    expect((await direct(a, b)).body.id).toBe(second.body.id);
    expect(await inbox(a)).toEqual([second.body.id]);
    expect((await api("GET", `${C(second.body.id)}/messages`, { token: b.token })).body.messages).toEqual([]);
  });

  it("two people opening their direct chat at once get the same one, first or after a delete", async () => {
    const [a, b] = await users(2) as [TestUser, TestUser];
    for (const round of [1, 2]) {
      const all = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? direct(a, b) : direct(b, a))));
      expect(all.map((r) => r.status).sort()).toEqual([...new Array(7).fill(200), 201]);
      expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
      expect(await inbox(a)).toEqual([all[0]!.body.id]);
      const creator = all.findIndex((r) => r.status === 201) % 2 ? a : b; // the one who may delete it
      if (round === 1) expect((await deleteChat(creator, all[0]!.body.id)).status).toBe(200);
    }
  });

  it("a steward's deleted mediation channel is not listed, and opening it again starts another", async () => {
    const [steward, complainant] = await users(2) as [TestUser, TestUser];
    steward.token = await signToken(steward.id, "visitor", false, true, false, false, projectId);
    const { body: kase } = await api("POST", `${B}/steward/cases`, { token: steward.token, body: { complainantId: complainant.id, summary: "s" } });
    const channels = `${B}/steward/cases/${kase.id}/channels`;
    const openOne = async () => (await api("POST", channels, { token: steward.token, body: { kind: "caucus" } })).body.channels.map((x: any) => x.id);
    const [first] = await openOne();
    expect((await deleteChat(steward, first)).status).toBe(200);
    expect((await api("GET", channels, { token: steward.token })).body.channels).toEqual([]);
    const [second] = await openOne();
    expect(second).not.toBe(first);
    expect((await api("GET", channels, { token: steward.token })).body.channels.map((x: any) => x.id)).toEqual([second]);
  });
});

describe("reports on a deleted chat's messages", () => {
  it("one filed before stays listed with its words, without the words nobody reported, and is handled", async () => {
    const s = await scene();
    const id = (await send(s.member, s.convo, { content: "reported words", quotedMessageId: s.messageId })).body.id;
    const filed = await report(s.owner, id);
    expect(filed.status).toBe(201);
    const list = async () => (await api("GET", `${B}/reports/moderated?spaceId=${s.spaceId}`, { token: s.spaceAdmin.token })).body.data;
    expect((await list())[0].target.quotedMessage.content).toBe("cruelwords");
    await deleteChat(s.owner, s.convo);
    const [item] = await list();
    expect(item).toMatchObject({
      id: filed.body.id, status: "pending", snapshot: { content: "reported words" },
      target: { id, content: "reported words", quotedMessage: null }, targetState: { gone: false },
    });
    expect(JSON.stringify(item)).not.toContain("cruelwords");
    // The person reported still learns nothing, and the reporter can't file another.
    expect(outcome(await api("GET", `${B}/reports/moderated?spaceId=${s.spaceId}`, { token: s.member.token }))).toEqual([403, "reports/forbidden"]);
    expect(outcome(await report(s.owner, id))).toEqual([404, "chat/message-not-found"]);

    const handled = await api("PATCH", `${B}/spaces/${s.spaceId}/chat/reports/${filed.body.id}`, { token: s.spaceAdmin.token, body: { actions: ["remove-message", "ban-user"] } });
    expect(handled.status).toBe(200);
    expect((await list())[0]).toMatchObject({ status: "actioned", snapshot: { content: "reported words" }, targetState: { removed: true } });
  });

  it("a steward's case about one shows no message, as when it is gone", async () => {
    const s = await scene();
    const steward = await signToken((await createUser(projectId)).id, "visitor", false, true, false, false, projectId);
    const { body: kase } = await api("POST", `${B}/steward/cases`, { token: steward, body: { subjectType: "message", subjectId: s.messageId, summary: "s" } });
    const subject = async () => (await api("GET", `${B}/steward/cases/${kase.id}`, { token: steward })).body.subject;
    expect((await subject()).message.content).toBe("cruelwords");
    await deleteChat(s.owner, s.convo);
    expect(await subject()).toEqual({ type: "message", id: s.messageId, message: null });
  });
});

describe("a request already under way when its chat is deleted", () => {
  type Hookable = typeof findConversationAccess | typeof findMessage;
  type Scene = Awaited<ReturnType<typeof scene>>;
  /** The next call of `fn` finds the chat deleted ("before" it looks), or it is deleted as the call returns. */
  function during(fn: Hookable, when: "before" | "after", s: Scene) {
    const mock = vi.mocked(fn as (...a: any[]) => Promise<any>);
    const real = mock.getMockImplementation()!;
    mock.mockImplementationOnce(async (...args) => {
      const found = when === "after" ? await real(...args) : null;
      expect((await deleteChat(s.owner, s.convo)).status).toBe(200);
      return when === "after" ? found : real(...args);
    });
  }
  const go = (u: TestUser, method: string, path: string, body?: unknown) => (s: Scene) => api(method, C(s.convo) + path, { token: u.token, body });

  it("answers what a missing chat answers on every route, not that they are no member", async () => {
    const routes: [string, (m: string) => string, unknown?][] = [
      ["GET", () => ""], ["GET", () => "/preview"], ["GET", () => "/members"], ["GET", () => "/messages"], ["PATCH", () => "", { name: "x" }],
      ["DELETE", () => ""], ["DELETE", () => "/leave"], ["POST", () => "/read", {}], ["POST", () => "/mute", { duration: "8h" }],
      ["POST", () => "/messages", { content: "x" }], ["PATCH", (m) => `/messages/${m}`, { content: "x" }], ["DELETE", (m) => `/messages/${m}`],
      ["POST", (m) => `/messages/${m}/reactions`, { emoji: "🔥" }], ["POST", (m) => `/messages/${m}/report`, { reason: "spam" }],
    ];
    for (const [method, path, body] of routes) {
      const s = await scene();
      during(findConversationAccess, "before", s);
      expect([method, path("id"), ...outcome(await go(s.member, method, path(s.messageId), body)(s))]).toEqual([method, path("id"), ...NOT_FOUND]);
    }
    // Someone who is no member of a chat that is still there is told so.
    const s = await scene();
    expect(outcome(await go((await users(1))[0]!, "GET", "")(s))).toEqual([403, "chat/not-a-member"]);
  });

  it.each([
    ["a reply", "POST", () => "/messages", (m: string) => ({ content: "x", parentMessageId: m })],
    ["a quote", "POST", () => "/messages", (m: string) => ({ content: "x", quotedMessageId: m })],
    ["an edit", "PATCH", (m: string) => `/messages/${m}`, () => ({ content: "latewords" })],
    ["a message delete", "DELETE", (m: string) => `/messages/${m}`, () => undefined],
  ])("%s whose message goes with the chat is a missing chat too", async (_, method, path, body) => {
    const s = await scene();
    during(findMessage, "before", s);
    expect(outcome(await go(s.member, method, path(s.messageId), body(s.messageId))(s))).toEqual(NOT_FOUND);
  });

  it.each([
    ["a rename", "owner", "PATCH", () => "", { name: "latename" }],
    ["a reaction", "member", "POST", (m: string) => `/messages/${m}/reactions`, { emoji: "🔥" }],
    ["marking a message read", "member", "POST", () => "/read", "messageId"],
    ["adding someone", "spaceAdmin", "POST", () => "/members", "member"],
  ] as const)("%s past its first check changes nothing and announces nothing", async (_, who, method, path, body) => {
    const s = await scene();
    const late = await createUser(projectId) as TestUser;
    await api("POST", `${B}/spaces/${s.spaceId}/join`, { token: late.token });
    const watcher = await connect(s.owner);
    const sent = body === "messageId" ? { messageId: s.messageId } : body === "member" ? { userId: late.id } : body;
    const state = async () => [
      await getDb().select({ name: conversations.name }).from(conversations).where(eq(conversations.id, s.convo)),
      await getDb().select().from(conversationMembers).where(eq(conversationMembers.conversationId, s.convo)).orderBy(conversationMembers.id),
      await getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, s.convo)),
    ];
    const before = await state();
    during(findConversationAccess, "after", s);
    expect(outcome(await go(s[who], method, path(s.messageId), sent)(s))).toEqual(NOT_FOUND);
    expect(await state()).toEqual(before);
    await settle();
    expect(watcher.events.map(([e]) => e)).toEqual(["conversation:deleted"]);
  });

  it("an edit past every check changes no words and announces nothing", async () => {
    const s = await scene();
    const watcher = await connect(s.owner);
    during(findMessage, "after", s);
    expect(outcome(await go(s.member, "PATCH", `/messages/${s.messageId}`, { content: "latewords" })(s))).toEqual(NOT_FOUND);
    const [row] = await getDb().select().from(chatMessages).where(eq(chatMessages.id, s.messageId));
    expect(row).toMatchObject({ content: "cruelwords", editedAt: null });
    await settle();
    expect(watcher.events.map(([e]) => e)).toEqual(["conversation:deleted"]);
  });

  it.each(["before", "after"] as const)("a report finds no message when the chat goes just %s the access check, and files nothing", async (when) => {
    const s = await scene();
    during(findConversationAccess, when, s);
    expect(outcome(await report(s.owner, s.messageId))).toEqual([404, "chat/message-not-found"]);
    expect(await getDb().select().from(reports).where(eq(reports.targetId, s.messageId))).toHaveLength(0);
  });
});

describe("a send whose chat is deleted meanwhile", () => {
  const rows = (convo: string) => getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, convo));

  it("during its uploads: nothing goes out, the sender gets a 404, and the message stays stored", async () => {
    const s = await scene();
    const hooks: any[] = [];
    const receiver = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; }).on("end", () => { hooks.push(JSON.parse(body)); res.end("{}"); });
    });
    await new Promise<void>((ok) => receiver.listen(0, ok));
    const hook = async (webhookUrl: string | null) => {
      await getDb().update(projects).set({ webhookUrl, webhookSecret: "s", webhookEvents: ["message.created.complete"] }).where(eq(projects.id, projectId));
      invalidateConfig(projectId);
    };
    const watcher = await connect(s.owner);
    const multipart = async (convo: string) => {
      const form = new FormData();
      form.append("content", "latewords");
      form.append("files", new File(["x"], "f.txt", { type: "text/plain" }));
      const res = await app.request(`${C(convo)}/messages`, { method: "POST", headers: { authorization: `Bearer ${s.member.token}` }, body: form });
      return { status: res.status, body: await res.json() as any };
    };
    try {
      await hook(`http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`);
      vi.mocked(dispatchChatMessagePush).mockClear();
      setStorageForTest({ put: async () => "https://api.test/f", publicUrl: () => "", move: async () => true, get: async () => null, remove: async () => {} });
      expect((await multipart(s.convo)).status).toBe(201); // the control: all three do go out
      await settle();
      expect([watcher.named("message:created").length, hooks.length, vi.mocked(dispatchChatMessagePush).mock.calls.length]).toEqual([1, 1, 2]);

      setStorageForTest({
        put: async () => { expect((await deleteChat(s.owner, s.convo)).status).toBe(200); return "https://api.test/f"; },
        publicUrl: () => "", move: async () => true, get: async () => null, remove: async () => {},
      });
      voyage.VOYAGE_API_KEY = "test";
      const provider = vi.spyOn(globalThis, "fetch");
      expect(outcome(await multipart(s.convo))).toEqual(NOT_FOUND);
      await settle();
      expect(watcher.named("message:created")).toHaveLength(1);
      expect([hooks.length, vi.mocked(dispatchChatMessagePush).mock.calls.length, provider.mock.calls.length]).toEqual([1, 2, 0]);
      expect((await rows(s.convo)).filter((m) => m.content === "latewords")).toHaveLength(2);
    } finally {
      await hook(null);
      await new Promise((r) => receiver.close(r));
    }
  });

  it("before it is stored: it is refused and stores nothing", async () => {
    const s = await scene();
    const receiver = http.createServer((req, res) => {
      req.resume().on("end", async () => {
        await deleteChat(s.owner, s.convo);
        const body = JSON.stringify({ valid: true });
        res.setHeader("x-response-signature", createHmac("sha256", "s").update(body).digest("hex"));
        res.end(body);
      });
    });
    await new Promise<void>((ok) => receiver.listen(0, ok));
    try {
      await getDb().update(projects).set({ webhookUrl: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`, webhookSecret: "s", webhookEvents: ["message.created"] }).where(eq(projects.id, projectId));
      invalidateConfig(projectId);
      expect(outcome(await send(s.member, s.convo, { content: "latewords" }))).toEqual(NOT_FOUND);
      expect((await rows(s.convo)).map((m) => m.content)).toEqual(["cruelwords"]);
    } finally {
      await getDb().update(projects).set({ webhookUrl: null }).where(eq(projects.id, projectId));
      invalidateConfig(projectId);
      await new Promise((r) => receiver.close(r));
    }
  });

  it("many at once: each is sent or not found, and none fails", async () => {
    const s = await scene();
    const results: { status: number }[] = await Promise.all([
      ...Array.from({ length: 6 }, () => send(s.member, s.convo, { content: "x", parentMessageId: s.messageId })),
      new Promise((r) => setTimeout(r, 25)).then(() => deleteChat(s.owner, s.convo)), // some are stored by now, some are not
      ...Array.from({ length: 6 }, () => send(s.owner, s.convo)),
    ]);
    expect(results[6]!.status).toBe(200);
    for (const r of results.filter((_, i) => i !== 6)) expect([201, 404]).toContain(r.status);
  });
});
