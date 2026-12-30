// A token works only on the project it was minted for, over REST and at the /secure handshake, and typing is
// relayed only from a member who is in the conversation's room. Two projects on one deployment: `mallory` is
// signed in to project A and knows the ids of people, devices and conversations of project B.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { and, count, eq, isNull } from "drizzle-orm";
import { io as connectClient, type Socket } from "socket.io-client";
import { getDb } from "@agora/core/db";
import { secureConversationMembers, secureConversations, secureKeyPackages } from "@agora/core/db/schema";
import { createSecureApp } from "../../src/app.js";
import { attachSecureRealtime } from "../../src/realtime/secure-socket.js";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { b64d, b64e, claimKeyPackage, provisionDevice } from "./secure-helpers.js";

type User = Awaited<ReturnType<typeof createUser>>;
let projectA: string;
let projectB: string;
let mallory: User; // project A
let alice: User;   // project B, in the conversation
let bob: User;     // project B, in the conversation
let carol: User;   // project B, not in it
let bobDev: Awaited<ReturnType<typeof provisionDevice>>;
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
    expect(got).toHaveLength(2);
    expect(got).toEqual(expect.arrayContaining([
      { event: "secure:typing:start", userId: alice.id }, { event: "secure:typing:stop", userId: alice.id },
    ]));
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
