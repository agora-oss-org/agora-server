// Integration: membership state can't be laundered. A ban survives leave+rejoin, and approve /
// decline / unban act only on the status they are meant for (a stale Decline must never remove an
// active member). Security-negative-first. Isolated by project_id.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { api, createProject, createUser, deleteProject, base } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { spaceMembers } from "../../src/db/schema/index.js";

type U = { id: string; token: string };
type Status = "pending" | "active" | "banned" | "rejected";

describe("space membership transitions (integration)", () => {
  let projectId: string, B: string, spaceId: string, owner: U;

  const seed = async (status: Status): Promise<U> => {
    const u = await createUser(projectId);
    await getDb().insert(spaceMembers).values({ projectId, spaceId, userId: u.id, role: "member", status });
    return u;
  };
  const statusOf = async (u: U): Promise<Status | null> => {
    const [m] = await getDb().select().from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, u.id))).limit(1);
    return (m?.status as Status) ?? null;
  };
  const act = (u: U, action: string) =>
    api("PATCH", `${B}/spaces/${spaceId}/members/${u.id}/${action}`, { token: owner.token });

  beforeAll(async () => {
    projectId = await createProject();
    B = base(projectId);
    owner = await createUser(projectId);
    // No join approval: a rejoin with a clean row would land straight in `active`.
    spaceId = (await api("POST", `${B}/spaces`, {
      token: owner.token, body: { name: "S", slug: `mt-${projectId.slice(0, 8)}` },
    })).body.id;
  });
  afterAll(async () => { if (projectId) await deleteProject(projectId); });

  it("a banned person cannot leave and rejoin — the ban record survives", async () => {
    const u = await seed("banned");
    const leave = await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: u.token });
    expect(leave.status).toBe(200);
    expect(await statusOf(u)).toBe("banned");
    const join = await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
    expect(join.body.membership.status).toBe("banned");
    expect(await statusOf(u)).toBe("banned");
    const me = await api("GET", `${B}/spaces/${spaceId}/membership/me`, { token: u.token });
    expect(me.body.isMember).toBe(false);
  });

  it("an ordinary member can still leave", async () => {
    const u = await seed("active");
    await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: u.token });
    expect(await statusOf(u)).toBeNull();
  });

  it("a stale decline does NOT remove an active member → 409, row untouched", async () => {
    const u = await seed("active");
    const res = await act(u, "decline");
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("spaces/request-not-pending");
    expect(await statusOf(u)).toBe("active");
  });

  it("approve does not lift a ban or revive a rejection → 409", async () => {
    for (const s of ["banned", "rejected"] as const) {
      const u = await seed(s);
      const res = await act(u, "approve");
      expect(res.status).toBe(409);
      expect(await statusOf(u)).toBe(s);
    }
  });

  it("decline does not turn a ban into a rejection → 409", async () => {
    const u = await seed("banned");
    expect((await act(u, "decline")).status).toBe(409);
    expect(await statusOf(u)).toBe("banned");
  });

  it("unban acts only on a banned row", async () => {
    const pending = await seed("pending");
    const res = await act(pending, "unban"); // must not approve a join request by the back door
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("spaces/member-not-banned");
    expect(await statusOf(pending)).toBe("pending");
    const banned = await seed("banned");
    expect((await act(banned, "unban")).status).toBe(200);
    expect(await statusOf(banned)).toBe("active");
  });

  it("the happy paths still work, and a second answer to the same request is a 409", async () => {
    const a = await seed("pending");
    expect((await act(a, "approve")).status).toBe(200);
    expect(await statusOf(a)).toBe("active");
    expect((await act(a, "decline")).status).toBe(409);
    expect(await statusOf(a)).toBe("active");
    const d = await seed("pending");
    expect((await act(d, "decline")).status).toBe(200);
    expect(await statusOf(d)).toBe("rejected");
  });

  describe("ban", () => {
    const ban = (target: { id: string }, token: string) =>
      api("PATCH", `${B}/spaces/${spaceId}/members/${target.id}/ban`, { token });
    const seedRole = async (role: "admin" | "moderator"): Promise<U> => {
      const u = await createUser(projectId);
      await getDb().insert(spaceMembers).values({ projectId, spaceId, userId: u.id, role, status: "active" });
      return u;
    };
    const count = async () => (await api("GET", `${B}/spaces/${spaceId}`, { token: owner.token })).body.membersCount;

    it("a moderator bans a member: row becomes banned, they are out of the space and the count", async () => {
      const mod = await seedRole("moderator");
      const u = await seed("active");
      const before = await count();
      const res = await ban(u, mod.token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ message: "banned", membership: { status: "banned" } });
      expect(await statusOf(u)).toBe("banned");
      expect(await count()).toBe(before - 1);
      const me = await api("GET", `${B}/spaces/${spaceId}/membership/me`, { token: u.token });
      expect(me.body).toMatchObject({ isMember: false, status: "banned" });
      // …and they cannot get back in.
      await api("DELETE", `${B}/spaces/${spaceId}/leave`, { token: u.token });
      const join = await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
      expect(join.body.membership.status).toBe("banned");
      // banning again is idempotent
      expect((await ban(u, mod.token)).status).toBe(200);
      expect(await count()).toBe(before - 1);
    });

    it("banning someone with no row creates a banned row (they can't join)", async () => {
      const u = await createUser(projectId);
      expect((await ban(u, owner.token)).status).toBe(200);
      expect(await statusOf(u)).toBe("banned");
      const join = await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
      expect(join.body.membership.status).toBe("banned");
    });

    it("an ordinary member, a stranger and a pending applicant cannot ban → 403", async () => {
      const victim = await seed("active");
      for (const actor of [await seed("active"), await createUser(projectId), await seed("pending")]) {
        expect((await ban(victim, actor.token)).status).toBe(403);
      }
      expect(await statusOf(victim)).toBe("active");
    });

    it("a moderator cannot ban a moderator or an admin; an admin cannot ban an admin → 403", async () => {
      const [mod, mod2, admin, admin2] = [await seedRole("moderator"), await seedRole("moderator"), await seedRole("admin"), await seedRole("admin")];
      expect((await ban(mod2, mod.token)).status).toBe(403);
      expect((await ban(admin, mod.token)).status).toBe(403);
      expect((await ban(admin2, admin.token)).status).toBe(403);
      expect(await statusOf(mod2)).toBe("active");
      expect(await statusOf(admin2)).toBe("active");
      // an admin CAN ban a moderator, and the role is reset so unban doesn't restore powers
      expect((await ban(mod2, admin.token)).status).toBe(200);
      await act(mod2, "unban");
      const me = await api("GET", `${B}/spaces/${spaceId}/membership/me`, { token: mod2.token });
      expect(me.body).toMatchObject({ isMember: true, role: "member" });
      expect(me.body.permissions.canModerate).toBe(false);
    });

    it("the owner cannot be banned, and nobody bans themselves", async () => {
      const admin = await seedRole("admin");
      const o = await ban(owner, admin.token);
      expect([o.status, o.body.code]).toEqual([403, "spaces/cannot-ban-owner"]);
      const self = await ban(admin, admin.token);
      expect([self.status, self.body.code]).toEqual([400, "spaces/cannot-ban-self"]);
    });

    it("an account from another project, or a junk id, is a 404 and writes nothing", async () => {
      const otherProject = await createProject();
      try {
        const foreign = await createUser(otherProject);
        expect((await ban(foreign, owner.token)).status).toBe(404);
        expect(await statusOf(foreign)).toBeNull();
      } finally { await deleteProject(otherProject); }
      expect((await ban({ id: "not-a-uuid" }, owner.token)).status).toBe(404);
    });
  });

  it("a moderator removing a BANNED member does not delete the ban → 409, row kept", async () => {
    const u = await seed("banned");
    const res = await api("DELETE", `${B}/spaces/${spaceId}/members/${u.id}`, { token: owner.token });
    expect([res.status, res.body.code]).toEqual([409, "spaces/member-banned"]);
    expect(await statusOf(u)).toBe("banned");
    const join = await api("POST", `${B}/spaces/${spaceId}/join`, { token: u.token });
    expect(join.body.membership.status).toBe("banned");
  });

  it("removing an ordinary member still works, and removing a non-member stays a quiet success", async () => {
    const u = await seed("active");
    expect((await api("DELETE", `${B}/spaces/${spaceId}/members/${u.id}`, { token: owner.token })).status).toBe(200);
    expect(await statusOf(u)).toBeNull();
    const stranger = await createUser(projectId);
    expect((await api("DELETE", `${B}/spaces/${spaceId}/members/${stranger.id}`, { token: owner.token })).status).toBe(200);
  });

  describe(":memberId accepts the membership row id as well as the user id", () => {
    const rowId = async (u: U) => {
      const [m] = await getDb().select().from(spaceMembers)
        .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, u.id))).limit(1);
      return m!.id;
    };
    const byRow = async (u: U, suffix: string, method = "PATCH", body?: unknown) =>
      api(method, `${B}/spaces/${spaceId}/members/${await rowId(u)}${suffix}`, { token: owner.token, ...(body ? { body } : {}) });

    it("approve / decline / ban / unban / role / remove all work by membership id", async () => {
      const a = await seed("pending");
      expect((await byRow(a, "/approve")).status).toBe(200);
      expect(await statusOf(a)).toBe("active");
      const d = await seed("pending");
      expect((await byRow(d, "/decline")).status).toBe(200);
      expect(await statusOf(d)).toBe("rejected");
      const r = await seed("active");
      const role = await byRow(r, "/role", "PATCH", { role: "moderator" });
      expect(role.status).toBe(200);
      expect(role.body.membership.userId).toBe(r.id);
      const b = await seed("active");
      expect((await byRow(b, "/ban")).status).toBe(200);
      expect(await statusOf(b)).toBe("banned");
      expect((await byRow(b, "", "DELETE")).status).toBe(409); // ban still protected by row id
      expect((await byRow(b, "/unban")).status).toBe(200);
      expect(await statusOf(b)).toBe("active");
      expect((await byRow(b, "", "DELETE")).status).toBe(200);
      expect(await statusOf(b)).toBeNull();
    });

    it("the same guards apply by membership id: a stale decline is still a 409", async () => {
      const u = await seed("active");
      expect((await byRow(u, "/decline")).status).toBe(409);
      expect(await statusOf(u)).toBe("active");
    });

    it("a membership id from ANOTHER space does not resolve here", async () => {
      const other = (await api("POST", `${B}/spaces`, {
        token: owner.token, body: { name: "O", slug: `mo-${projectId.slice(0, 8)}` },
      })).body.id;
      const u = await createUser(projectId);
      const [foreign] = await getDb().insert(spaceMembers)
        .values({ projectId, spaceId: other, userId: u.id, role: "member", status: "pending" }).returning();
      const res = await api("PATCH", `${B}/spaces/${spaceId}/members/${foreign!.id}/approve`, { token: owner.token });
      expect(res.status).toBe(404);
      const [still] = await getDb().select().from(spaceMembers).where(eq(spaceMembers.id, foreign!.id));
      expect(still!.status).toBe("pending");
      // …and ban by that foreign row id writes nothing in this space (it is not an account id)
      expect((await api("PATCH", `${B}/spaces/${spaceId}/members/${foreign!.id}/ban`, { token: owner.token })).status).toBe(404);
    });

    it("a non-moderator learns nothing from a membership id → 403 before any lookup", async () => {
      const target = await seed("pending");
      const nobody = await seed("active");
      const res = await api("PATCH", `${B}/spaces/${spaceId}/members/${await rowId(target)}/approve`, { token: nobody.token });
      expect(res.status).toBe(403);
      expect(await statusOf(target)).toBe("pending");
    });

    it("a junk id is a 404, not a 500, on every member route", async () => {
      for (const [method, suffix] of [["PATCH", "/approve"], ["PATCH", "/decline"], ["PATCH", "/unban"], ["PATCH", "/ban"], ["DELETE", ""]] as const) {
        expect((await api(method, `${B}/spaces/${spaceId}/members/not-a-uuid${suffix}`, { token: owner.token })).status).toBe(404);
      }
    });
  });

  describe("remove-member rank check", () => {
    const remove = (target: { id: string }, token: string) =>
      api("DELETE", `${B}/spaces/${spaceId}/members/${target.id}`, { token });
    const seedRole = async (role: "admin" | "moderator"): Promise<U> => {
      const u = await createUser(projectId);
      await getDb().insert(spaceMembers).values({ projectId, spaceId, userId: u.id, role, status: "active" });
      return u;
    };

    it("a moderator cannot remove an admin or a fellow moderator; an admin cannot remove an admin → 403", async () => {
      const [mod, mod2, admin, admin2] = [await seedRole("moderator"), await seedRole("moderator"), await seedRole("admin"), await seedRole("admin")];
      for (const [target, actor] of [[admin, mod], [mod2, mod], [admin2, admin]] as const) {
        const res = await remove(target, actor.token);
        expect([res.status, res.body.code]).toEqual([403, "spaces/insufficient-role"]);
        expect(await statusOf(target)).toBe("active");
      }
      // the ladder still lets each tier remove the one below
      expect((await remove(mod2, admin.token)).status).toBe(200);
      expect(await statusOf(mod2)).toBeNull();
      const plain = await seed("active");
      expect((await remove(plain, mod.token)).status).toBe(200);
      expect((await remove(admin2, owner.token)).status).toBe(200);
    });

    it("the space owner cannot be removed", async () => {
      const admin = await seedRole("admin");
      const res = await remove(owner, admin.token);
      expect([res.status, res.body.code]).toEqual([403, "spaces/cannot-remove-owner"]);
    });

    it("a moderator may remove themselves (same as leaving)", async () => {
      const mod = await seedRole("moderator");
      expect((await remove(mod, mod.token)).status).toBe(200);
      expect(await statusOf(mod)).toBeNull();
    });
  });

  it("someone with no membership row → 404", async () => {
    const stranger = await createUser(projectId);
    const res = await act(stranger, "approve");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("spaces/member-not-found");
  });
});
