// Integration: reporting a chat message and acting on the report. Who may report, who gets to see it,
// and that nobody else ever does. Real HTTP + socket.io server for the live event.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { io as connectClient } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import { chatMessages, reports, spaceMembers } from "../../src/db/schema/index.js";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";

type TestUser = { id: string; token: string };
let projectId: string;
let B: string;
let admin: TestUser; // project admin, in no space

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  admin = await createUser(projectId);
  admin.token = await signToken(admin.id, "visitor", false, false, false, true, projectId);
});
afterAll(async () => { if (projectId) await deleteProject(projectId); });

const send = async (u: TestUser, convo: string, content = "words", extra = {}) =>
  (await api("POST", `${B}/chat/conversations/${convo}/messages`, { token: u.token, body: { content, ...extra } })).body.id as string;
const report = (u: TestUser, messageId: string, body = {}) =>
  api("POST", `${B}/reports`, { token: u.token, body: { targetType: "message", targetId: messageId, reason: "harassment", ...body } });
const moderated = (u: TestUser, query = "") => api("GET", `${B}/reports/moderated${query}`, { token: u.token });
const handle = (u: TestUser, spaceId: string, reportId: string, body: unknown) =>
  api("PATCH", `${B}/spaces/${spaceId}/chat/reports/${reportId}`, { token: u.token, body });
const rowsFor = (messageId: string) => getDb().select().from(reports).where(eq(reports.targetId, messageId));
const message = async (id: string) => (await getDb().select().from(chatMessages).where(eq(chatMessages.id, id)))[0]!;
const memberStatus = async (spaceId: string, userId: string) => (await getDb().select().from(spaceMembers)
  .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId))))[0]?.status;
const outcome = (r: { status: number; body: any }) => [r.status, r.body.code];

/** A space whose chat everyone has opened, and a message from the author. */
async function scene() {
  const [owner, mod, author, member] = await Promise.all([1, 2, 3, 4].map(() => createUser(projectId))) as [TestUser, TestUser, TestUser, TestUser];
  const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "Space" } })).body.id as string;
  for (const u of [mod, author, member]) await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  await api("PATCH", `${B}/spaces/${spaceId}/members/${mod.id}/role`, { token: owner.token, body: { role: "moderator" } });
  let convo = "";
  for (const u of [owner, mod, author, member]) convo = (await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token })).body.id;
  return { owner, mod, author, member, spaceId, convo, messageId: await send(author, convo) };
}

describe("who may report a chat message", () => {
  it("refuses someone outside the space, and someone who has left it, on both routes", async () => {
    const s = await scene();
    const outsider = await createUser(projectId);
    await api("DELETE", `${B}/spaces/${s.spaceId}/leave`, { token: s.member.token });
    for (const u of [outsider, s.member]) {
      expect(outcome(await report(u, s.messageId))).toEqual([403, "chat/not-a-member"]);
      expect((await api("POST", `${B}/chat/conversations/${s.convo}/messages/${s.messageId}/report`, { token: u.token, body: { reason: "spam" } })).status).toBe(403);
    }
    expect(await rowsFor(s.messageId)).toHaveLength(0);
  });

  it("refuses a space's message reported through a group of the reporter's own", async () => {
    const s = await scene();
    const outsider = await createUser(projectId);
    const group = (await api("POST", `${B}/chat/conversations`, { token: outsider.token, body: { type: "group" } })).body.id;
    const r = await api("POST", `${B}/chat/conversations/${group}/messages/${s.messageId}/report`, { token: outsider.token, body: { reason: "spam" } });
    expect(outcome(r)).toEqual([404, "chat/message-not-found"]);
    expect(await rowsFor(s.messageId)).toHaveLength(0);
  });

  it("refuses a message of another project, a missing one, a malformed id, and no sign-in", async () => {
    const s = await scene();
    const other = await createProject();
    try {
      const stranger = await createUser(other);
      const r = await api("POST", `${base(other)}/reports`, { token: stranger.token, body: { targetType: "message", targetId: s.messageId, reason: "spam" } });
      expect(outcome(r)).toEqual([404, "chat/message-not-found"]);
    } finally { await deleteProject(other); }
    expect(outcome(await report(s.member, s.spaceId))).toEqual([404, "chat/message-not-found"]);
    expect((await report(s.member, "nope")).status).toBe(400);
    expect((await api("POST", `${B}/reports`, { body: { targetType: "message", targetId: s.messageId, reason: "spam" } })).status).toBe(401);
  });

  it("refuses a deleted message, a removed one, and one's own", async () => {
    const s = await scene();
    expect(outcome(await report(s.author, s.messageId))).toEqual([400, "reports/self-report"]);
    const deleted = await send(s.author, s.convo);
    const removed = await send(s.author, s.convo);
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.id, deleted));
    await getDb().update(chatMessages).set({ moderationStatus: "removed" }).where(eq(chatMessages.id, removed));
    for (const id of [deleted, removed]) {
      expect(outcome(await report(s.member, id))).toEqual([404, "chat/message-not-found"]);
      expect(await rowsFor(id)).toHaveLength(0);
    }
  });

  it("stores the message's own space, whatever the body says, on both routes", async () => {
    const s = await scene();
    const other = await scene();
    const r = await report(s.member, s.messageId, { spaceId: other.spaceId, details: "look" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ targetType: "message", targetId: s.messageId, spaceId: s.spaceId, reason: "harassment", details: "look" });
    const second = await send(s.author, s.convo);
    await api("POST", `${B}/chat/conversations/${s.convo}/messages/${second}/report`, { token: s.member.token, body: { reason: "spam" } });
    expect((await rowsFor(second)).map((x) => x.spaceId)).toEqual([s.spaceId]);
    expect((await moderated(other.owner)).body.data).toEqual([]);
  });

  it("a repeat is answered with the open report, even at the same moment; a resolved one is closed", async () => {
    const s = await scene();
    const twice = await Promise.all([report(s.member, s.messageId), report(s.member, s.messageId)]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(twice[0].body.id).toBe(twice[1].body.id);
    expect(await rowsFor(s.messageId)).toHaveLength(1);
    await handle(s.mod, s.spaceId, twice[0].body.id, { actions: ["dismiss"] });
    expect((await report(s.member, s.messageId)).status).toBe(201);
  });

  it("a repeat gives a report filed before spaces were stored to the space's moderators", async () => {
    const s = await scene();
    await getDb().insert(reports).values({ projectId, reporterId: s.member.id, targetType: "message", targetId: s.messageId, reason: "old" });
    expect((await report(s.member, s.messageId)).status).toBe(200);
    expect((await rowsFor(s.messageId)).map((r) => [r.reason, r.spaceId])).toEqual([["old", s.spaceId]]);
  });
});

describe("who sees the report", () => {
  it("the space's owner and moderators and project admins; no member, reporter, author or other moderator", async () => {
    const s = await scene();
    const elsewhere = await scene();
    const id = (await report(s.member, s.messageId)).body.id;
    for (const u of [s.owner, s.mod, admin]) {
      for (const list of ["moderated?status=pending", "pending?limit=100"]) {
        const r = await api("GET", `${B}/reports/${list}`, { token: u.token });
        expect(r.body.data.map((x: any) => x.id)).toContain(id);
      }
    }
    for (const u of [s.member, s.author, elsewhere.owner, elsewhere.mod]) {
      for (const list of ["moderated", "pending", "resolved"]) {
        expect((await api("GET", `${B}/reports/${list}`, { token: u.token })).body.data).toEqual([]);
      }
      expect(outcome(await moderated(u, `?spaceId=${s.spaceId}`))).toEqual([403, "reports/forbidden"]);
    }
  });

  it("a moderator who is demoted, or whose space is deleted, sees it no more", async () => {
    const s = await scene();
    await report(s.member, s.messageId);
    await api("PATCH", `${B}/spaces/${s.spaceId}/members/${s.mod.id}/role`, { token: s.owner.token, body: { role: "member" } });
    expect((await moderated(s.mod)).body.data).toEqual([]);
    await api("PATCH", `${B}/spaces/${s.spaceId}/members/${s.mod.id}/role`, { token: s.owner.token, body: { role: "moderator" } });
    expect((await moderated(s.mod)).body.data).toHaveLength(1);
    await api("DELETE", `${B}/spaces/${s.spaceId}`, { token: s.owner.token });
    expect((await moderated(s.mod)).body.data).toEqual([]);
  });

  it("never the reported person, even as a moderator or a project admin, in any list or by id", async () => {
    const s = await scene();
    const byMod = await send(s.mod, s.convo);
    const id = (await report(s.member, byMod)).body.id;
    const modAsAdmin = { id: s.mod.id, token: await signToken(s.mod.id, "visitor", false, false, false, true, projectId) };
    for (const u of [s.mod, modAsAdmin]) {
      for (const list of ["moderated", "pending", "resolved"]) {
        const r = await api("GET", `${B}/reports/${list}?limit=100`, { token: u.token });
        expect(r.body.data.map((x: any) => x.targetId)).not.toContain(byMod);
      }
      expect(outcome(await handle(u, s.spaceId, id, { actions: ["dismiss"] }))).toEqual([404, "reports/not-found"]);
    }
    expect(outcome(await api("PATCH", `${B}/reports/${id}/resolve`, { token: modAsAdmin.token, body: { action: "dismiss" } }))).toEqual([404, "reports/not-found"]);
    expect((await rowsFor(byMod))[0]!.resolvedAt).toBeNull();
    expect((await moderated(s.owner)).body.data.map((x: any) => x.id)).toEqual([id]);
  });

  it("a group's message goes to project admins without its content, never to a space the group names", async () => {
    const s = await scene();
    const [a, b] = await Promise.all([createUser(projectId), createUser(projectId)]);
    const group = (await api("POST", `${B}/chat/conversations`, { token: a.token, body: { type: "group", memberIds: [b.id], spaceId: s.spaceId } })).body.id;
    const id = await send(a, group, "between us");
    const r = await report(b, id);
    expect(r.body.spaceId).toBeNull();
    for (const u of [s.owner, s.mod]) expect((await moderated(u)).body.data).toEqual([]);
    const pending = await api("GET", `${B}/reports/pending?limit=100`, { token: admin.token });
    expect(pending.body.data.map((x: any) => x.id)).toContain(r.body.id);
    expect(JSON.stringify((await moderated(admin, "?limit=100")).body)).not.toContain("between us");
  });

  it("is the SDK's Report: one item per message, everyone who reported it, the message and the space", async () => {
    const s = await scene();
    const first = (await report(s.member, s.messageId, { details: "first" })).body.id;
    await report(s.owner, s.messageId, { reason: "spam" });
    const { body } = await moderated(s.mod, `?spaceId=${s.spaceId}&targetType=message&status=pending&sortBy=old&page=1&limit=20`);
    expect(body.pagination).toMatchObject({ page: 1, totalItems: 1, hasMore: false });
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: first, projectId, spaceId: s.spaceId, targetId: s.messageId, targetType: "message", reporterCount: 2,
      status: "pending", actionTaken: null, deletedAt: null, space: { id: s.spaceId },
      target: { id: s.messageId, content: "words", user: { id: s.author.id } },
    });
    expect(body.data[0].userReports.map((r: any) => [r.userId, r.reason, r.details])).toEqual([[s.member.id, "harassment", "first"], [s.owner.id, "spam", null]]);
    for (const q of ["?targetType=comment", "?status=actioned", "?status=on-hold"]) expect((await moderated(s.mod, q)).body.data).toEqual([]);
    expect((await moderated(s.mod, "?status=nope")).status).toBe(400);
  });

  it("sorts and pages by when the reports were opened", async () => {
    const s = await scene();
    const later = await send(s.author, s.convo, "later");
    await report(s.member, s.messageId);
    await report(s.member, later);
    const targets = async (q: string) => (await moderated(s.mod, q)).body.data.map((r: any) => r.targetId);
    expect(await targets("")).toEqual([later, s.messageId]);
    expect(await targets("?sortBy=old")).toEqual([s.messageId, later]);
    expect(await targets("?limit=1&page=2")).toEqual([s.messageId]);
  });

  it("shows a moderator the words of a message its author has deleted; nobody else gets them back", async () => {
    const s = await scene();
    const quoted = await send(s.author, s.convo, "quoted secret");
    const id = await send(s.author, s.convo, "cruel words", { quotedMessageId: quoted, metadata: { k: "v" } });
    await report(s.member, id);
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.conversationId, s.convo));
    for (const u of [s.mod, admin]) {
      const item = (await moderated(u, `?spaceId=${s.spaceId}`)).body.data[0];
      expect(item.target).toMatchObject({ id, content: "cruel words", metadata: { k: "v" }, quotedMessage: { id: quoted, content: null } });
      expect(item.target.userDeletedAt).toBeTruthy();
    }
    for (const u of [s.member, s.author]) {
      expect((await moderated(u)).body.data).toEqual([]);
      const list = await api("GET", `${B}/chat/conversations/${s.convo}/messages`, { token: u.token });
      expect(JSON.stringify(list.body)).not.toContain("cruel words");
    }
    const modList = await api("GET", `${B}/chat/conversations/${s.convo}/messages`, { token: s.mod.token });
    expect(JSON.stringify(modList.body)).not.toContain("cruel words");
  });
});

describe("acting on a chat report", () => {
  it("refuses a member, the reporter, the author, an outsider, another space's moderator and no sign-in", async () => {
    const s = await scene();
    const elsewhere = await scene();
    const id = (await report(s.member, s.messageId)).body.id;
    for (const u of [s.member, s.author, elsewhere.owner, elsewhere.mod]) {
      expect(outcome(await handle(u, s.spaceId, id, { actions: ["remove-message"] }))).toEqual([403, "spaces/insufficient-role"]);
    }
    // Their own space in the path does not reach it either.
    expect(outcome(await handle(elsewhere.owner, elsewhere.spaceId, id, { actions: ["remove-message"] }))).toEqual([404, "reports/not-found"]);
    expect((await api("PATCH", `${B}/spaces/${s.spaceId}/chat/reports/${id}`, { body: { actions: ["dismiss"] } })).status).toBe(401);
    expect((await message(s.messageId)).moderationStatus).toBeNull();
    expect((await rowsFor(s.messageId))[0]!.resolvedAt).toBeNull();
  });

  it("refuses a body that disagrees with the report, and changes nothing", async () => {
    const s = await scene();
    const other = await send(s.member, s.convo);
    const id = (await report(s.member, s.messageId)).body.id;
    const cases: [unknown, number, string][] = [
      [{ actions: ["remove-message"], messageId: other }, 400, "reports/target-mismatch"],
      [{ actions: ["ban-user"], userId: s.member.id }, 400, "reports/user-not-author"],
      [{ actions: ["remove-message"], actingUserId: s.owner.id }, 403, "reports/acting-user-mismatch"],
      [{ actions: ["dismiss", "remove-message"] }, 400, "reports/invalid-body"],
      [{ actions: [] }, 400, "reports/invalid-body"],
    ];
    for (const [body, status, code] of cases) expect(outcome(await handle(s.mod, s.spaceId, id, body))).toEqual([status, code]);
    expect(outcome(await handle(s.mod, s.spaceId, "nope", { actions: ["dismiss"] }))).toEqual([404, "reports/not-found"]);
    expect(outcome(await handle(s.mod, "nope", id, { actions: ["dismiss"] }))).toEqual([404, "spaces/not-found"]);
    for (const m of [other, s.messageId]) expect((await message(m)).moderationStatus).toBeNull();
    expect(await memberStatus(s.spaceId, s.member.id)).toBe("active");
    expect((await rowsFor(s.messageId))[0]!.resolvedAt).toBeNull();
  });

  it("a refused ban leaves the message and the report as they were", async () => {
    const s = await scene();
    const byOwner = await send(s.owner, s.convo);
    const id = (await report(s.member, byOwner)).body.id;
    expect(outcome(await handle(s.mod, s.spaceId, id, { actions: ["remove-message", "ban-user"] }))).toEqual([403, "spaces/cannot-ban-owner"]);
    expect((await message(byOwner)).moderationStatus).toBeNull();
    expect((await rowsFor(byOwner))[0]!.resolvedAt).toBeNull();
  });

  it("removes the message for the room, resolves everyone's report of it, and records why", async () => {
    const s = await scene();
    const id = (await report(s.member, s.messageId)).body.id;
    await report(s.owner, s.messageId);
    let port = 0;
    let server!: ReturnType<typeof serve>;
    await new Promise<void>((ok) => { server = serve({ fetch: createApp().fetch, port: 0 }, (i) => { port = i.port; ok(); }); });
    const io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
    const socket = connectClient(`http://localhost:${port}`, { auth: { token: s.member.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    try {
      await new Promise<void>((ok, no) => { socket.on("connect", ok); socket.on("connect_error", no); });
      const events: any[] = [];
      socket.onAny((event, payload) => events.push([event, payload]));
      socket.emit("join:conversation", { conversationId: s.convo });
      await new Promise((r) => setTimeout(r, 300));
      const r = await handle(s.mod, s.spaceId, id, { messageId: s.messageId, actions: ["remove-message"], summary: "abusive", reason: "rule 1", actingUserId: s.mod.id });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ message: "Report handled successfully.", code: "report/handled" });
      await new Promise((ok) => setTimeout(ok, 300));
      expect(events).toEqual([["message:removed", { messageId: s.messageId, conversationId: s.convo }]]);
    } finally {
      socket.close(); io.close();
      await new Promise<void>((ok) => server.close(() => ok()));
    }
    expect(await message(s.messageId)).toMatchObject({ moderationStatus: "removed", moderationReason: "rule 1", moderatedById: s.mod.id, moderatedByType: "user", content: "words" });
    const list = await api("GET", `${B}/chat/conversations/${s.convo}/messages`, { token: s.member.token });
    expect(list.body.messages.map((m: any) => m.id)).not.toContain(s.messageId);
    expect((await moderated(s.mod, "?status=pending")).body.data).toEqual([]);
    const [item, ...rest] = (await moderated(s.owner, "?status=actioned")).body.data;
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ id, status: "actioned", actionTaken: "abusive", reporterCount: 2, target: { content: "words" } });
    expect(await memberStatus(s.spaceId, s.author.id)).toBe("active");
  });

  it("bans the author from the space and its chat", async () => {
    const s = await scene();
    const id = (await report(s.member, s.messageId)).body.id;
    expect((await handle(s.mod, s.spaceId, id, { actions: ["ban-user"], userId: s.author.id })).status).toBe(200);
    expect(await memberStatus(s.spaceId, s.author.id)).toBe("banned");
    expect((await api("GET", `${B}/chat/conversations/${s.convo}/messages`, { token: s.author.token })).status).toBe(403);
    expect((await message(s.messageId)).moderationStatus).toBeNull();
  });

  it("dismisses without touching the message, and can be handled again; the first removal's record stays", async () => {
    const s = await scene();
    const id = (await report(s.member, s.messageId)).body.id;
    expect((await handle(s.mod, s.spaceId, id, { actions: ["dismiss"], summary: "fine" })).status).toBe(200);
    expect((await message(s.messageId)).moderationStatus).toBeNull();
    expect((await moderated(s.mod, "?status=dismissed")).body.data[0]).toMatchObject({ id, status: "dismissed", actionTaken: "fine" });
    expect((await handle(s.owner, s.spaceId, id, { actions: ["remove-message"], reason: "on reflection" })).status).toBe(200);
    expect((await handle(s.mod, s.spaceId, id, { actions: ["remove-message"], reason: "again" })).status).toBe(200);
    expect(await message(s.messageId)).toMatchObject({ moderationStatus: "removed", moderationReason: "on reflection", moderatedById: s.owner.id });
  });

  it("a project admin's resolve removes a reported group message", async () => {
    const [a, b] = await Promise.all([createUser(projectId), createUser(projectId)]);
    const group = (await api("POST", `${B}/chat/conversations`, { token: a.token, body: { type: "group", memberIds: [b.id] } })).body.id;
    const messageId = await send(a, group);
    const id = (await report(b, messageId)).body.id;
    expect((await api("PATCH", `${B}/reports/${id}/resolve`, { token: admin.token, body: { action: "removed" } })).status).toBe(200);
    expect((await message(messageId)).moderationStatus).toBe("removed");
  });
});
