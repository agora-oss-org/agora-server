import { describe, it, expect } from "vitest";
import { resolveMemberListStatuses, SPACE_MEMBER_STATUSES } from "./space-member-list.js";

const run = (canModerate: boolean, status?: string) => resolveMemberListStatuses({ canModerate, status });
const codeOf = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (e: any) { return e.code; }
  return undefined;
};

describe("resolveMemberListStatuses — who may list which membership statuses", () => {
  it("a non-moderator with no filter sees ACTIVE members only", () => {
    expect(run(false)).toEqual(["active"]);
    expect(run(false, "")).toEqual(["active"]);
  });

  it("a non-moderator may ask for active explicitly", () => {
    expect(run(false, "active")).toEqual(["active"]);
  });

  it.each(["pending", "rejected", "banned"])(
    "a non-moderator asking for %s is refused (403), never given an empty-but-OK list",
    (status) => expect(codeOf(() => run(false, status))).toBe("spaces/insufficient-role"),
  );

  it("a moderator with no filter sees every status (null = no status condition)", () => {
    expect(run(true)).toBeNull();
    expect(run(true, "")).toBeNull();
  });

  it.each([...SPACE_MEMBER_STATUSES])("a moderator may filter by %s", (status) => {
    expect(run(true, status)).toEqual([status]);
  });

  it("an unknown status is a 400 for everyone — it never reaches the enum cast", () => {
    expect(codeOf(() => run(true, "nope"))).toBe("spaces/invalid-status");
    expect(codeOf(() => run(false, "nope"))).toBe("spaces/invalid-status");
    expect(codeOf(() => run(false, "pending' or '1'='1"))).toBe("spaces/invalid-status");
  });

  it("matching is exact — no case folding that could slip a private status past the gate", () => {
    expect(codeOf(() => run(false, "Pending"))).toBe("spaces/invalid-status");
    expect(codeOf(() => run(false, " pending"))).toBe("spaces/invalid-status");
  });
});
