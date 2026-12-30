// Integration: what a chat message looks like to the SDK (author, quote, parent, files, reactions,
// cursors), and that a message id only ever works inside its own conversation. Real HTTP + socket.io
// server for the event payloads; REST calls go in-process.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import { chatMessageReactions, chatMessages, files, profiles } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";

type TestUser = { id: string; token: string };

const ORIGINAL_MODE = env.CONTENT_DELETE_MODE;
const app = createApp();
let projectId: string;
let B: string;
let alice: TestUser;
let bob: TestUser;
let convo: string; // group: alice (admin) + bob
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
let sock: Socket; // bob, in the room

const M = (id: string) => `${B}/chat/conversations/${id}/messages`;
const newGroup = async (creator: TestUser, members: TestUser[] = []) =>
  (await api("POST", `${B}/chat/conversations`, { token: creator.token, body: { type: "group", name: "G", memberIds: members.map((m) => m.id) } })).body.id as string;
const send = (u: TestUser, id: string, body: Record<string, unknown> = { content: "hi" }) => api("POST", M(id), { token: u.token, body });
const react = (u: TestUser, id: string, messageId: string, emoji = "🔥") => api("POST", `${M(id)}/${messageId}/reactions`, { token: u.token, body: { emoji } });
const list = (u: TestUser, id: string, query = "") => api("GET", `${M(id)}${query}`, { token: u.token });
const find = async (u: TestUser, id: string, messageId: string, query = "") =>
  (await list(u, id, query)).body.messages.find((m: any) => m.id === messageId);
const row = async (id: string) => (await getDb().select().from(chatMessages).where(eq(chatMessages.id, id)))[0]!;
const removeByModerator = (id: string) => getDb().update(chatMessages).set({ moderationStatus: "removed", moderatedAt: new Date() }).where(eq(chatMessages.id, id));
const attach = (messageId: string) => getDb().insert(files).values({ projectId, userId: alice.id, chatMessageId: messageId, type: "document", originalPath: "https://api.test/f.pdf" });
/** The message:created event for this message, once it has arrived. */
const created: any[] = [];
async function createdEvent(id: string) {
  for (let i = 0; i < 100; i++) {
    const found = created.find((m) => m.id === id);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no message:created for ${id}`);
}

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  [alice, bob] = await Promise.all([createUser(projectId), createUser(projectId)]);
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0 }, (info) => { port = info.port; resolve(); });
  });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
  convo = await newGroup(alice, [bob]);
  sock = connectClient(`http://localhost:${port}`, { auth: { token: bob.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
  await new Promise<void>((resolve, reject) => { sock.on("connect", () => resolve()); sock.on("connect_error", reject); });
  sock.on("message:created", (m) => created.push(m));
  sock.emit("join:conversation", { conversationId: convo });
  await new Promise((r) => setTimeout(r, 300));
});
afterEach(() => {
  (env as { CONTENT_DELETE_MODE: string }).CONTENT_DELETE_MODE = ORIGINAL_MODE;
  setStorageForTest(null);
});
afterAll(async () => {
  sock?.close();
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

describe("a message carries its author, quote and parent", () => {
  it("in the send response, the socket event and the list", async () => {
    const first = (await send(alice, convo, { content: "first" })).body;
    expect(first).toMatchObject({ user: { id: alice.id, reputation: 0 }, quotedMessage: null, parentMessage: null, userReactions: [] });
    expect(first.user).not.toHaveProperty("email");
    expect(first.user).not.toHaveProperty("secureMetadata");

    const sent = await send(bob, convo, { content: "second", quotedMessageId: first.id, localId: "L1" });
    expect(sent.status).toBe(201);
    const expected = { id: sent.body.id, user: { id: bob.id }, quotedMessage: { id: first.id, content: "first", user: { id: alice.id } }, parentMessage: null };
    expect(sent.body).toMatchObject({ ...expected, localId: "L1" });
    expect(await createdEvent(sent.body.id)).toMatchObject({ ...expected, localId: "L1" });
    expect(await find(alice, convo, sent.body.id)).toMatchObject(expected);

    // One level deep: a quote of a quote stops there.
    const third = (await send(alice, convo, { content: "third", quotedMessageId: sent.body.id })).body;
    expect(third.quotedMessage.quotedMessageId).toBe(first.id);
    expect(third.quotedMessage).not.toHaveProperty("quotedMessage");
  });

  it("a thread reply carries its parent", async () => {
    const parent = (await send(alice, convo, { content: "parent" })).body;
    const reply = (await send(bob, convo, { content: "reply", parentMessageId: parent.id })).body;
    const expected = { parentMessage: { id: parent.id, content: "parent", threadReplyCount: 1, user: { id: alice.id } }, quotedMessage: null };
    expect(reply).toMatchObject(expected);
    expect(await find(alice, convo, reply.id, `?parentId=${parent.id}`)).toMatchObject(expected);
  });

  it("a reply can't be replied to, but can be quoted, and one stored earlier stays readable", async () => {
    const root = (await send(alice, convo)).body.id;
    const reply = (await send(bob, convo, { content: "reply", parentMessageId: root })).body.id;
    const refused = await send(alice, convo, { content: "deeper", parentMessageId: reply });
    expect([refused.status, refused.body.code]).toEqual([400, "chat/invalid-parent"]);
    expect((await row(reply)).threadReplyCount).toBe(0);
    expect((await send(alice, convo, { content: "q", quotedMessageId: reply })).status).toBe(201);
    const [old] = await getDb().insert(chatMessages).values({ projectId, conversationId: convo, userId: alice.id, content: "old", parentMessageId: reply }).returning();
    expect(await find(bob, convo, old!.id, `?parentId=${reply}`)).toMatchObject({ content: "old", parentMessage: { id: reply } });
  });

  it("the author is null once the account is gone, at top level and in a quote", async () => {
    const gone = await createUser(projectId);
    const group = await newGroup(alice, [gone]);
    const theirs = (await send(gone, group)).body.id;
    const quote = (await send(alice, group, { content: "re", quotedMessageId: theirs })).body.id;
    await getDb().delete(profiles).where(eq(profiles.id, gone.id));
    expect(await find(alice, group, theirs)).toMatchObject({ userId: null, user: null });
    expect((await find(alice, group, quote)).quotedMessage).toMatchObject({ id: theirs, user: null });
  });

  it("the inbox's lastMessage has its author and is never a removed message", async () => {
    const group = await newGroup(alice, [bob]);
    const kept = (await send(alice, group, { content: "kept" })).body.id;
    const removed = (await send(alice, group, { content: "awful" })).body.id;
    await removeByModerator(removed);
    const preview = await api("GET", `${B}/chat/conversations/${group}/preview`, { token: bob.token });
    expect(preview.body.lastMessage).toMatchObject({ id: kept, user: { id: alice.id } });
    const inbox = await api("GET", `${B}/chat/conversations`, { token: bob.token });
    expect(inbox.body.conversations.find((x: any) => x.id === group).lastMessage).toMatchObject({ id: kept, user: { id: alice.id } });
  });

  it("userReactions is the viewer's own, nested too, and empty in the event", async () => {
    const quoted = (await send(bob, convo, { content: "react to me" })).body.id;
    await react(alice, convo, quoted, "👍");
    const sent = (await send(alice, convo, { content: "q", quotedMessageId: quoted })).body;
    expect(sent.quotedMessage).toMatchObject({ userReactions: ["👍"], reactionCounts: { "👍": 1 } });
    expect((await createdEvent(sent.id)).quotedMessage).toMatchObject({ userReactions: [], reactionCounts: { "👍": 1 } });
    expect((await find(bob, convo, sent.id)).quotedMessage.userReactions).toEqual([]);
  });

  it("accepts an explicit null quote and parent", async () => {
    const r = await send(alice, convo, { content: "nulls", quotedMessageId: null, parentMessageId: null });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ quotedMessageId: null, parentMessageId: null });
  });

  it("the list carries its cursors", async () => {
    const group = await newGroup(alice);
    expect((await list(alice, group)).body).toEqual({ messages: [], hasMore: false, oldestCreatedAt: null, newestCreatedAt: null });
    const sent = [];
    for (const content of ["1", "2", "3"]) { sent.push((await send(alice, group, { content })).body); await new Promise((r) => setTimeout(r, 5)); }
    const page = (await list(alice, group, "?limit=2")).body;
    expect(page).toMatchObject({ hasMore: true, oldestCreatedAt: sent[1].createdAt, newestCreatedAt: sent[2].createdAt });
    const older = (await list(alice, group, `?limit=2&before=${page.oldestCreatedAt}`)).body;
    expect(older.messages.map((m: any) => m.id)).toEqual([sent[0].id]);
    expect((await list(alice, group, "?sort=asc&limit=2")).body).toMatchObject({ oldestCreatedAt: sent[0].createdAt, newestCreatedAt: sent[1].createdAt });
  });
});

describe("edit", () => {
  it("keeps the author, files, quote and the caller's reactions", async () => {
    const quoted = (await send(bob, convo)).body.id;
    const id = (await send(alice, convo, { content: "tpyo", quotedMessageId: quoted })).body.id;
    await attach(id);
    await react(alice, convo, id);
    await react(bob, convo, id, "👍");
    const r = await api("PATCH", `${M(convo)}/${id}`, { token: alice.token, body: { content: "typo" } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      content: "typo", user: { id: alice.id }, files: [{ chatMessageId: id }], quotedMessage: { id: quoted },
      userReactions: ["🔥"], reactionCounts: { "🔥": 1, "👍": 1 },
    });
  });

  it("can't empty a message, unless a file or gif is left", async () => {
    const edit = (id: string, body: Record<string, unknown>) => api("PATCH", `${M(convo)}/${id}`, { token: alice.token, body });
    const id = (await send(alice, convo, { content: "words" })).body.id;
    for (const body of [{ content: "" }, { content: "", gif: null }]) {
      const r = await edit(id, body);
      expect([r.status, r.body.code]).toEqual([400, "chat/empty-message"]);
    }
    expect((await row(id)).content).toBe("words");
    expect((await edit(id, { gif: null })).status).toBe(200);
    await attach(id);
    expect((await edit(id, { content: "" })).status).toBe(200);
    expect((await edit(id, { metadata: { a: 1 } })).status).toBe(200);
  });

  it("refuses a deleted or a removed message", async () => {
    (env as { CONTENT_DELETE_MODE: string }).CONTENT_DELETE_MODE = "soft";
    const deleted = (await send(alice, convo, { content: "gone" })).body.id;
    await api("DELETE", `${M(convo)}/${deleted}`, { token: alice.token });
    const removed = (await send(alice, convo, { content: "awful" })).body.id;
    await removeByModerator(removed);
    for (const [id, code] of [[deleted, "chat/message-deleted"], [removed, "chat/message-removed"]]) {
      const r = await api("PATCH", `${M(convo)}/${id}`, { token: alice.token, body: { content: "back" } });
      expect([r.status, r.body.code]).toEqual([400, code]);
      expect((await row(id!)).content).not.toBe("back");
    }
  });
});

describe("reaction toggle", () => {
  it("answers counts, the caller's full set and delta", async () => {
    const id = (await send(alice, convo)).body.id;
    await react(bob, convo, id, "👍");
    expect((await react(alice, convo, id, "👍")).body).toEqual({ reactionCounts: { "👍": 2 }, userReactions: ["👍"], delta: 1 });
    expect((await react(alice, convo, id, "🔥")).body).toEqual({ reactionCounts: { "👍": 2, "🔥": 1 }, userReactions: ["👍", "🔥"], delta: 1 });
    expect((await react(alice, convo, id, "🔥")).body).toEqual({ reactionCounts: { "👍": 2 }, userReactions: ["👍"], delta: -1 });
    expect(await find(alice, convo, id)).toMatchObject({ reactionCounts: { "👍": 2 }, userReactions: ["👍"] });
  });

  it("survives concurrent toggles: rows and counts agree and nothing fails", async () => {
    const id = (await send(alice, convo)).body.id;
    const results = await Promise.all([...Array(5)].flatMap(() => [react(alice, convo, id), react(bob, convo, id)]));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    // Five toggles each: on, off, on, off, on.
    expect((await row(id)).reactionCounts).toEqual({ "🔥": 2 });
    expect(await getDb().select().from(chatMessageReactions).where(eq(chatMessageReactions.messageId, id))).toHaveLength(2);
  });

  it("stores characters that mean something in SQL or an array literal, and refuses more than one", async () => {
    const id = (await send(alice, convo)).body.id;
    for (const emoji of ["'", '"', "{", "}", ",", "\\"]) {
      expect((await react(alice, convo, id, emoji)).body).toMatchObject({ reactionCounts: { [emoji]: 1 }, delta: 1 });
      expect((await react(alice, convo, id, emoji)).body).toEqual({ reactionCounts: {}, userReactions: [], delta: -1 });
    }
    for (const emoji of ["a,b", "}'; drop table x; --", "🔥🔥", "\u0000", " "]) {
      const r = await react(alice, convo, id, emoji);
      expect([r.status, r.body.code]).toEqual([400, "chat/invalid-emoji"]);
    }
  });
});

describe("a reaction from before the one-character rule", () => {
  it("can be taken back, and not added again", async () => {
    const id = (await send(alice, convo)).body.id;
    await getDb().insert(chatMessageReactions).values([alice, bob].map((u) => ({ projectId, messageId: id, userId: u.id, emoji: ":fire:" })));
    await getDb().update(chatMessages).set({ reactionCounts: { ":fire:": 2 } }).where(eq(chatMessages.id, id));
    expect((await react(alice, convo, id, ":fire:")).body).toEqual({ reactionCounts: { ":fire:": 1 }, userReactions: [], delta: -1 });
    const again = await react(alice, convo, id, ":fire:");
    expect([again.status, again.body.code]).toEqual([400, "chat/invalid-emoji"]);
    expect((await row(id)).reactionCounts).toEqual({ ":fire:": 1 });
  });
});

describe("a message id works only in its own conversation", () => {
  /** A conversation the outsider is not in, with a message, and a group of the outsider's own. */
  async function outsiderSetup() {
    const outsider = await createUser(projectId);
    const own = await newGroup(outsider);
    const target = (await send(alice, convo, { content: "private words" })).body.id as string;
    await react(alice, convo, target);
    return { outsider, own, target };
  }

  it("reaction: 404, nothing stored, no counts leaked", async () => {
    const { outsider, own, target } = await outsiderSetup();
    for (const id of [target, randomUUID(), "not-a-uuid"]) {
      const r = await react(outsider, own, id);
      expect([r.status, r.body.code]).toEqual([404, "chat/message-not-found"]);
      expect(r.body).not.toHaveProperty("reactionCounts");
    }
    expect((await row(target)).reactionCounts).toEqual({ "🔥": 1 });
    expect(await getDb().select().from(chatMessageReactions)
      .where(and(eq(chatMessageReactions.messageId, target), eq(chatMessageReactions.userId, outsider.id)))).toHaveLength(0);
  });

  it("parent and quote: 400, nothing sent, no reply counted, over JSON and multipart", async () => {
    const { outsider, own, target } = await outsiderSetup();
    for (const [field, code] of [["parentMessageId", "chat/invalid-parent"], ["quotedMessageId", "chat/invalid-quote"]] as const) {
      for (const id of [target, randomUUID()]) {
        const r = await send(outsider, own, { content: "hook", [field]: id });
        expect([r.status, r.body.code]).toEqual([400, code]);
        const form = new FormData();
        form.append("content", "hook");
        form.append(field, id);
        const res = await app.request(M(own), { method: "POST", headers: { authorization: `Bearer ${outsider.token}` }, body: form });
        expect([res.status, ((await res.json()) as any).code]).toEqual([400, code]);
      }
    }
    expect((await row(target)).threadReplyCount).toBe(0);
    expect((await list(outsider, own)).body.messages).toEqual([]);
  });

  it("someone banned from a space can't reach its chat's messages through a group of their own", async () => {
    const member = await createUser(projectId);
    const spaceId = (await api("POST", `${B}/spaces`, { token: alice.token, body: { name: "S" } })).body.id;
    await api("POST", `${B}/spaces/${spaceId}/join`, { token: member.token });
    const chat = (await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: alice.token })).body.id;
    await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: member.token });
    const target = (await send(alice, chat, { content: "space words" })).body.id;
    expect((await react(member, chat, target)).status).toBe(200);
    expect((await api("PATCH", `${B}/spaces/${spaceId}/members/${member.id}/ban`, { token: alice.token })).status).toBe(200);
    const own = await newGroup(member);
    expect((await react(member, own, target)).status).toBe(404);
    expect((await send(member, own, { content: "x", quotedMessageId: target })).status).toBe(400);
    expect((await send(member, own, { content: "x", parentMessageId: target })).status).toBe(400);
    expect(await row(target)).toMatchObject({ reactionCounts: { "🔥": 1 }, threadReplyCount: 0 });
  });

  it("another project's message is refused", async () => {
    const other = await createProject();
    try {
      const u = await createUser(other);
      const oc = (await api("POST", `${base(other)}/chat/conversations`, { token: u.token, body: { type: "group" } })).body.id;
      const target = (await send(alice, convo)).body.id;
      const messages = `${base(other)}/chat/conversations/${oc}/messages`;
      for (const [field, code] of [["quotedMessageId", "chat/invalid-quote"], ["parentMessageId", "chat/invalid-parent"]] as const) {
        const r = await api("POST", messages, { token: u.token, body: { content: "x", [field]: target } });
        expect([r.status, r.body.code]).toEqual([400, code]);
      }
      const r = await api("POST", `${messages}/${target}/reactions`, { token: u.token, body: { emoji: "🔥" } });
      expect([r.status, r.body.code]).toEqual([404, "chat/message-not-found"]);
      expect(await row(target)).toMatchObject({ reactionCounts: {}, threadReplyCount: 0 });
    } finally { await deleteProject(other); }
  });

  it("a foreign id stored before ids were checked is never served", async () => {
    const { outsider, own, target } = await outsiderSetup();
    const [planted] = await getDb().insert(chatMessages).values({ projectId, conversationId: own, userId: outsider.id, content: "old", quotedMessageId: target }).returning();
    const res = await list(outsider, own);
    expect(res.body.messages[0]).toMatchObject({ id: planted!.id, quotedMessage: null });
    expect(JSON.stringify(res.body)).not.toContain("private words");
  });

  it("nor is one from another conversation on the same page of the inbox", async () => {
    const [one, two] = [await newGroup(alice), await newGroup(alice)];
    const other = (await send(alice, one, { content: "in one" })).body.id;
    await getDb().insert(chatMessages).values({ projectId, conversationId: two, userId: alice.id, content: "in two", quotedMessageId: other });
    const inbox = (await api("GET", `${B}/chat/conversations`, { token: alice.token })).body.conversations;
    expect(inbox.find((x: any) => x.id === one).lastMessage.id).toBe(other);
    expect(inbox.find((x: any) => x.id === two).lastMessage).toMatchObject({ quotedMessageId: other, quotedMessage: null });
  });
});

describe("a quote shows what the list shows", () => {
  it("removed by a moderator: null for members, whole for a project admin, null in the admin's own event", async () => {
    const admin = { id: alice.id, token: await signToken(alice.id, "visitor", true, false, false, false, projectId) };
    const quoted = (await send(bob, convo, { content: "awful words" })).body.id;
    const quote = (await send(alice, convo, { content: "re", quotedMessageId: quoted })).body.id;
    const reply = (await send(alice, convo, { content: "reply", parentMessageId: quoted })).body.id;
    await removeByModerator(quoted);

    for (const u of [alice, bob]) {
      const seen = await list(u, convo);
      expect(seen.body.messages.find((m: any) => m.id === quote)).toMatchObject({ quotedMessageId: quoted, quotedMessage: null });
      expect(JSON.stringify(seen.body)).not.toContain("awful words");
      expect(await find(u, convo, reply, `?parentId=${quoted}`)).toMatchObject({ parentMessage: null });
      // and it can't be reached by quoting, replying or reacting
      expect((await send(u, convo, { content: "x", quotedMessageId: quoted })).body.code).toBe("chat/invalid-quote");
      expect((await send(u, convo, { content: "x", parentMessageId: quoted })).body.code).toBe("chat/invalid-parent");
      expect((await react(u, convo, quoted)).status).toBe(404);
    }

    expect((await find(admin, convo, quote)).quotedMessage).toMatchObject({ content: "awful words", moderationStatus: "removed" });
    const sent = await send(admin, convo, { content: "for the record", quotedMessageId: quoted });
    expect(sent.body.quotedMessage.content).toBe("awful words");
    expect(JSON.stringify(await createdEvent(sent.body.id))).not.toContain("awful words");
  });

  it("deleted by its author: the same blanked message as at top level", async () => {
    (env as { CONTENT_DELETE_MODE: string }).CONTENT_DELETE_MODE = "soft";
    const quoted = (await send(bob, convo, { content: "regretted" })).body.id;
    const quote = (await send(alice, convo, { content: "re", quotedMessageId: quoted })).body.id;
    await api("DELETE", `${M(convo)}/${quoted}`, { token: bob.token });
    const { quotedMessage, parentMessage, ...topLevel } = await find(alice, convo, quoted);
    expect([quotedMessage, parentMessage]).toEqual([null, null]);
    expect(topLevel).toMatchObject({ content: null, gif: null });
    expect((await find(alice, convo, quote)).quotedMessage).toEqual(topLevel);
  });
});

describe("multipart send", () => {
  const post = async (fields: Record<string, string | File>) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const res = await app.request(M(convo), { method: "POST", headers: { authorization: `Bearer ${alice.token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };

  it("a file-only message carries files and author, in the event too", async () => {
    setStorageForTest({ put: async () => "https://api.test/f.txt", publicUrl: () => "https://api.test/f.txt", remove: async () => {} });
    const r = await post({ files: new File(["hello"], "f.txt", { type: "text/plain" }), localId: "L2" });
    expect(r.status).toBe(201);
    const expected = { localId: "L2", user: { id: alice.id }, files: [{ chatMessageId: r.body.id }] };
    expect(r.body).toMatchObject(expected);
    expect(await createdEvent(r.body.id)).toMatchObject(expected);
  });

  it("is held to the same schema as a JSON send", async () => {
    for (const fields of [
      { content: "x".repeat(10001) }, { content: "x", parentMessageId: "not-a-uuid" }, { content: "x", metadata: "{broken" },
      { content: "x", mentions: '"text"' }, { gif: '{"url":"https://evil.test/pixel.gif"}' },
    ] as Record<string, string>[]) {
      const r = await post(fields);
      expect([r.status, r.body.code]).toEqual([400, "chat/invalid-body"]);
    }
    expect((await post({ metadata: "{}" })).body.code).toBe("chat/empty-message");
  });
});
