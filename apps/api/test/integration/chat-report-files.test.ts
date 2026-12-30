// Integration: whoever handles a report sees the reported message's files, deleted or removed too, through the API and
// without ever learning an address. Nobody else does.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { serve } from "@hono/node-server";
import sharp from "sharp";
import { createApp } from "../../src/app.js";
import { getDb } from "../../src/db/index.js";
import { files, reports } from "../../src/db/schema/index.js";
import { logger } from "../../src/lib/logger.js";
import { MAX_READS, MAX_READS_PER_PERSON } from "../../src/lib/report-file-reads.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";

type TestUser = { id: string; token: string };
const app = createApp();
let projectId: string;
let B: string;
let admin: TestUser;

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  admin = await createUser(projectId);
  admin.token = await signToken(admin.id, "visitor", false, false, false, true, projectId);
});
afterEach(() => { setStorageForTest(null); vi.restoreAllMocks(); });
afterAll(async () => { if (projectId) await deleteProject(projectId); });

/** Objects in memory; `beforeMove` can hold a move up, `onGet` runs before each read. */
function fakeStore() {
  const store = { objects: new Map<string, Uint8Array>(), beforeMove: async () => {}, onGet: async (_key: string) => {} };
  setStorageForTest({
    put: async (key, bytes) => { store.objects.set(key, bytes); return `https://media.test/${key}`; },
    publicUrl: (key) => `https://media.test/${key}`,
    move: async (from, to) => {
      await store.beforeMove();
      const bytes = store.objects.get(from);
      if (!bytes) return store.objects.has(to);
      store.objects.set(to, bytes);
      store.objects.delete(from);
      return true;
    },
    get: async (key) => {
      await store.onGet(key);
      const bytes = store.objects.get(key);
      return bytes ? { body: new Response(bytes as Uint8Array<ArrayBuffer>).body!, size: bytes.length } : null;
    },
    remove: async () => {},
  });
  return store;
}

const picture = async () => new File([new Uint8Array(await sharp({ create: { width: 40, height: 30, channels: 3, background: "red" } }).png().toBuffer())], "p.png", { type: "image/png" });
const page = () => new File(["<script>alert(1)</script>"], "page.html", { type: "text/html" });

async function sendFiles(u: TestUser, convo: string, attached: File[]): Promise<string> {
  const form = new FormData();
  form.append("content", "cruel");
  for (const f of attached) form.append("files", f);
  const res = await app.request(`${B}/chat/conversations/${convo}/messages`, { method: "POST", headers: { authorization: `Bearer ${u.token}` }, body: form });
  expect(res.status).toBe(201);
  return (await res.json() as any).id;
}

/** A space with an owner, a moderator, an author and a member who reported the author's message with two files. */
async function scene(attached?: File[]) {
  const [owner, mod, author, member] = await Promise.all([1, 2, 3, 4].map(() => createUser(projectId))) as [TestUser, TestUser, TestUser, TestUser];
  const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "S" } })).body.id as string;
  for (const u of [mod, author, member]) await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
  await api("PATCH", `${B}/spaces/${spaceId}/members/${mod.id}/role`, { token: owner.token, body: { role: "moderator" } });
  let convo = "";
  for (const u of [owner, mod, author, member]) convo = (await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token })).body.id;
  const messageId = await sendFiles(author, convo, attached ?? [await picture(), page()]);
  const reportId = (await report(member, messageId)).body.id as string;
  return { owner, mod, author, member, spaceId, convo, messageId, reportId };
}
const report = (u: TestUser, targetId: string) => api("POST", `${B}/reports`, { token: u.token, body: { targetType: "message", targetId, reason: "spam" } });
const filesOf = (messageId: string) => getDb().select().from(files).where(eq(files.chatMessageId, messageId)).orderBy(files.position, files.createdAt, files.id);
const item = async (u: TestUser, messageId: string) => (await api("GET", `${B}/reports/moderated?targetId=${messageId}`, { token: u.token })).body.data[0];
const open = (u: TestUser | null, reportId: string, fileId: string, b = B, method = "GET") =>
  app.request(`${b}/reports/${reportId}/files/${fileId}`, { method, headers: u ? { authorization: `Bearer ${u.token}` } : {} });
/** Reads it to the end: an unread body keeps one of the few places (lib/report-file-reads.ts). */
const opens = async (u: TestUser, reportId: string, fileId: string) => { const res = await open(u, reportId, fileId); await res.arrayBuffer(); expect(res.status).toBe(200); };
const moved = (messageId: string) => vi.waitFor(async () => { for (const r of await filesOf(messageId)) expect(r.relocatedAt).toBeInstanceOf(Date); }, 5000);
const refused = async (u: TestUser, reportId: string, fileId: string) => {
  const res = await open(u, reportId, fileId);
  expect([res.status, (await res.json() as any).code]).toEqual([404, "reports/file-not-found"]);
};

type Scene = Awaited<ReturnType<typeof scene>>;
const states: [string, (s: Scene) => Promise<unknown>, (s: Scene) => TestUser[]][] = [
  ["still in the chat", async () => {}, (s) => [s.owner, s.mod, admin]],
  ["deleted by its author", (s) => api("DELETE", `${B}/chat/conversations/${s.convo}/messages/${s.messageId}`, { token: s.author.token }), (s) => [s.owner, s.mod, admin]],
  // Which also resolves the report: a handled one stays readable, words and files alike.
  ["removed by a moderator", (s) => api("PATCH", `${B}/spaces/${s.spaceId}/chat/reports/${s.reportId}`, { token: s.mod.token, body: { actions: ["remove-message"] } }), (s) => [s.owner, s.mod, admin]],
  ["in a deleted chat", (s) => api("DELETE", `${B}/chat/conversations/${s.convo}`, { token: s.owner.token }), (s) => [s.owner, s.mod, admin]],
  // A deleted space has no moderators any more, as for the words.
  ["in a deleted space", (s) => api("DELETE", `${B}/spaces/${s.spaceId}`, { token: s.owner.token }), () => [admin]],
];

describe.each(states)("a reported message %s", (how, act, readers) => {
  it("shows its files to whoever handles the report, as bytes and never as an address", async () => {
    const store = fakeStore();
    const s = await scene();
    const before = await filesOf(s.messageId);
    const bytes = [...store.objects.entries()];
    await act(s);
    if (how !== "still in the chat") await moved(s.messageId);
    const after = await filesOf(s.messageId);
    const secrets = [...before, ...after].flatMap((r) => [r.originalPath, ...Object.values(((r.image as any)?.variants ?? {}) as object).flatMap((v: any) => [v.path, v.publicPath])]);

    for (const u of readers(s)) {
      const seen = await item(u, s.messageId);
      expect(seen.files).toHaveLength(2);
      const image = seen.files.find((f: any) => f.type === "image");
      const other = seen.files.find((f: any) => f.type !== "image");
      expect(image).toEqual({ id: expect.any(String), type: "image", mimeType: expect.stringMatching(/^image\//), size: expect.any(Number), width: 40, height: 30 });
      expect(other).toEqual({ id: expect.any(String), type: "document", mimeType: "text/html", size: 25, width: null, height: null });
      if (how !== "still in the chat") for (const secret of secrets) expect(JSON.stringify(seen)).not.toContain(secret);
      else for (const secret of secrets) expect(JSON.stringify(seen.files)).not.toContain(secret);

      const res = await open(u, s.reportId, image.id);
      expect(res.status).toBe(200);
      expect(Object.fromEntries(["content-type", "content-disposition", "cache-control", "x-content-type-options", "content-security-policy", "content-length", "location"].map((h) => [h, res.headers.get(h)]))).toEqual({
        "content-type": image.mimeType, "content-disposition": "attachment", "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox", "content-length": String(image.size), location: null,
      });
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(bytes.find(([k]) => k.includes(`${image.id}/original`))![1]));
      const html = await open(u, s.reportId, other.id);
      expect([html.status, html.headers.get("content-type"), await html.text()]).toEqual([200, "application/octet-stream", "<script>alert(1)</script>"]);
      for (const secret of secrets) for (const r of [res, html]) expect(JSON.stringify([...r.headers])).not.toContain(secret);
      const head = await open(u, s.reportId, image.id, B, "HEAD");
      expect([head.status, await head.text()]).toEqual([200, ""]);
    }
  });

  it("shows nobody else anything", async () => {
    fakeStore();
    const s = await scene();
    const elsewhere = await scene();
    const other = await createProject();
    try {
      const otherAdmin = await createUser(other);
      otherAdmin.token = await signToken(otherAdmin.id, "visitor", false, false, true, true, other);
      await act(s);
      const fileId = (await filesOf(s.messageId))[0]!.id;
      for (const u of [s.author, s.member, elsewhere.owner, elsewhere.mod, await createUser(projectId)]) {
        await refused(u, s.reportId, fileId);
        expect(await item(u, s.messageId)).toBeUndefined();
      }
      // Another project's admin: with their own token here, and asking for our ids over there.
      const foreign = await open(otherAdmin, s.reportId, fileId);
      expect(foreign.status).toBeGreaterThanOrEqual(401);
      expect(foreign.status).toBeLessThanOrEqual(404);
      expect((await open(otherAdmin, s.reportId, fileId, base(other))).status).toBe(404);
      expect((await open(null, s.reportId, fileId)).status).toBe(401);
    } finally { await deleteProject(other); }
  });
});

describe("a reported message's files", () => {
  it("are kept from the person reported, even as a moderator of the space or a project admin", async () => {
    fakeStore();
    const s = await scene();
    const byMod = await sendFiles(s.mod, s.convo, [await picture()]);
    const reportId = (await report(s.member, byMod)).body.id as string;
    const fileId = (await filesOf(byMod))[0]!.id;
    const asAdmin = { id: s.mod.id, token: await signToken(s.mod.id, "visitor", false, false, false, true, projectId) };
    for (const deleted of [false, true]) {
      if (deleted) { await api("DELETE", `${B}/chat/conversations/${s.convo}/messages/${byMod}`, { token: s.mod.token }); await moved(byMod); }
      for (const u of [s.mod, asAdmin]) await refused(u, reportId, fileId);
      await opens(s.owner, reportId, fileId);
    }
  });

  it("go with the role: a demoted or banned moderator has none", async () => {
    fakeStore();
    const s = await scene();
    const fileId = (await filesOf(s.messageId))[0]!.id;
    await opens(s.mod, s.reportId, fileId);
    await api("PATCH", `${B}/spaces/${s.spaceId}/members/${s.mod.id}/role`, { token: s.owner.token, body: { role: "member" } });
    await refused(s.mod, s.reportId, fileId);
    await api("PATCH", `${B}/spaces/${s.spaceId}/members/${s.mod.id}/role`, { token: s.owner.token, body: { role: "moderator" } });
    await api("PATCH", `${B}/spaces/${s.spaceId}/members/${s.mod.id}/ban`, { token: s.owner.token });
    await refused(s.mod, s.reportId, fileId);
  });

  it("are only the reported message's own: not another message's, a post's, or by a wrong id", async () => {
    const store = fakeStore();
    const s = await scene();
    const second = await sendFiles(s.author, s.convo, [page()]); // in the same chat, not reported
    const [post] = await getDb().insert(files).values({ projectId, userId: s.author.id, type: "document", originalPath: `https://media.test/${projectId}/files/post.txt` }).returning();
    store.objects.set(`${projectId}/files/post.txt`, new Uint8Array([1]));
    const mine = (await filesOf(s.messageId))[0]!.id;
    for (const fileId of [(await filesOf(second))[0]!.id, post!.id, crypto.randomUUID(), "nope"]) await refused(s.mod, s.reportId, fileId);
    for (const reportId of [crypto.randomUUID(), "nope", s.messageId]) await refused(s.mod, reportId, mine);
    // A report on something else that happens to carry the message's id gives nothing either.
    const [odd] = await getDb().insert(reports).values({ projectId, reporterId: s.member.id, targetType: "entity", targetId: s.messageId, reason: "x", spaceId: s.spaceId }).returning();
    await refused(s.mod, odd!.id, mine);
  });

  it("of a group or direct message reach nobody here, as their words don't", async () => {
    fakeStore();
    const s = await scene();
    const group = (await api("POST", `${B}/chat/conversations`, { token: s.author.token, body: { type: "group", name: "G", participantIds: [s.member.id], memberIds: [s.member.id] } })).body.id as string;
    const messageId = await sendFiles(s.author, group, [page()]);
    // Filed in the table: who may report is not the question here.
    const [row] = await getDb().insert(reports).values({ projectId, reporterId: s.member.id, targetUserId: s.author.id, targetType: "message", targetId: messageId, reason: "x" }).returning();
    const [posing] = await getDb().insert(reports).values({ projectId, reporterId: s.member.id, targetUserId: s.author.id, targetType: "message", targetId: messageId, reason: "x", spaceId: s.spaceId }).returning();
    const fileId = (await filesOf(messageId))[0]!.id;
    for (const u of [admin, s.owner]) for (const r of [row!, posing!]) await refused(u, r.id, fileId);
    expect((await item(s.owner, messageId)).files).toEqual([]);
  });

  it("reach no settings-read-only login, which still reads the words: same 404, no list, no address", async () => {
    fakeStore();
    const s = await scene();
    // A message still in the chat, that quotes one with a file: neither address may show.
    const form = new FormData();
    form.append("content", "live");
    form.append("quotedMessageId", s.messageId);
    form.append("files", page());
    const live = (await (await app.request(`${B}/chat/conversations/${s.convo}/messages`, { method: "POST", headers: { authorization: `Bearer ${s.author.token}` }, body: form })).json() as any).id as string;
    const liveReport = (await report(s.member, live)).body.id as string;
    const demoId = (await createUser(projectId)).id;
    const demos = [
      { id: demoId, token: await signToken(demoId, "visitor", true, false, false, false, projectId, true) },
      { id: demoId, token: await signToken(demoId, "visitor", false, false, true, true, projectId, true) },
      { id: s.mod.id, token: await signToken(s.mod.id, "visitor", false, false, false, false, projectId, true) },
    ];
    expect(JSON.stringify(await item(admin, live))).toContain("https://media.test/"); // what they would have seen
    for (const deleted of [false, true]) {
      if (deleted) { await api("DELETE", `${B}/chat/conversations/${s.convo}/messages/${s.messageId}`, { token: s.author.token }); await moved(s.messageId); }
      for (const demo of demos) for (const [messageId, reportId, words] of [[s.messageId, s.reportId, "cruel"], [live, liveReport, "live"]] as const) {
        const seen = await item(demo, messageId);
        expect([seen.files, seen.target.content, "files" in seen.target]).toEqual([[], words, false]);
        expect(JSON.stringify(seen)).not.toMatch(/media\.test|withheld/);
        await refused(demo, reportId, (await filesOf(messageId))[0]!.id);
        expect((await open(demo, reportId, (await filesOf(messageId))[0]!.id, B, "HEAD")).status).toBe(404);
      }
    }
  });

  it("are read a few at a time: unread ones hold a place until they are dropped", async () => {
    fakeStore();
    const s = await scene([page()]);
    const fileId = (await filesOf(s.messageId))[0]!.id;
    const admins = await Promise.all(Array.from({ length: MAX_READS / MAX_READS_PER_PERSON }, async () => {
      const u = await createUser(projectId);
      return { id: u.id, token: await signToken(u.id, "visitor", false, false, false, true, projectId) };
    }));
    const held: Response[] = [];
    const answer = async (u: TestUser) => { const r = await open(u, s.reportId, fileId); return [r.status, r.headers.get("retry-after"), (await r.json() as any).code]; };
    for (let i = 0; i < MAX_READS_PER_PERSON; i += 1) held.push(await open(admins[0]!, s.reportId, fileId));
    expect(await answer(admins[0]!)).toEqual([429, "10", "reports/too-many-files-open"]);
    for (const u of admins.slice(1)) for (let i = 0; i < MAX_READS_PER_PERSON; i += 1) held.push(await open(u, s.reportId, fileId));
    expect(held.map((r) => r.status)).toEqual(Array(MAX_READS).fill(200));
    expect(await answer(s.mod)).toEqual([503, "10", "reports/file-unavailable"]);
    await refused(s.member, s.reportId, fileId); // who may not see it learns nothing of this
    // Read to the end, or dropped: either gives the place back.
    expect(await held.pop()!.text()).toBe("<script>alert(1)</script>");
    expect(await (await open(s.mod, s.reportId, fileId)).text()).toBe("<script>alert(1)</script>");
    for (const r of held) await r.body!.cancel();
    // And so do a HEAD and a failed read.
    for (let i = 0; i <= MAX_READS_PER_PERSON; i += 1) expect((await open(s.mod, s.reportId, fileId, B, "HEAD")).status).toBe(200);
    const store = fakeStore(); // empty
    for (let i = 0; i <= MAX_READS_PER_PERSON; i += 1) await refused(s.mod, s.reportId, fileId);
    store.onGet = async () => { throw new Error("down"); };
    for (let i = 0; i <= MAX_READS_PER_PERSON; i += 1) expect(await answer(s.mod)).toEqual([503, "10", "reports/file-unavailable"]);
  });

  it("free their place at once when whoever asked leaves before storage has answered", async () => {
    const store = fakeStore();
    const s = await scene([page()]);
    const fileId = (await filesOf(s.messageId))[0]!.id;
    const errors = vi.spyOn(logger, "error");
    let answer = () => {};
    let asked = 0;
    const slow = new Promise<void>((r) => { answer = r; });
    store.onGet = async () => { asked += 1; await slow; };
    const server = await new Promise<ReturnType<typeof serve>>((ok) => { const x = serve({ fetch: app.fetch, port: 0 }, () => ok(x)); });
    try {
      const { port } = server.address() as AddressInfo;
      const leaving = new AbortController();
      const gone = Array.from({ length: MAX_READS_PER_PERSON }, () =>
        fetch(`http://localhost:${port}${B}/reports/${s.reportId}/files/${fileId}`, { headers: { authorization: `Bearer ${s.mod.token}` }, signal: leaving.signal }));
      const outcomes = Promise.allSettled(gone);
      await vi.waitFor(() => expect(asked).toBe(MAX_READS_PER_PERSON));
      expect((await open(s.mod, s.reportId, fileId)).status).toBe(429);
      leaving.abort();
      expect((await outcomes).every((o) => o.status === "rejected")).toBe(true);
      store.onGet = async () => {};
      await vi.waitFor(() => opens(s.mod, s.reportId, fileId)); // long before storage answers the others
      expect(errors).not.toHaveBeenCalled(); // someone leaving is no storage failure
    } finally { answer(); await new Promise<void>((r) => server.close(() => r())); }
  });

  it("can be read at any point of the move", async () => {
    const store = fakeStore();
    const s = await scene([await picture()]);
    const fileId = (await filesOf(s.messageId))[0]!.id;
    const size = (await item(s.mod, s.messageId)).files[0].size;
    const readable = async () => { const r = await open(s.mod, s.reportId, fileId); expect([r.status, (await r.arrayBuffer()).byteLength]).toEqual([200, size]); };
    // Claimed, nothing moved yet.
    let release = () => {};
    let held = 0;
    const gate = new Promise<void>((r) => { release = r; });
    store.beforeMove = async () => { held += 1; await gate; };
    await api("DELETE", `${B}/chat/conversations/${s.convo}/messages/${s.messageId}`, { token: s.author.token });
    await vi.waitFor(() => expect(held).toBe(1));
    await readable();
    // The move finishes between reading the row and reading the object.
    let first = true;
    store.onGet = async (key) => { if (first && !key.startsWith("withheld/")) { first = false; release(); await moved(s.messageId); } };
    await readable();
    expect(first).toBe(false);
    await readable();
    // Cut short: the original has moved, the row still says it hasn't.
    const [row] = await filesOf(s.messageId);
    const key = row!.originalPath.replace("https://media.test/", "");
    const old = `https://media.test/${projectId}/images/${fileId}/original.webp`;
    await getDb().update(files).set({ relocatedAt: null, relocationMissingAt: new Date(), originalPath: old, relocation: { [old.replace("https://media.test/", "")]: key } }).where(eq(files.id, fileId));
    await readable();
  });

  it("answer 404 when storage has lost them and 503 when it fails, and no log names an address", async () => {
    const store = fakeStore();
    const s = await scene([page()]);
    const fileId = (await filesOf(s.messageId))[0]!.id;
    await api("DELETE", `${B}/chat/conversations/${s.convo}/messages/${s.messageId}`, { token: s.author.token });
    await moved(s.messageId);
    const lines: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => { lines.push(a.map((x) => (x instanceof Error ? String(x) : x))); }) as never);
    await opens(s.mod, s.reportId, fileId);
    store.onGet = async (key) => { throw new Error(`denied: https://media.test/${key}`); };
    const failed = await open(s.mod, s.reportId, fileId);
    expect([failed.status, await failed.text()]).toEqual([503, expect.not.stringMatching(/media\.test|withheld/)]);
    store.onGet = async () => {};
    store.objects.clear();
    await refused(s.mod, s.reportId, fileId);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toMatch(/media\.test|withheld/);
  });
});
