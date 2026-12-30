// Integration: when a chat message is deleted, removed or goes with its chat or space, its stored files move to an address
// nobody is told. Real HTTP + socket.io server for the events; the object store is a map in memory.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { serve } from "@hono/node-server";
import sharp from "sharp";
import { io as connectClient, type Socket } from "socket.io-client";
import { fakeSupabaseStorage } from "../../src/lib/storage/supabase-fake.js";
import { SupabaseStorageProvider } from "../../src/lib/storage/supabase.js";
import { createApp } from "../../src/app.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { getDb } from "../../src/db/index.js";
import { chatMessages, conversations, files } from "../../src/db/schema/index.js";
import { hiddenFilesLeft, relocateHiddenFiles } from "../../src/lib/chat-files.js";
import { env } from "../../src/lib/env.js";
import { logger } from "../../src/lib/logger.js";
import { setStorageForTest } from "../../src/lib/storage/index.js";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";

// Only the provider of the odd-names test uses it; the others inject a store of their own.
let supabase: ReturnType<typeof fakeSupabaseStorage>;
vi.mock("../../src/lib/supabase.js", () => ({ getSupabase: () => supabase.client, getSupabaseAnon: () => supabase.client }));

type TestUser = { id: string; token: string };
const app = createApp();
let projectId: string;
let B: string;
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
let admin: string;
const open: Socket[] = [];

/** `failing` decides, per old key, whether a move is refused; `moves` counts the attempts per old key. */
function fakeStore() {
  const store = {
    objects: new Map<string, string>(), moves: new Map<string, number>(), peak: 0, failing: (_from: string): boolean => false,
    onPut: async () => {},
  };
  let running = 0;
  setStorageForTest({
    put: async (key, _bytes, type) => { await store.onPut(); store.objects.set(key, type); return `https://media.test/${key}`; },
    publicUrl: (key) => `https://media.test/${key}`,
    move: async (from, to) => {
      store.moves.set(from, (store.moves.get(from) ?? 0) + 1);
      store.peak = Math.max(store.peak, ++running);
      await new Promise((r) => setTimeout(r, 2));
      running -= 1;
      if (store.failing(from)) throw new Error(`refused ${from} ${to}`);
      const type = store.objects.get(from);
      if (type === undefined) return store.objects.has(to);
      store.objects.set(to, type);
      store.objects.delete(from);
      return true;
    },
    get: async () => null, remove: async (keys) => { for (const k of keys) store.objects.delete(k); },
  });
  return store;
}

beforeAll(async () => {
  projectId = await createProject();
  B = base(projectId);
  admin = await signToken((await createUser(projectId)).id, "visitor", true, false, false, false, projectId);
  await new Promise<void>((ok) => { server = serve({ fetch: app.fetch, port: 0 }, (i) => { port = i.port; ok(); }); });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
});
afterEach(() => { setStorageForTest(null); vi.restoreAllMocks(); while (open.length) open.pop()!.close(); });
afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

const settle = () => new Promise((r) => setTimeout(r, 300));
const C = (convo: string) => `${B}/chat/conversations/${convo}`;
const filesOf = (messageId: string) => getDb().select().from(files).where(eq(files.chatMessageId, messageId));
const allMoved = (messageId: string, n: number) => vi.waitFor(async () => {
  const rows = await filesOf(messageId);
  expect(rows.map((r) => !!r.relocatedAt)).toEqual(Array(n).fill(true));
  return rows;
}, 5000);

async function scene() {
  const [owner, author, member] = await Promise.all([1, 2, 3].map(() => createUser(projectId))) as [TestUser, TestUser, TestUser];
  const spaceId = (await api("POST", `${B}/spaces`, { token: owner.token, body: { name: "S" } })).body.id as string;
  let convo = "";
  for (const u of [owner, author, member]) {
    await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
    convo = (await api("GET", `${B}/spaces/${spaceId}/conversation`, { token: u.token })).body.id;
  }
  return { owner, author, member, spaceId, convo };
}

async function sendFiles(u: TestUser, convo: string, attached: File[]) {
  const form = new FormData();
  form.append("content", "look");
  for (const f of attached) form.append("files", f);
  const res = await app.request(`${C(convo)}/messages`, { method: "POST", headers: { authorization: `Bearer ${u.token}` }, body: form });
  return { status: res.status, body: await res.json() as any };
}
const text = (name = "f.txt") => new File(["x"], name, { type: "text/plain" });
const picture = async () => new File([new Uint8Array(await sharp({ create: { width: 400, height: 300, channels: 3, background: "red" } }).png().toBuffer())], "p.png", { type: "image/png" });

/** Every key and address in a files row. */
const addresses = (rows: (typeof files.$inferSelect)[]) => rows.flatMap((r) => [
  r.originalPath, ...Object.values(((r.image as any)?.variants ?? {}) as Record<string, any>).flatMap((v) => [v.path, v.publicPath]),
]) as string[];

type Scene = Awaited<ReturnType<typeof scene>>;
const report = (u: TestUser, id: string) => api("POST", `${B}/reports`, { token: u.token, body: { targetType: "message", targetId: id, reason: "spam" } });
const ways: [string, (s: Scene, id: string) => Promise<{ status: number }>][] = [
  ["deleted by its author", (s, id) => api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token })],
  ["removed by a space moderator", async (s, id) => {
    const reportId = (await report(s.member, id)).body.id;
    return api("PATCH", `${B}/spaces/${s.spaceId}/chat/reports/${reportId}`, { token: s.owner.token, body: { actions: ["remove-message"] } });
  }],
  ["removed by a project admin", async (s, id) => {
    const reportId = (await report(s.member, id)).body.id;
    return api("PATCH", `${B}/reports/${reportId}/resolve`, { token: admin, body: { action: "removed" } });
  }],
  ["removed by a steward", async (_s, id) => {
    const steward = await signToken((await createUser(projectId)).id, "visitor", false, true, false, false, projectId);
    const opened = await api("POST", `${B}/steward/cases`, { token: steward, body: { subjectType: "message", subjectId: id, summary: "s" } });
    return api("POST", `${B}/steward/cases/${opened.body.id}/escalate`, { token: steward, body: {} });
  }],
  ["in a deleted chat", (s) => api("DELETE", C(s.convo), { token: s.owner.token })],
  ["in the chat of a deleted space", (s) => api("DELETE", `${B}/spaces/${s.spaceId}`, { token: s.owner.token })],
];

describe.each(ways)("a message %s", (how, hide) => {
  it("has its files moved, original and variants, and neither address is served", async () => {
    const store = fakeStore();
    const s = await scene();
    const sent = await sendFiles(s.author, s.convo, [text("f.odd ext"), await picture()]);
    expect([sent.status, sent.body.files.length]).toEqual([201, 2]);
    const id = sent.body.id as string;
    const quoted = await api("POST", `${C(s.convo)}/messages`, { token: s.member.token, body: { content: "re", quotedMessageId: id } });
    expect(quoted.body.quotedMessage.files).toHaveLength(2);
    const reported = await report(s.member, id);
    expect(reported.status).toBe(201);
    const before = await filesOf(id);
    const oldKeys = [...store.objects.keys()];
    const types = [...store.objects.values()].sort();
    expect(oldKeys.length).toBeGreaterThan(2);

    const sock = connectClient(`http://localhost:${port}`, { auth: { token: s.member.token }, query: { projectId }, transports: ["websocket"], reconnection: false });
    open.push(sock);
    await new Promise<void>((ok, no) => { sock.on("connect", ok); sock.on("connect_error", no); });
    const seen: unknown[] = [];
    sock.onAny((...event) => seen.push(event));
    sock.emit("join:conversation", { conversationId: s.convo });
    await settle();

    expect((await hide(s, id)).status).toBe(200);
    const after = await allMoved(id, 2);
    await settle();
    expect(seen.length).toBeGreaterThan(0);

    // The store: everything is at a new key, with its content type, and nothing at an old one.
    const newKeys = [...store.objects.keys()];
    expect(newKeys).toHaveLength(oldKeys.length);
    for (const k of newKeys) expect(k).toMatch(/^withheld\/[0-9a-f]{64}$/);
    expect([...store.objects.values()].sort()).toEqual(types);
    // The rows: they name exactly those keys, and nothing of the old ones.
    const now = addresses(after);
    expect(new Set(now.map((a) => a.replace("https://media.test/", "")))).toEqual(new Set(newKeys));
    expect(after.map((r) => r.relocation)).toEqual([null, null]);
    for (const secret of [projectId, ...before.map((r) => r.id)]) expect(now.join()).not.toContain(secret);

    for (const token of [s.author.token, s.member.token, s.owner.token, admin]) {
      for (const path of [
        `/chat/conversations`, `/chat/conversations/${s.convo}/messages`, `/chat/conversations/${s.convo}/preview`,
        `/reports/moderated`, `/reports/moderated?spaceId=${s.spaceId}`, `/reports/pending`, `/reports/resolved`,
      ]) seen.push((await api("GET", `${B}${path}`, { token })).body);
    }
    // Still reviewable, without its files; a deleted space has no moderators to ask it.
    if (how !== "in the chat of a deleted space") {
      const list = (await api("GET", `${B}/reports/moderated?spaceId=${s.spaceId}`, { token: s.owner.token })).body.data;
      expect(list[0].target).toMatchObject({ id, content: "look" });
    }
    const all = JSON.stringify(seen);
    for (const a of [...addresses(before), ...oldKeys, ...now, ...newKeys]) expect(all).not.toContain(a);
  });
});

describe("moving the files of a hidden message", () => {
  it("is tried again after a failure, by a run without a request, and happens once", async () => {
    const store = fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, [await picture(), text()])).body.id as string;
    const before = await filesOf(id);
    const keys = [...store.objects.keys()];
    const stuck = keys.find((k) => k.endsWith("/v2.webp") || k.endsWith("/v2.png"))!;
    store.failing = (from) => from === stuck;
    const lines: unknown[][] = [];
    for (const level of ["debug", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => { lines.push([level, ...a]); }) as never);

    expect((await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token })).status).toBe(200);
    await vi.waitFor(() => expect(lines.map((l) => l[0])).toContain("error"));
    // The picture is unfinished: its row still names the old address, and what was refused is still there.
    const half = await filesOf(id);
    expect(half.find((r) => r.type === "image")).toMatchObject({ relocatedAt: null, originalPath: before.find((r) => r.type === "image")!.originalPath });
    expect(half.find((r) => r.type === "document")!.relocatedAt).toBeInstanceOf(Date);
    expect(store.objects.has(stuck)).toBe(true);
    const list = await api("GET", `${C(s.convo)}/messages`, { token: admin });
    expect(JSON.stringify(list.body)).not.toContain("media.test");

    store.failing = () => false;
    const cron = env as { CRON_SECRET?: string };
    const secret = cron.CRON_SECRET;
    const sweep = (header?: string) => app.request("/internal/cron/relocate-chat-files", { method: "POST", headers: header ? { "x-cron-secret": header } : {} });
    try {
      cron.CRON_SECRET = undefined;
      expect((await sweep("s")).status).toBe(503);
      cron.CRON_SECRET = "s";
      for (const wrong of [undefined, "x"]) expect((await sweep(wrong)).status).toBe(401);
      expect((await filesOf(id)).some((r) => !r.relocatedAt)).toBe(true);
      expect(await (await sweep("s")).json()).toMatchObject({ failed: 0 });
    } finally { cron.CRON_SECRET = secret; }
    const after = await allMoved(id, 2);
    expect([...store.objects.keys()].sort()).toEqual([...new Set(addresses(after).map((a) => a.replace("https://media.test/", "")))].sort());
    expect(store.objects.size).toBe(keys.length); // no second copy of what the first run had moved
    expect(store.objects.has(stuck)).toBe(false);

    const attempts = new Map(store.moves);
    expect(await relocateHiddenFiles({ projectId, messageId: id })).toEqual({ moved: 0, failed: 0, missing: 0 });
    expect(await filesOf(id)).toEqual(after);
    expect(store.moves).toEqual(attempts);
    expect(JSON.stringify(lines)).not.toMatch(new RegExp(`media\\.test|withheld/|${projectId}/(files|images)|${before.map((r) => r.id).join("|")}`));
    expect(JSON.stringify(lines)).not.toContain("not in storage"); // what the first run moved is no surprise
  });

  it("keeps the old address, says so once and does not try for ever, when the store has the file at neither key", async () => {
    const store = fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, [await picture()])).body.id as string;
    const [before] = await filesOf(id);
    const kept = new Map(store.objects);
    const lost = [...store.objects.keys()].find((k) => k.includes("/v1."))!;
    store.objects.delete(lost); // one variant is not there; the rest is
    const lines: unknown[][] = [];
    for (const level of ["debug", "warn", "error"] as const) vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => { lines.push([level, ...a]); }) as never);
    await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token });
    await vi.waitFor(async () => expect((await filesOf(id))[0]!.relocationMissingAt).toBeInstanceOf(Date));
    const [row] = await filesOf(id);
    expect(row).toMatchObject({ relocatedAt: null, originalPath: before!.originalPath, image: before!.image });
    expect(Object.keys(row!.relocation as object).sort()).toEqual([...kept.keys()].sort()); // where to look, by old key
    for (const k of store.objects.keys()) expect(k).toMatch(/^withheld\//); // what was there moved all the same
    await vi.waitFor(() => expect(lines.filter((l) => l[0] === "error").map((l) => l[1])).toEqual([expect.stringContaining("not in storage")]));
    expect(JSON.stringify(lines)).not.toMatch(/media\.test|withheld\//);

    const attempts = new Map(store.moves);
    expect(await relocateHiddenFiles({ projectId, messageId: id })).toEqual({ moved: 0, failed: 0, missing: 0 });
    expect(store.moves).toEqual(attempts);
    expect(JSON.stringify((await api("GET", `${C(s.convo)}/messages`, { token: admin })).body)).not.toContain("media.test");

    // Found again (the right store configured, say): clearing the mark finishes the same move.
    store.objects.set(lost, "image/webp");
    await getDb().update(files).set({ relocationMissingAt: null }).where(eq(files.id, row!.id));
    expect(await relocateHiddenFiles({ projectId, messageId: id })).toEqual({ moved: 1, failed: 0, missing: 0 });
    expect((await filesOf(id))[0]).toMatchObject({ relocation: null, relocationMissingAt: null, relocatedAt: expect.any(Date) });
    expect(store.objects.size).toBe(kept.size);
  });

  it("marks a file whose address names no key of the project", async () => {
    fakeStore();
    const s = await scene();
    const id = (await api("POST", `${C(s.convo)}/messages`, { token: s.author.token, body: { content: "x" } })).body.id as string;
    await getDb().insert(files).values({ projectId, userId: s.author.id, chatMessageId: id, type: "document", originalPath: "https://elsewhere.test/f.txt" });
    await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token });
    await vi.waitFor(async () => expect((await filesOf(id))[0]).toMatchObject({ relocationMissingAt: expect.any(Date), relocation: null, relocatedAt: null }));
  });

  it("on Supabase, reaches files whose names meant something in a URL: new ones have none, old ones are found", async () => {
    supabase = fakeSupabaseStorage();
    const provider = new SupabaseStorageProvider();
    setStorageForTest(provider);
    const s = await scene();
    const names = ["notes v1.2 #3", "x.txt?y", "a.b/../../c", "plain.TXT"];
    const id = (await sendFiles(s.author, s.convo, names.map((n) => text(n)))).body.id as string;
    expect([...supabase.objects.keys()].map((k) => k.replace(/^.*\/files\/[0-9a-f-]{36}/, "")).sort()).toEqual(["", "", "", ".txt"]);

    // As they were stored before: the client's own text in the key and the address.
    const old = async (rest: string, variants: string[] = []) => {
      const fileId = crypto.randomUUID();
      const put = async (key: string) => ({ path: key, publicPath: await provider.put(key, new Uint8Array([1]), "text/plain") });
      const folder = variants.length ? "images" : "files";
      const { publicPath } = await put(`${projectId}/${folder}/${fileId}${rest}`);
      const made: Record<string, object> = {};
      for (const v of variants) made[v] = await put(`${projectId}/${folder}/${fileId}/${v}.webp`);
      await getDb().insert(files).values({ id: fileId, projectId, userId: s.author.id, chatMessageId: id, type: "document", originalPath: publicPath, image: variants.length ? { variants: made } : null });
      return [publicPath, ...Object.values(made).map((m: any) => m.publicPath)] as string[];
    };
    await old(".a%20b"); // stored as "a b", so its own address never opened it
    const open = [...await old(".2 #3"), ...await old(".txt?y"), ...await old("/original.webp", ["s?1", "s?2", "m#", "up/../side"])];
    for (const address of open) expect(supabase.opens(address)).toBe(true);
    const n = supabase.objects.size;

    expect((await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token })).status).toBe(200);
    const rows = await allMoved(id, 8);
    for (const address of open) expect(supabase.opens(address)).toBe(false);
    expect(supabase.objects.size).toBe(n);
    for (const k of supabase.objects.keys()) expect(k).toMatch(/^withheld\/[0-9a-f]{64}$/);
    for (const r of rows) expect(supabase.opens(r.originalPath)).toBe(true); // the row knows where it is
  });

  it("never moves another file's object, which an old variant name could lead to", async () => {
    supabase = fakeSupabaseStorage();
    const provider = new SupabaseStorageProvider();
    setStorageForTest(provider);
    const s = await scene();
    const id = (await api("POST", `${C(s.convo)}/messages`, { token: s.author.token, body: { content: "x" } })).body.id as string;
    const [victim, fileId] = [`${projectId}/images/${crypto.randomUUID()}/original.webp`, crypto.randomUUID()];
    await provider.put(victim, new Uint8Array([1]), "image/webp");
    const own = `${projectId}/images/${fileId}/original.webp`;
    const originalPath = await provider.put(own, new Uint8Array([1]), "image/webp");
    await getDb().insert(files).values({ id: fileId, projectId, userId: s.author.id, chatMessageId: id, type: "image", originalPath,
      image: { variants: { v: { path: `${projectId}/images/${fileId}/../${victim.split("/images/")[1]}` } } } });
    await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token });
    await vi.waitFor(async () => expect((await filesOf(id))[0]!.relocationMissingAt).toBeInstanceOf(Date));
    expect(supabase.objects.has(victim)).toBe(true);
    expect(supabase.objects.has(own)).toBe(false);
  });

  it("gives up on a store that never answers, and starts nothing more once a run is over its time", async () => {
    fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, Array.from({ length: 6 }, () => text()))).body.id as string;
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.id, id));
    const signals: (AbortSignal | undefined)[] = [];
    setStorageForTest({ put: async () => "", publicUrl: (k) => `https://media.test/${k}`, get: async () => null, remove: async () => {}, move: (_f, _t, signal) => { signals.push(signal); return new Promise(() => {}); } });
    const scope = { projectId, messageId: id };
    expect(await relocateHiddenFiles(scope, 100, { fileMs: 50 })).toEqual({ moved: 0, failed: 6, missing: 0 });
    expect(signals.map((x) => x?.aborted)).toEqual(Array(6).fill(true));
    expect(await relocateHiddenFiles(scope, 100, { fileMs: 50, runMs: 20 })).toEqual({ moved: 0, failed: 4, missing: 0 });
    expect((await filesOf(id)).every((r) => !r.relocatedAt && !r.relocationMissingAt)).toBe(true); // all still to do
    // What scripts/relocate-chat-files.mjs says at its end. A run without a scope takes every project's.
    expect(await hiddenFilesLeft()).toBe(true);
    setStorageForTest({ put: async () => "", publicUrl: (k) => `https://media.test/${k}`, get: async () => null, remove: async () => {}, move: async () => true });
    while ((await relocateHiddenFiles(null, 500)).moved > 0);
    expect(await hiddenFilesLeft()).toBe(false);
  });

  it("looks from what is hidden, not through every file in a chat", async () => {
    fakeStore();
    const s = await scene();
    await sendFiles(s.author, s.convo, [text()]);
    const seen: { sql: string; params: unknown[] }[] = [];
    const client = (getDb() as any).session.client;
    const unsafe = client.unsafe.bind(client);
    vi.spyOn(client, "unsafe").mockImplementation(((q: string, params: unknown[], ...rest: unknown[]) => { seen.push({ sql: q, params }); return unsafe(q, params, ...rest); }) as never);
    await relocateHiddenFiles();
    vi.restoreAllMocks();
    const query = seen.find((q) => q.sql.includes("union"))!;
    const plan = await getDb().transaction(async (tx) => {
      await tx.execute("set local enable_seqscan = off");
      return JSON.stringify(await (tx as any).session.client.unsafe(`explain ${query.sql}`, query.params));
    });
    for (const index of ["chat_messages_hidden_idx", "conversations_deleted_idx", "spaces_deleted_idx", "files_chat_unmoved_idx"]) expect(plan).toContain(index);
  });

  it("twice at once, ends with one address", async () => {
    const store = fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, [await picture()])).body.id as string;
    const n = store.objects.size;
    await getDb().update(chatMessages).set({ userDeletedAt: new Date() }).where(eq(chatMessages.id, id));
    const runs = await Promise.all([1, 2, 3].map(() => relocateHiddenFiles({ projectId, messageId: id })));
    expect(runs.map((r) => r.failed)).toEqual([0, 0, 0]);
    const [row] = await allMoved(id, 1);
    expect(store.objects.size).toBe(n);
    for (const a of addresses([row!])) expect(store.objects.has(a.replace("https://media.test/", ""))).toBe(true);
  });

  it("a whole chat's go a few at a time, more than one batch of them, and one that fails holds up none", async () => {
    const store = fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, [text()])).body.id as string;
    const bad = `${projectId}/files/bad.txt`;
    const keys = [bad, ...Array.from({ length: 119 }, (_, i) => `${projectId}/files/many-${i}.txt`)];
    for (const k of keys) store.objects.set(k, "text/plain");
    await getDb().insert(files).values(keys.map((k) => ({ projectId, userId: s.author.id, chatMessageId: id, type: "document", originalPath: `https://media.test/${k}` })));
    store.failing = (from) => from === bad;
    expect((await api("DELETE", C(s.convo), { token: s.owner.token })).status).toBe(200);
    await vi.waitFor(async () => expect((await filesOf(id)).filter((r) => !r.relocatedAt)).toHaveLength(1), 10_000);
    expect(store.objects.has(bad)).toBe(true);
    expect(store.peak).toBeLessThanOrEqual(4);
  });

  it("the delete answers while storage hangs", async () => {
    const store = fakeStore();
    const s = await scene();
    const id = (await sendFiles(s.author, s.convo, [text()])).body.id as string;
    let release = () => {};
    const hang = new Promise<void>((r) => { release = r; });
    setStorageForTest({ put: async () => "", publicUrl: (k) => `https://media.test/${k}`, get: async () => null, remove: async () => {}, move: async () => { await hang; return true; } });
    expect((await api("DELETE", `${C(s.convo)}/messages/${id}`, { token: s.author.token })).status).toBe(200);
    await settle();
    expect((await filesOf(id))[0]!.relocatedAt).toBeNull();
    release();
    await allMoved(id, 1);
    expect(store.objects.size).toBe(1);
  });

  it("covers a file that was still uploading when the message was deleted", async () => {
    const store = fakeStore();
    const s = await scene();
    store.onPut = async () => {
      store.onPut = async () => {};
      const [m] = await getDb().select().from(chatMessages).where(eq(chatMessages.conversationId, s.convo));
      expect((await api("DELETE", `${C(s.convo)}/messages/${m!.id}`, { token: s.author.token })).status).toBe(200);
    };
    const sent = await sendFiles(s.author, s.convo, [text()]);
    expect(sent.status).toBe(201);
    expect(sent.body).not.toHaveProperty("files");
    await allMoved(sent.body.id, 1);
    expect([...store.objects.keys()]).toEqual([expect.stringMatching(/^withheld\//)]);
  });

  it("leaves a live message's file and a post's where they are, and takes one that was attached to both", async () => {
    const store = fakeStore();
    const s = await scene();
    const [kept, deleted] = [(await sendFiles(s.author, s.convo, [text()])).body.id, (await sendFiles(s.author, s.convo, [text()])).body.id] as [string, string];
    const post = (await api("POST", `${B}/entities`, { token: s.author.token, body: { title: "t" } })).body.id as string;
    const add = async (name: string, assoc: object) => {
      store.objects.set(`${projectId}/files/${name}`, "text/plain");
      await getDb().insert(files).values({ projectId, userId: s.author.id, type: "document", originalPath: `https://media.test/${projectId}/files/${name}`, ...assoc });
    };
    await add("post.txt", { entityId: post });
    await add("both.txt", { entityId: post, chatMessageId: deleted });
    await add("space.txt", { spaceId: s.spaceId, chatMessageId: deleted });
    const shown = async () => [
      ...(await api("GET", `${B}/entities/${post}?include=files`, { token: s.member.token })).body.files,
      ...(await api("GET", `${B}/spaces?include=files&limit=100`, { token: s.member.token })).body.data.find((x: any) => x.id === s.spaceId).files ?? [],
    ].map((f: any) => f.originalPath.replace(`https://media.test/${projectId}/files/`, "")).sort();
    expect(await shown()).toEqual(["both.txt", "post.txt", "space.txt"]);
    await api("DELETE", `${C(s.convo)}/messages/${deleted}`, { token: s.author.token });
    await allMoved(deleted, 3);
    await relocateHiddenFiles();
    expect((await filesOf(kept))[0]!.relocatedAt).toBeNull();
    expect((await api("GET", `${C(s.convo)}/messages`, { token: s.member.token })).body.messages.find((m: any) => m.id === kept).files).toHaveLength(1);
    expect(await shown()).toEqual(["post.txt"]); // one object: it is gone there too, and its new address is not told
  });

  it("a deleted space takes its own chat's files, not those of a group that carries its id", async () => {
    const store = fakeStore();
    const s = await scene();
    const own = (await sendFiles(s.author, s.convo, [text()])).body.id as string;
    const group = (await api("POST", `${B}/chat/conversations`, { token: s.author.token, body: { type: "group", name: "G" } })).body.id as string;
    await getDb().update(conversations).set({ spaceId: s.spaceId }).where(eq(conversations.id, group));
    const other = (await sendFiles(s.author, group, [text()])).body.id as string;
    expect((await api("DELETE", `${B}/spaces/${s.spaceId}`, { token: s.owner.token })).status).toBe(200);
    await allMoved(own, 1);
    await relocateHiddenFiles();
    expect((await filesOf(other))[0]!.relocatedAt).toBeNull();
    expect([...store.objects.keys()].filter((k) => k.startsWith("withheld/"))).toHaveLength(1);
    // Its uploader can't read the new address from the row either (the RLS policy asks this function).
    const [rls] = await getDb().execute<{ own: boolean; other: boolean }>(sql`select private.is_hidden_chat_message(${own}::uuid) as own, private.is_hidden_chat_message(${other}::uuid) as other`);
    expect(rls).toEqual({ own: true, other: false });
  });
});
