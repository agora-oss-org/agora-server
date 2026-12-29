// Integration: GET /spaces/:id/members must not expose private moderation state. Only ACTIVE members
// are readable by everyone who can see the space; pending (join requests), rejected and banned rows
// are for the owner, active admins/moderators and project admins. Security-negative-first.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { api, createProject, createUser, deleteProject, base, signToken } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { spaceMembers } from "../../src/db/schema/index.js";

type U = { id: string; token: string };

describe("space member list — join requests are private (integration)", () => {
  let projectId: string, B: string, spaceId: string;
  let owner: U, moderator: U, member: U, stranger: U, applicant: U, rejected: U, banned: U, pendingMod: U;
  let adminToken: string;

  const list = (token: string | undefined, qs = "") =>
    api("GET", `${B}/spaces/${spaceId}/members${qs}`, token ? { token } : {});
  const userIds = (res: any) => new Set<string>(res.body.data.map((r: any) => r.user.id));

  beforeAll(async () => {
    projectId = await createProject();
    B = base(projectId);
    [owner, moderator, member, stranger, applicant, rejected, banned, pendingMod] = await Promise.all(
      Array.from({ length: 8 }, () => createUser(projectId)),
    );
    adminToken = await signToken((await createUser(projectId)).id, "visitor", false, false, false, true);
    const created = await api("POST", `${B}/spaces`, {
      token: owner.token,
      body: { name: "Recovery circle", slug: `rc-${projectId.slice(0, 8)}`, requireJoinApproval: true },
    });
    spaceId = created.body.id;
    const row = (u: U, role: "admin" | "moderator" | "member", status: "pending" | "active" | "banned" | "rejected") =>
      ({ projectId, spaceId, userId: u.id, role, status });
    await getDb().insert(spaceMembers).values([
      row(moderator, "moderator", "active"),
      row(member, "member", "active"),
      row(applicant, "member", "pending"),
      row(rejected, "member", "rejected"),
      row(banned, "member", "banned"),
      // A moderator-role row that is NOT active must not unlock the moderator view.
      row(pendingMod, "moderator", "pending"),
    ]);
  });

  afterAll(async () => { if (projectId) await deleteProject(projectId); });

  it("anonymous → 401", async () => {
    expect((await list(undefined, "?status=pending")).status).toBe(401);
  });

  it.each(["pending", "rejected", "banned"])("a stranger asking for status=%s → 403, no rows", async (status) => {
    const res = await list(stranger.token, `?status=${status}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("spaces/insufficient-role");
    expect(res.body.data).toBeUndefined();
  });

  it("an ordinary active member cannot read join requests either", async () => {
    expect((await list(member.token, "?status=pending")).status).toBe(403);
  });

  it("the applicant cannot list the other applicants", async () => {
    expect((await list(applicant.token, "?status=pending")).status).toBe(403);
  });

  it("a moderator-role row that is still pending does not unlock the list", async () => {
    expect((await list(pendingMod.token, "?status=pending")).status).toBe(403);
  });

  it("the UNFILTERED list shows a non-moderator active members only — and counts only those", async () => {
    for (const viewer of [stranger, member, applicant]) {
      const res = await list(viewer.token, "?limit=100");
      expect(res.status).toBe(200);
      const ids = userIds(res);
      expect(ids.has(member.id) && ids.has(moderator.id)).toBe(true);
      for (const hidden of [applicant, rejected, banned, pendingMod]) expect(ids.has(hidden.id)).toBe(false);
      expect(res.body.data.every((r: any) => r.status === "active")).toBe(true);
      // The total must not leak how many hidden rows exist.
      expect(res.body.pagination.totalItems ?? res.body.pagination.total).toBe(res.body.data.length);
    }
  });

  it("owner, active moderator and project admin can read the join requests", async () => {
    for (const token of [owner.token, moderator.token, adminToken]) {
      const res = await list(token, "?status=pending");
      expect(res.status).toBe(200);
      const ids = userIds(res);
      expect(ids.has(applicant.id) && ids.has(pendingMod.id)).toBe(true);
      expect(ids.has(member.id)).toBe(false);
    }
  });

  it("a moderator's unfiltered list still carries every status", async () => {
    const ids = userIds(await list(moderator.token, "?limit=100"));
    for (const u of [member, applicant, rejected, banned]) expect(ids.has(u.id)).toBe(true);
  });

  it("an unknown status or role is a 400, not a 500", async () => {
    const s = await list(owner.token, "?status=nope");
    expect(s.status).toBe(400);
    expect(s.body.code).toBe("spaces/invalid-status");
    const r = await list(owner.token, "?role=nope");
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("spaces/invalid-role");
  });
});
