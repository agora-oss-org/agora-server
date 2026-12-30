// The flag filters and the dismiss/note bodies. Anything these let through reaches Postgres, so an accepted
// value the database would reject is a 500.
import { describe, it, expect } from "vitest";
import {
  SECURITY_FLAG_NOTE_MAX, dismissSecurityFlagSchema, securityFlagsQuerySchema, updateSecurityFlagSchema,
} from "./security-detection.js";

describe("flag filters", () => {
  it("accepts an empty query, every filter, and page and limit", () => {
    expect(securityFlagsQuerySchema.parse({})).toEqual({});
    const all = {
      status: "open", severity: "high", rule: "token_replay", subjectType: "ip_range",
      subjectValue: "2001:db8:1:2::/64", since: "2026-12-01T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z",
      page: "2", limit: "50",
    };
    expect(securityFlagsQuerySchema.parse(all)).toEqual(all);
  });

  it("trims subjectValue without changing its case, and normalises timestamps", () => {
    expect(securityFlagsQuerySchema.parse({ subjectValue: "  A@b.example ", since: "2026-12-29T10:00Z" }))
      .toEqual({ subjectValue: "A@b.example", since: "2026-12-29T10:00:00.000Z" });
    expect(securityFlagsQuerySchema.safeParse({ subjectValue: "a".repeat(320) }).success).toBe(true);
  });

  it.each([
    ["status", "closed"], ["status", ""], ["severity", "critical"], ["rule", "nonsense"], ["subjectType", "user"],
    ["subjectValue", "  "], ["subjectValue", "a".repeat(321)], ["subjectValue", "a\0b"],
    ["since", "yesterday"], ["since", "0000-01-01T00:00:00Z"], ["until", "2026-02-30T00:00:00Z"],
  ])("rejects %s=%j", (key, value) => {
    const result = securityFlagsQuerySchema.safeParse({ [key]: value });
    expect(result.error?.issues[0]?.path).toEqual([key]);
  });

  it.each(["Status", "subject", "subjecttype", "source", "projectId", "alerted"])("rejects the unknown name %s", (key) => {
    expect(securityFlagsQuerySchema.safeParse({ [key]: "open" }).error?.issues[0])
      .toMatchObject({ code: "unrecognized_keys", keys: [key] });
  });
});

describe("flag notes", () => {
  const bodies = [["dismiss", dismissSecurityFlagSchema], ["update", updateSecurityFlagSchema]] as const;

  describe.each(bodies)("%s", (_name, schema) => {
    const ok = (body: unknown) => schema.safeParse(body).success;

    it("trims, and keeps newlines, tabs and any language", () => {
      expect(schema.parse({ note: "  línea 1\n\tline 2 🔒 \n" })).toEqual({ note: "línea 1\n\tline 2 🔒" });
    });

    it("measures the length after trimming", () => {
      expect(SECURITY_FLAG_NOTE_MAX).toBe(2000);
      expect(ok({ note: ` ${"a".repeat(2000)} ` })).toBe(true);
      expect(ok({ note: "a".repeat(2001) })).toBe(false);
    });

    it.each(["a\0b", "a\u001bb", "a\rb", "a\u007fb", "a\u0085b", "a\ud800b"])("rejects the control character in %j", (note) => {
      expect(ok({ note })).toBe(false);
    });

    it.each([{ note: "" }, { note: " \n " }, { note: 1 }, { note: "x", status: "open" }, [], "x", null, undefined])("rejects %j", (body) => {
      expect(ok(body)).toBe(false);
    });
  });

  it("dismiss takes no note, but not a null one", () => {
    expect(dismissSecurityFlagSchema.parse({})).toEqual({});
    expect(dismissSecurityFlagSchema.safeParse({ note: null }).success).toBe(false);
  });

  it("update needs a note; null clears it", () => {
    expect(updateSecurityFlagSchema.parse({ note: null })).toEqual({ note: null });
    expect(updateSecurityFlagSchema.safeParse({}).success).toBe(false);
  });
});
