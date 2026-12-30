// A token works only on the project it was minted for, over REST and at the /secure handshake, and typing is
// relayed only from a member who is in the conversation's room. Two projects on one deployment: `mallory` is
// signed in to project A and knows the ids of people, devices and conversations of project B.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { and, count, eq, isNull } from "drizzle-orm";
import { io as connectClient, type Socket } from "socket.io-client";
import { getDb } from "@agora/core/db";
import { secureConversationMembers, secureConversations, secureDevices, secureHandshakeMessages, secureKeyPackages } from "@agora/core/db/schema";
import { createSecureApp } from "../../src/app.js";
import { attachSecureRealtime } from "../../src/realtime/secure-socket.js";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { b64d, b64e, claimKeyPackage, provisionDevice } from "./secure-helpers.js";

// Lets a test hold back the next membership lookup, so that a later one would finish before it.
const slow = vi.hoisted(() => ({ next: false }));
vi.mock("@agora/core/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agora/core/db")>();
  return {
    ...actual,
    getDb: () => {
      const db = actual.getDb();
      if (!slow.next) return db;
      slow.next = false;
      const select = (cols: any) => ({ from: (t: any) => ({ where: (w: any) => ({ limit: async (n: number) => {
        await new Promise((r) => setTimeout(r, 200));
        return db.select(cols).from(t).where(w).limit(n);
      } }) }) });
      return { select } as unknown as typeof db;
    },
  };
});

type User = Awaited<ReturnType<typeof createUser>>;
let projectA: string;
let projectB: string;
let mallory: User; // project A
let alice: User;   // project B, in the conversation
let bob: User;     // project B, in the conversation
let carol: User;   // project B, not in it
let bobDev: Awaited<ReturnType<typeof provisionDevice>>;
let malloryDev: Awaited<ReturnType<typeof provisionDevice>>;
let carolDev: Awaited<ReturnType<typeof provisionDevice>>;
let conversationId: string;
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachSecureRealtime>;
let port: number;
const open: Socket[] = [];

function connect(token: string, projectId: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connectClient(`http://localhost:${port}/secure`, {
      path: "/secure-socket/", auth: { token }, query: { projectId }, transports: ["websocket"], reconnection: false, forceNew: true,
    });
    open.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => reject(e));
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}

/** Join the room and wait until the server has decided; answers whether it let the socket in. */
async function join(s: Socket): Promise<boolean> {
  s.emit("join:secure-conversation", { conversationId });
  await settle();
  return !!io.of("/secure").adapter.rooms.get(`secure:conv:${conversationId}`)?.has(s.id!);
}
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

function recordTyping(s: Socket) {
  const got: { event: string; userId: string }[] = [];
  for (const event of ["secure:typing:start", "secure:typing:stop"]) {
    s.on(event, (p: { userId: string }) => got.push({ event, userId: p.userId }));
  }
  return got;
}
function type(s: Socket) {
  s.emit("secure:typing:start", { conversationId });
  s.emit("secure:typing:stop", { conversationId });
}

const unclaimed = async () => {
  const [row] = await getDb().select({ n: count() }).from(secureKeyPackages)
    .where(and(eq(secureKeyPackages.deviceId, bobDev.rowId), isNull(secureKeyPackages.consumedAt)));
  return row!.n;
};
const conversationsInB = async () => {
  const [row] = await getDb().select({ n: count() }).from(secureConversations).where(eq(secureConversations.projectId, projectB));
  return row!.n;
};

beforeAll(async () => {
  projectA = await createProject();
  projectB = await createProject();
  mallory = await createUser(projectA);
  [alice, bob, carol] = [await createUser(projectB), await createUser(projectB), await createUser(projectB)];
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createSecureApp().fetch, port: 0 }, (info) => { port = info.port; resolve(); });
  });
  io = attachSecureRealtime(server as unknown as Parameters<typeof attachSecureRealtime>[0]);

  const aliceDev = await provisionDevice(projectB, alice, "alice-web");
  bobDev = await provisionDevice(projectB, bob, "bob-web");
  carolDev = await provisionDevice(projectB, carol, "carol-web");
  malloryDev = await provisionDevice(projectA, mallory, "mallory-web");
  const claim = await claimKeyPackage(projectB, alice, bobDev.rowId);
  const cg = await aliceDev.crypto.createGroup({ initialMembers: [{ deviceId: bobDev.deviceId, keyPackage: b64d(claim.keyPackage!) }] });
  const created = await api("POST", `${base(projectB)}/secure-chat/conversations`, {
    token: alice.token, body: { type: "dm", mlsGroupId: b64e(cg.group.mlsGroupId), memberUserIds: [bob.id] },
  });
  expect(created.status).toBe(201);
  conversationId = created.body.id;
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  for (const id of [projectA, projectB]) if (id) await deleteProject(id);
});

describe("REST: a valid token of another project", () => {
  const refused = { status: 401, body: { code: "auth/unauthorized" } };

  it("can't list a user's devices", async () => {
    const path = `${base(projectB)}/secure-chat/devices?userId=${bob.id}`;
    expect(await api("GET", path, { token: mallory.token })).toMatchObject(refused);
    const own = await api("GET", path, { token: carol.token });
    expect(own.status).toBe(200);
    expect(own.body.data).toHaveLength(1);
  });

  it("can't use up a device's one-time keys", async () => {
    const path = `${base(projectB)}/secure-chat/devices/${bobDev.rowId}/key-packages/claim`;
    const before = await unclaimed();
    expect(await api("POST", path, { token: mallory.token })).toMatchObject(refused);
    expect(await unclaimed()).toBe(before);
    expect((await api("POST", path, { token: carol.token })).status).toBe(200);
    expect(await unclaimed()).toBe(before - 1);
  });

  it("can't start a conversation", async () => {
    const before = await conversationsInB();
    const body = { type: "dm", mlsGroupId: b64e(new TextEncoder().encode("planted")), memberUserIds: [bob.id] };
    expect(await api("POST", `${base(projectB)}/secure-chat/conversations`, { token: mallory.token, body })).toMatchObject(refused);
    expect(await conversationsInB()).toBe(before);
  });

  it("is refused for an operator and a project admin of the other project too", async () => {
    for (const token of [await signToken(mallory.id, "visitor", true, projectA), await signToken(mallory.id, "admin", false, projectA)]) {
      expect(await api("GET", `${base(projectB)}/secure-chat/conversations`, { token })).toMatchObject(refused);
    }
  });

  it("still works on its own project", async () => {
    expect((await api("GET", `${base(projectA)}/secure-chat/conversations`, { token: mallory.token })).status).toBe(200);
  });

  it("(a token from before the pid claim passes, as it does on the API, until it expires)", async () => {
    const token = await signToken(alice.id);
    expect((await api("GET", `${base(projectB)}/secure-chat/conversations`, { token })).status).toBe(200);
  });
});

// The wall can't see this one: a token of project A, used on A, that names people and devices of B.
describe("who a conversation and its Welcomes may name", () => {
  const payload = b64e(new TextEncoder().encode("x"));
  const welcome = (targetDeviceId: string) => ({ targetDeviceId, payload, epoch: "1" });
  const create = (body: Record<string, unknown>) =>
    api("POST", `${base(projectA)}/secure-chat/conversations`, {
      token: mallory.token, body: { type: "group", mlsGroupId: b64e(new TextEncoder().encode(randomUUID())), ...body },
    });
  let peer: User; // project A
  let peerDev: Awaited<ReturnType<typeof provisionDevice>>;
  let other: User; // project A, never added
  let otherDev: Awaited<ReturnType<typeof provisionDevice>>;

  beforeAll(async () => {
    peer = await createUser(projectA);
    peerDev = await provisionDevice(projectA, peer, "peer-web");
    other = await createUser(projectA);
    otherDev = await provisionDevice(projectA, other, "other-web");
  });

  const cases: [string, () => { user: string; device: string }][] = [
    ["a user of another project", () => ({ user: bob.id, device: malloryDev.rowId })],
    ["a user of another project, with their device", () => ({ user: bob.id, device: bobDev.rowId })],
    ["a made-up user", () => ({ user: randomUUID(), device: malloryDev.rowId })],
    ["a device of another project", () => ({ user: peer.id, device: bobDev.rowId })],
    ["a made-up device", () => ({ user: peer.id, device: randomUUID() })],
    ["a device of someone not being added", () => ({ user: peer.id, device: otherDev.rowId })],
  ];

  /** Runs `send` with Bob (B) and `other` (A) connected; answers what their sockets were sent. */
  async function watched(send: () => Promise<{ status: number; body: any }>) {
    const got: string[] = [];
    for (const [token, project, device] of [[bob.token, projectB, bobDev.rowId], [other.token, projectA, otherDev.rowId]] as const) {
      const s = await connect(token, project);
      s.onAny((event) => got.push(event));
      await vi.waitFor(() => expect(io.of("/secure").adapter.rooms.has(`secure:device:${device}`)).toBe(true), 5000);
    }
    const res = await send();
    await settle(200);
    return { res, got };
  }
  const rowsInA = async () => Promise.all([secureConversations, secureConversationMembers, secureHandshakeMessages].map(async (t) => {
    const [row] = await getDb().select({ n: count() }).from(t).where(eq(t.projectId, projectA));
    return row!.n;
  }));
  const refused = { status: 404, body: { error: "User or device not found", code: "secure-chat/recipient-not-found" } };

  it.each(cases)("POST /conversations refuses %s", async (_name, pick) => {
    const { user, device } = pick();
    const before = await rowsInA();
    const { res, got } = await watched(() => create({ memberUserIds: [user], welcomes: [welcome(device)] }));
    expect(res).toMatchObject(refused);
    expect(got).toEqual([]);
    expect(await rowsInA()).toEqual(before);
  });

  it.each(cases)("POST /conversations/:id/members refuses %s", async (_name, pick) => {
    const { user, device } = pick();
    const convo = await create({});
    expect(convo.status).toBe(201);
    const before = await rowsInA();
    const path = `${base(projectA)}/secure-chat/conversations/${convo.body.id}`;
    const { res, got } = await watched(() => api("POST", `${path}/members`, {
      token: mallory.token, body: { userId: user, commit: { payload, epoch: "1" }, welcomes: [welcome(device)] },
    }));
    expect(res).toMatchObject(refused);
    expect(got).toEqual([]);
    expect(await rowsInA()).toEqual(before);
    expect((await api("GET", path, { token: mallory.token })).body.currentEpoch).toBe("0");
  });

  it("one bad id among good ones refuses the whole request", async () => {
    const before = await rowsInA();
    expect(await create({ memberUserIds: [peer.id, bob.id] })).toMatchObject(refused);
    expect(await create({ memberUserIds: [peer.id], welcomes: [welcome(peerDev.rowId), welcome(bobDev.rowId)] })).toMatchObject(refused);
    expect(await rowsInA()).toEqual(before);
  });

  it("accepts the added people's devices, the creator's own, repeated and upper-case ids, and a device revoked meanwhile", async () => {
    const ids = [peer.id, peer.id.toUpperCase()];
    const ok = await create({ memberUserIds: ids, welcomes: [welcome(peerDev.rowId), welcome(peerDev.rowId.toUpperCase()), welcome(malloryDev.rowId)] });
    expect(ok.status).toBe(201);
    await getDb().update(secureDevices).set({ revokedAt: new Date() }).where(eq(secureDevices.id, peerDev.rowId));
    try {
      expect((await create({ memberUserIds: [peer.id], welcomes: [welcome(peerDev.rowId)] })).status).toBe(201);
    } finally {
      await getDb().update(secureDevices).set({ revokedAt: null }).where(eq(secureDevices.id, peerDev.rowId));
    }
  });
});

describe("/secure handshake", () => {
  it("refuses a valid token of another project", async () => {
    await expect(connect(mallory.token, projectB)).rejects.toMatchObject({ message: "unauthorized" });
    await expect(connect(await signToken(mallory.id, "visitor", true, projectA), projectB)).rejects.toMatchObject({ message: "unauthorized" });
  });

  it("accepts the token on its own project, and one from before the pid claim", async () => {
    expect((await connect(mallory.token, projectA)).connected).toBe(true);
    expect((await connect(await signToken(alice.id), projectB)).connected).toBe(true);
  });
});

describe("secure:typing", () => {
  it("reaches the others in the room, from a member who joined it", async () => {
    const [a, b] = [await connect(alice.token, projectB), await connect(bob.token, projectB)];
    expect([await join(a), await join(b)]).toEqual([true, true]);
    const got = recordTyping(b);
    type(a);
    await settle();
    expect(got).toEqual([
      { event: "secure:typing:start", userId: alice.id }, { event: "secure:typing:stop", userId: alice.id },
    ]);
  });

  it("keeps the order they were sent in, though the check for the first takes longer; leaving at once loses neither", async () => {
    const [a, b] = [await connect(alice.token, projectB), await connect(bob.token, projectB)];
    expect([await join(a), await join(b)]).toEqual([true, true]);
    const got = recordTyping(b);
    slow.next = true;
    type(a);
    a.emit("leave:secure-conversation", { conversationId });
    await settle(700);
    expect(slow.next).toBe(false);
    expect(got.map((g) => g.event)).toEqual(["secure:typing:start", "secure:typing:stop"]);
  });

  it("reaches nobody from someone who is not in the conversation, who tried to join or didn't", async () => {
    const [b, c] = [await connect(bob.token, projectB), await connect(carol.token, projectB)];
    expect(await join(b)).toBe(true);
    const got = recordTyping(b);
    type(c);
    expect(await join(c)).toBe(false);
    type(c);
    await settle();
    expect(got).toEqual([]);
  });

  it("reaches nobody from a member who has not joined the room", async () => {
    const [a, b] = [await connect(alice.token, projectB), await connect(bob.token, projectB)];
    expect(await join(b)).toBe(true);
    const got = recordTyping(b);
    type(a);
    await settle();
    expect(got).toEqual([]);
  });

  it("reaches nobody from someone removed while their socket is in the room", async () => {
    const [a, b] = [await connect(alice.token, projectB), await connect(bob.token, projectB)];
    expect([await join(a), await join(b)]).toEqual([true, true]);
    const got = recordTyping(b);
    const alicesRow = and(eq(secureConversationMembers.conversationId, conversationId), eq(secureConversationMembers.userId, alice.id));
    await getDb().update(secureConversationMembers).set({ isActive: false }).where(alicesRow);
    try {
      type(a);
      await settle();
      expect(got).toEqual([]);
    } finally {
      await getDb().update(secureConversationMembers).set({ isActive: true }).where(alicesRow);
    }
  });
});
