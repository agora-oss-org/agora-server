import { describe, it, expect } from "vitest";
import { MEMBER_TRANSITIONS, memberTransitionError } from "./space-member-transitions.js";

describe("MEMBER_TRANSITIONS — each moderator action acts on exactly one status", () => {
  it("approve and decline act only on a pending request", () => {
    expect(MEMBER_TRANSITIONS.approve).toEqual({ from: "pending", to: "active" });
    expect(MEMBER_TRANSITIONS.decline).toEqual({ from: "pending", to: "rejected" });
  });
  it("unban acts only on a banned row", () => {
    expect(MEMBER_TRANSITIONS.unban).toEqual({ from: "banned", to: "active" });
  });
  it("nothing but unban starts from banned, and nothing starts from active", () => {
    const froms = Object.entries(MEMBER_TRANSITIONS).map(([a, t]) => [a, t.from]);
    expect(froms.filter(([, f]) => f === "banned").map(([a]) => a)).toEqual(["unban"]);
    expect(froms.some(([, f]) => f === "active")).toBe(false);
  });
});

describe("memberTransitionError", () => {
  it("no row → 404", () => {
    for (const a of ["approve", "decline", "unban"] as const) {
      const e = memberTransitionError(a, null);
      expect([e.status, e.code]).toEqual([404, "spaces/member-not-found"]);
    }
  });
  it.each(["active", "banned", "rejected"] as const)("a stale approve/decline on a %s row → 409", (s) => {
    for (const a of ["approve", "decline"] as const) {
      const e = memberTransitionError(a, s);
      expect([e.status, e.code]).toEqual([409, "spaces/request-not-pending"]);
    }
  });
  it("unban on a row that is not banned → 409", () => {
    const e = memberTransitionError("unban", "active");
    expect([e.status, e.code]).toEqual([409, "spaces/member-not-banned"]);
  });
});

import { banRefusal, type BanActor, type SpaceRole } from "./space-member-transitions.js";

describe("banRefusal — who may ban whom", () => {
  const active = (role: SpaceRole) => ({ role, status: "active" as const });
  const run = (actor: BanActor, target: ReturnType<typeof active> | { role: SpaceRole; status: any } | null, extra = {}) =>
    banRefusal({ actor, isSelf: false, targetIsSpaceOwner: false, target, ...extra })?.code ?? null;

  it.each([
    // actor, target role, allowed
    ["moderator", "member", true],
    ["moderator", "moderator", false],
    ["moderator", "admin", false],
    ["admin", "member", true],
    ["admin", "moderator", true],
    ["admin", "admin", false],
    ["owner", "member", true],
    ["owner", "moderator", true],
    ["owner", "admin", true],
  ] as const)("%s banning an active %s → allowed=%s", (actor, role, ok) => {
    expect(run(actor, active(role))).toBe(ok ? null : "spaces/insufficient-role");
  });

  it("anyone with ban rights may ban someone who has no row (pre-emptive ban)", () => {
    for (const a of ["moderator", "admin", "owner"] as const) expect(run(a, null)).toBeNull();
  });

  it("a role on a row that is not active carries no protection", () => {
    expect(run("moderator", { role: "admin", status: "pending" })).toBeNull();
    expect(run("moderator", { role: "moderator", status: "banned" })).toBeNull();
  });

  it("the space owner can never be banned — not even by a project admin", () => {
    expect(run("owner", active("admin"), { targetIsSpaceOwner: true })).toBe("spaces/cannot-ban-owner");
    expect(run("owner", null, { targetIsSpaceOwner: true })).toBe("spaces/cannot-ban-owner");
  });

  it("nobody bans themselves", () => {
    expect(run("owner", null, { isSelf: true })).toBe("spaces/cannot-ban-self");
    expect(run("moderator", active("moderator"), { isSelf: true })).toBe("spaces/cannot-ban-self");
  });
});

import { removeRefusal } from "./space-member-transitions.js";

describe("removeRefusal — remove-member follows the ban ladder", () => {
  const active = (role: SpaceRole) => ({ role, status: "active" as const });
  const run = (actor: BanActor, target: { role: SpaceRole; status: any } | null, extra = {}) =>
    removeRefusal({ actor, isSelf: false, targetIsSpaceOwner: false, target, ...extra })?.code ?? null;

  it.each([
    ["moderator", "member", true],
    ["moderator", "moderator", false],
    ["moderator", "admin", false],
    ["admin", "member", true],
    ["admin", "moderator", true],
    ["admin", "admin", false],
    ["owner", "admin", true],
  ] as const)("%s removing an active %s → allowed=%s", (actor, role, ok) => {
    expect(run(actor, active(role))).toBe(ok ? null : "spaces/insufficient-role");
  });

  it("a pending/rejected row carries no rank — a moderator may clear it", () => {
    expect(run("moderator", { role: "admin", status: "pending" })).toBeNull();
    expect(run("moderator", null)).toBeNull();
  });

  it("the space owner can never be removed — by anyone, including themselves", () => {
    expect(run("owner", active("admin"), { targetIsSpaceOwner: true })).toBe("spaces/cannot-remove-owner");
    expect(run("owner", active("admin"), { targetIsSpaceOwner: true, isSelf: true })).toBe("spaces/cannot-remove-owner");
  });

  it("removing yourself is allowed (it is leaving), even at equal rank", () => {
    expect(run("moderator", active("moderator"), { isSelf: true })).toBeNull();
    expect(run("admin", active("admin"), { isSelf: true })).toBeNull();
  });
});
