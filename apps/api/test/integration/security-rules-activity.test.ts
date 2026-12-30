// Integration: the detection rules that read `security_activity_hourly`, the staff exemption and rule
// availability. Each test owns a project and writes ledger rows at explicit hours.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { SecurityRuleKey } from "@agora-server/contract";
import { createProject, createUser, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { profiles, projectRoles, securityActivityHourly } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { resolveSecurityConfig } from "../../src/lib/security-config.js";
import { RULES, ruleAvailability } from "../../src/lib/security-rules/registry.js";
import { loadStaffIds } from "../../src/lib/security-rules/staff.js";

// The operator and settings-read-only lists are read from the environment once, at import.
const { OPERATOR_ID } = vi.hoisted(() => {
  const OPERATOR_ID = globalThis.crypto.randomUUID();
  process.env.OPERATOR_USER_IDS = OPERATOR_ID;
  process.env.OPERATOR_EMAILS = "operator@example.com,demo-operator@example.com";
  process.env.OPERATOR_RO_EMAILS = "demo-operator@example.com,demo-owner@example.com";
  return { OPERATOR_ID };
});

const NOW = new Date("2026-12-10T12:34:56Z");
const CURRENT = "2026-12-10T12:00:00.000Z";
const PREVIOUS = "2026-12-10T11:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const IP = "203.0.113.9";

type Row = Partial<Omit<typeof securityActivityHourly.$inferInsert, "projectId" | "hour">> & {
  /** Hours before the current one. */
  ago?: number;
};

describe("security activity rules", () => {
  let projectId: string;
  let otherProjectId: string;
  let member: string;

  beforeEach(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
    member = await account();
  });
  afterEach(async () => {
    env.SECURITY_ACTIVITY_RETENTION_DAYS = 90;
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  /** A profile created a year before NOW unless told otherwise. */
  async function account(over: Partial<typeof profiles.$inferInsert> = {}, project = projectId): Promise<string> {
    const { id } = await createUser(project);
    const [row] = await getDb().update(profiles)
      .set({ createdAt: new Date(NOW.getTime() - 365 * DAY), ...over })
      .where(eq(profiles.id, id)).returning({ id: profiles.id });
    return row!.id;
  }
  const grant = (profileId: string, role: "owner" | "admin" | "steward", project = projectId) =>
    getDb().insert(projectRoles).values({ projectId: project, profileId, role });

  const seed = (rows: Row[], project = projectId) =>
    getDb().insert(securityActivityHourly).values(rows.map(({ ago = 0, ...row }) => ({
      routeClass: "entities", isWrite: false, ip: IP, ...row, projectId: project,
      hour: new Date(Date.parse(CURRENT) - ago * HOUR),
    })));

  const run = (key: SecurityRuleKey, { config = {}, limit = 100, now = NOW }: { config?: unknown; limit?: number; now?: Date } = {}) =>
    RULES.find((r) => r.key === key)!.run({ projectId, now, config: resolveSecurityConfig(config), limit });

  describe("scraper_reads", () => {
    const scraper = (over: Partial<Row> = {}): Row => ({ profileId: member, requests: 2000, ...over });
    const scrape = (options?: Parameters<typeof run>[1]) => run("scraper_reads", options);

    it("matches an account at the threshold, with the evidence", async () => {
      await seed([scraper({ requests: 1999 })]);
      expect(await scrape()).toEqual([]);
      await seed([{ profileId: member, routeClass: "users", ip: "198.51.100.1", requests: 1 },
        { profileId: member, isWrite: true, requests: 20 }, { profileId: member, ip: null, routeClass: "chat", requests: 100 }]);
      expect(await scrape()).toEqual([{
        subjectType: "profile", subjectValue: member, count: 2100,
        evidence: {
          hour: CURRENT, minReads: 2000, maxWriteRatio: 0.01, reads: 2100, writes: 20,
          sampleIps: ["198.51.100.1", IP],
        },
      }]);
    });

    it("counts a POST to search as a read, and no other POST", async () => {
      await seed([scraper({ isWrite: true, routeClass: "entities" })]);
      expect(await scrape()).toEqual([]);
      const searcher = await account();
      await seed([scraper({ profileId: searcher, isWrite: true, routeClass: "search" })]);
      expect(await scrape()).toMatchObject([{ subjectValue: searcher, count: 2000, evidence: { writes: 0 } }]);
    });

    it("needs the write share strictly under the maximum", async () => {
      await seed([scraper({ requests: 1980 * 2 }), scraper({ isWrite: true, requests: 40 })]);
      expect(await scrape()).toEqual([]);
      expect(await scrape({ config: { rules: { scraper_reads: { maxWriteRatio: 0.02 } } } })).toHaveLength(1);
    });

    it("subtracts denied and rate-limited requests, row by row, from reads and from writes", async () => {
      await seed([scraper({ requests: 5000, denied: 3000, rateLimited: 1 })]);
      expect(await scrape()).toEqual([]);
      // Over-subtracted: counts as zero, not as minus 900.
      await seed([scraper({ routeClass: "users", requests: 100, denied: 600, rateLimited: 400 }),
        scraper({ routeClass: "chat", requests: 1 }), scraper({ isWrite: true, requests: 500, denied: 500 })]);
      expect(await scrape()).toMatchObject([{ count: 2000, evidence: { reads: 2000, writes: 0 } }]);
    });

    it("judges the current and the previous hour alone, and no other", async () => {
      await seed([scraper({ requests: 1500 }), scraper({ ago: 1, requests: 1500 }), scraper({ ago: 2, requests: 9000 }),
        scraper({ ago: -1, requests: 9000 })]);
      expect(await scrape()).toEqual([]);
    });

    it("returns one match with the larger count when both hours qualify", async () => {
      await seed([scraper({ requests: 2500 }), scraper({ ago: 1, requests: 3000 })]);
      expect(await scrape()).toMatchObject([{ count: 3000, evidence: { hour: PREVIOUS } }]);
    });

    it("on the hour, judges the hour that starts and the one that ended", async () => {
      await seed([scraper()]);
      expect(await scrape({ now: new Date(CURRENT) })).toMatchObject([{ evidence: { hour: CURRENT } }]);
      expect(await scrape({ now: new Date(Date.parse(CURRENT) - 1) })).toEqual([]);
      expect(await scrape({ now: new Date(Date.parse(CURRENT) + 2 * HOUR - 1) })).toHaveLength(1);
      expect(await scrape({ now: new Date(Date.parse(CURRENT) + 2 * HOUR) })).toEqual([]);
    });

    it("matches an anonymous address, without sample addresses, apart from the accounts on it", async () => {
      await seed([scraper({ profileId: null }), scraper({ profileId: member, requests: 1000 })]);
      const matches = await scrape();
      expect(matches).toMatchObject([{ subjectType: "ip", subjectValue: IP, count: 2000 }]);
      expect(matches[0]!.evidence).not.toHaveProperty("sampleIps");
    });

    it("sums anonymous IPv6 by /64 and never matches a private or missing address", async () => {
      await seed([
        ...["10.0.0.222", "127.0.0.1", "::1", "fe80::1", null].map((ip) => scraper({ profileId: null, ip, requests: 9000 })),
        scraper({ profileId: null, ip: "2001:db8:1:2::1", requests: 1000 }),
        scraper({ profileId: null, ip: "2001:db8:1:2::2", requests: 1000 }),
      ]);
      expect(await scrape({ limit: 1 })).toMatchObject([
        { subjectType: "ip_range", subjectValue: "2001:db8:1:2::/64", count: 2000 },
      ]);
    });

    it("samples an account's addresses as subjects: networks, no private ones, at most 20", async () => {
      await seed([
        scraper({ ip: "10.0.0.222" }), scraper({ ip: "2001:db8:1:2::1" }), scraper({ ip: "2001:db8:1:2::2" }),
      ]);
      expect((await scrape())[0]!.evidence.sampleIps).toEqual(["2001:db8:1:2::/64"]);
      await seed(Array.from({ length: 25 }, (_, i) => scraper({ ip: `192.0.2.${i}` })));
      expect((await scrape())[0]!.evidence.sampleIps).toHaveLength(20);
    });

    it("ignores another project's rows", async () => {
      await seed([scraper(), scraper({ profileId: null })], otherProjectId);
      expect(await scrape()).toEqual([]);
    });

    it("returns at most `limit` matches, largest first, accounts and addresses together", async () => {
      const second = await account();
      await seed([scraper({ requests: 2001 }), scraper({ profileId: second, requests: 2003 }), scraper({ profileId: null, requests: 2002 })]);
      expect((await scrape({ limit: 2 })).map((m) => [m.subjectValue, m.count])).toEqual([[second, 2003], [IP, 2002]]);
    });

    it("skips staff, but not a settings-read-only owner", async () => {
      await grant(member, "steward");
      const demo = await account({ email: "Demo-Owner@example.com" });
      await grant(demo, "owner");
      await seed([scraper(), scraper({ profileId: demo })]);
      expect(await scrape()).toMatchObject([{ subjectValue: demo }]);
    });

    it("does not let staff crowd others out of the limit", async () => {
      const operator = await account({ email: "operator@example.com" });
      const admin = await account();
      await grant(admin, "admin");
      await seed([
        scraper({ profileId: operator, requests: 9000 }), scraper({ profileId: admin, requests: 8000 }),
        scraper({ requests: 3000 }), scraper({ profileId: null, requests: 2000 }),
      ]);
      expect((await scrape({ limit: 1 })).map((m) => m.subjectValue)).toEqual([member]);
      expect((await scrape({ limit: 2 })).map((m) => m.subjectValue)).toEqual([member, IP]);
    });
  });

  describe("dormant_burst", () => {
    /** Judged for the current hour, the dormant period is [-31 days, -24 hours). */
    const PERIOD_START = 31 * 24;
    const covered: Row = { profileId: null, ago: PERIOD_START + 1, requests: 1 };
    const burst = (over: Partial<Row> = {}): Row => ({ profileId: member, requests: 200, ...over });
    const dormant = (options?: Parameters<typeof run>[1]) => run("dormant_burst", options);

    it("matches an old account silent for 30 days, with the evidence", async () => {
      await seed([covered, burst({ requests: 150 })]);
      expect(await dormant()).toEqual([]);
      await seed([burst({ isWrite: true, ip: "10.0.0.222", requests: 50, denied: 50 })]);
      expect(await dormant()).toEqual([{
        subjectType: "profile", subjectValue: member, count: 200,
        evidence: { hour: CURRENT, dormantDays: 30, minRequests: 200, requests: 200, sampleIps: [IP] },
      }]);
    });

    it("needs the account to be older than the dormant period", async () => {
      const age = async (ms: number) => {
        const id = await account({ createdAt: new Date(Date.parse(CURRENT) - ms) });
        await seed([burst({ profileId: id })]);
        return id;
      };
      await seed([covered]);
      await age(7 * DAY);
      await age(30 * DAY);
      expect(await dormant()).toEqual([]);
      const older = await age(30 * DAY + 1000);
      expect(await dormant()).toMatchObject([{ subjectValue: older }]);
    });

    it.each([
      ["the first hour of the period", PERIOD_START, 0],
      ["just before the period", PERIOD_START + 1, 1],
      ["the last hour of the period", 25, 0],
      ["the 24 hours before the judged hour", 24, 1],
    ])("activity in %s", async (_name, ago, matches) => {
      await seed([covered, burst(), { profileId: member, ago, requests: 1 }]);
      expect(await dormant()).toHaveLength(matches);
    });

    it("ignores another account's and another project's activity, and other projects' bursts", async () => {
      await seed([covered, burst(), { profileId: await account(), ago: 100, requests: 1 }]);
      await seed([{ profileId: member, ago: 100, requests: 1 }, covered, burst({ profileId: await account({}, otherProjectId) })], otherProjectId);
      expect(await dormant()).toMatchObject([{ subjectValue: member }]);
    });

    it("never matches an anonymous address", async () => {
      await seed([covered, burst({ profileId: null })]);
      expect(await dormant()).toEqual([]);
    });

    it("returns one match, the larger, when both hours qualify", async () => {
      await seed([covered, burst(), burst({ ago: 1, requests: 300 })]);
      expect(await dormant()).toMatchObject([{ count: 300, evidence: { hour: PREVIOUS } }]);
    });

    it("skips staff without letting them use up the limit", async () => {
      const owner = await account();
      await grant(owner, "owner");
      await seed([covered, burst({ profileId: owner, requests: 900 }), burst()]);
      expect(await dormant({ limit: 1 })).toMatchObject([{ subjectValue: member }]);
    });

    it("cannot run until the ledger covers the dormant period, each hour alone", async () => {
      await seed([{ ...covered, ago: PERIOD_START - 1 }, burst(), burst({ ago: 1, requests: 300 })]);
      expect(await dormant()).toEqual([]);
      // Covers the current hour's period but not the previous hour's.
      await seed([{ ...covered, ago: PERIOD_START }]);
      expect(await dormant()).toMatchObject([{ count: 200, evidence: { hour: CURRENT } }]);
    });

    it("another project's old rows do not count as coverage", async () => {
      await seed([covered], otherProjectId);
      await seed([burst()]);
      expect(await dormant()).toEqual([]);
    });

    it("cannot run when activity is kept for less than the period and a day", async () => {
      await seed([covered, burst()]);
      env.SECURITY_ACTIVITY_RETENTION_DAYS = 30;
      expect(await dormant()).toEqual([]);
      env.SECURITY_ACTIVITY_RETENTION_DAYS = 31;
      expect(await dormant()).toHaveLength(1);
    });
  });

  describe("ruleAvailability", () => {
    const check = async (config: unknown = {}) => ruleAvailability(projectId, resolveSecurityConfig(config), NOW);
    const without = (rules: Awaited<ReturnType<typeof check>>) => rules.filter((r) => r.rule !== "dormant_burst");
    const dormant = async (config?: unknown) => (await check(config)).find((r) => r.rule === "dormant_burst");

    it("lists all ten rules; a new project's dormant_burst is unavailable, the rest are on", async () => {
      const rules = await check();
      expect(rules.map((r) => r.rule)).toEqual(RULES.map((r) => r.key));
      expect(without(rules).every((r) => r.state === "on" && r.reason === undefined)).toBe(true);
      expect(await dormant()).toEqual({ rule: "dormant_burst", state: "unavailable", reason: "ledger-too-young" });
    });

    it("turns on once the current hour can be judged", async () => {
      await seed([{ ago: 31 * 24 - 1, requests: 1 }]);
      expect(await dormant()).toMatchObject({ state: "unavailable", reason: "ledger-too-young" });
      await seed([{ ago: 31 * 24, requests: 1 }]);
      expect(await dormant()).toEqual({ rule: "dormant_burst", state: "on" });
    });

    it("says when activity is not kept long enough", async () => {
      await seed([{ ago: 400 * 24, requests: 1 }]);
      env.SECURITY_ACTIVITY_RETENTION_DAYS = 30;
      expect(await dormant()).toEqual({ rule: "dormant_burst", state: "unavailable", reason: "retention-too-short" });
      expect(await dormant({ rules: { dormant_burst: { dormantDays: 29 } } })).toMatchObject({ state: "on" });
    });

    it("reports a disabled rule as off, whatever else would stop it", async () => {
      const rules = await check({ rules: { dormant_burst: { enabled: false }, token_replay: { enabled: false } } });
      expect(rules.filter((r) => r.state !== "on")).toEqual([
        { rule: "token_replay", state: "off", reason: "disabled" },
        { rule: "dormant_burst", state: "off", reason: "disabled" },
      ]);
    });
  });

  describe("loadStaffIds", () => {
    it("keeps role holders and operators, minus settings-read-only accounts", async () => {
      const [owner, admin, steward] = [await account(), await account(), await account()];
      await grant(owner, "owner");
      await grant(admin, "admin");
      await grant(steward, "steward");
      const byEmail = await account({ email: "Operator@example.com" });
      const byId = await account({ id: OPERATOR_ID });
      const demoOperator = await account({ email: "demo-operator@example.com" });
      const demoOwner = await account({ email: "demo-owner@example.com" });
      await grant(demoOwner, "owner");

      const everyone = [owner, admin, steward, byEmail, byId, demoOperator, demoOwner, member];
      expect(await loadStaffIds(projectId, everyone)).toEqual(new Set([owner, admin, steward, byEmail, byId]));
      expect(await loadStaffIds(projectId, [member, owner])).toEqual(new Set([owner]));
      expect(await loadStaffIds(projectId, [])).toEqual(new Set());
    });

    it("does not count a role in another project", async () => {
      await grant(member, "owner", otherProjectId);
      expect(await loadStaffIds(projectId, [member])).toEqual(new Set());
    });
  });
});
