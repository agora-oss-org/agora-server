// Integration: the detection rules that read `security_events`. Each test owns a project, writes ledger
// rows at explicit times and runs one rule at a fixed `now`.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SecurityRuleKey } from "@agora-server/contract";
import { createProject, createUser, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { projectRoles, securityEvents } from "../../src/db/schema/index.js";
import { resolveSecurityConfig } from "../../src/lib/security-config.js";
import { RULES } from "../../src/lib/security-rules/registry.js";

const NOW = new Date("2026-12-10T12:00:00Z");
const IP = "203.0.113.9";
const HOME_IP = "198.51.100.1";
const NEW_IP = "203.0.113.200";

type Row = Omit<typeof securityEvents.$inferInsert, "projectId" | "service" | "outcome" | "occurredAt"> & {
  outcome?: "success" | "failure";
  /** Minutes before NOW. */
  ago?: number;
};

const times = (n: number, make: (i: number) => Row): Row[] => Array.from({ length: n }, (_, i) => make(i));

describe("security event rules", () => {
  let projectId: string;
  let otherProjectId: string;

  beforeEach(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
  });
  afterEach(async () => {
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  const seed = (rows: Row[], project = projectId) =>
    getDb().insert(securityEvents).values(rows.map(({ ago = 10, ...row }) => ({
      outcome: "success" as const, service: "api" as const, ...row, projectId: project,
      occurredAt: new Date(NOW.getTime() - ago * 60_000),
    })));

  const run = (key: SecurityRuleKey, { config = {}, limit = 100 }: { config?: unknown; limit?: number } = {}) =>
    RULES.find((r) => r.key === key)!.run({ projectId, now: NOW, config: resolveSecurityConfig(config), limit });

  const signups = (n: number, over: Partial<Row> = {}) =>
    times(n, (i) => ({ eventType: "signup", ip: IP, identifier: `new${i}@example.com`, ...over }));
  const failedLogins = (n: number, over: (i: number) => Partial<Row> = () => ({})) =>
    times(n, (i) => ({ eventType: "login", outcome: "failure", ip: IP, identifier: "victim@example.com", ...over(i) }));

  // The cases every rule shares. `below` is one step short of firing; `extra` completes it.
  const someone = randomUUID();
  const guessedFrom = (i: number) => ({ ip: `192.0.2.${1 + (i % 3)}` });
  const cases: {
    key: SecurityRuleKey; below: Row[]; extra: Row; subjectType: string; subjectValue: string; count: number;
    /** Every evidence key besides the window, so that a column the allowlist drops is noticed. */
    evidenceKeys: string[];
  }[] = [
    {
      key: "signup_flood_ip", below: signups(4), extra: { ...signups(5)[4]!, profileId: someone },
      subjectType: "ip", subjectValue: IP, count: 5,
      evidenceKeys: ["threshold", "attempts", "rejected", "sampleEmails", "sampleProfileIds"],
    },
    {
      key: "signup_flood_domain", below: signups(19), extra: signups(20)[19]!,
      subjectType: "email_domain", subjectValue: "example.com", count: 20,
      evidenceKeys: ["threshold", "attempts", "sampleEmails", "sampleIps"],
    },
    {
      key: "login_guessing_source",
      below: failedLogins(9, (i) => ({ identifier: `u${i}@example.com` })),
      extra: failedLogins(1, () => ({ identifier: "u9@example.com" }))[0]!,
      subjectType: "ip", subjectValue: IP, count: 10,
      evidenceKeys: ["minDistinctEmails", "distinctEmails", "failures", "sampleEmails"],
    },
    {
      key: "login_guessing_target", below: failedLogins(9, guessedFrom), extra: failedLogins(1, guessedFrom)[0]!,
      subjectType: "email", subjectValue: "victim@example.com", count: 10,
      evidenceKeys: ["minFailures", "minDistinctIps", "failures", "distinctIps", "sampleIps"],
    },
    {
      key: "login_guessing_pair", below: failedLogins(19), extra: failedLogins(1)[0]!,
      subjectType: "ip", subjectValue: IP, count: 20,
      evidenceKeys: ["minFailures", "failures", "sampleEmails"],
    },
    {
      key: "token_replay", below: [],
      extra: { eventType: "token_reuse_detected", outcome: "failure", profileId: someone, ip: IP, detail: { reason: "rotated" } },
      subjectType: "profile", subjectValue: someone, count: 1, evidenceKeys: ["events", "sampleIps"],
    },
    {
      key: "takeover_hint",
      below: [
        { eventType: "login", profileId: someone, ip: HOME_IP, ago: 5000 },
        { eventType: "login", profileId: someone, ip: NEW_IP, ago: 20 },
      ],
      extra: { eventType: "password_change", profileId: someone, ip: NEW_IP },
      subjectType: "profile", subjectValue: someone, count: 1, evidenceKeys: ["signInsSince", "signIns", "sampleIps"],
    },
    {
      key: "reset_new_network", below: [{ eventType: "login", profileId: someone, ip: HOME_IP, ago: 5000 }],
      extra: { eventType: "password_reset_complete", profileId: someone, ip: NEW_IP },
      subjectType: "profile", subjectValue: someone, count: 1, evidenceKeys: ["resets", "sampleIps"],
    },
  ];

  describe.each(cases)("$key", ({ key, below, extra, subjectType, subjectValue, count, evidenceKeys }) => {
    it("stays quiet one step under the threshold", async () => {
      if (below.length) await seed(below);
      expect(await run(key)).toEqual([]);
    });

    it("matches once at the threshold, with the subject, the count and the window", async () => {
      await seed([...below, extra]);
      const matches = await run(key);
      expect(matches).toEqual([{ subjectType, subjectValue, count, evidence: expect.any(Object) }]);
      expect(matches[0]!.evidence).toMatchObject({
        windowStart: "2026-12-10T11:00:00.000Z", windowEnd: NOW.toISOString(),
      });
      expect(Object.keys(matches[0]!.evidence).sort()).toEqual(["windowStart", "windowEnd", ...evidenceKeys].sort());
    });

    it("ignores another project's rows", async () => {
      await seed([...below, extra], otherProjectId);
      if (below.length) await seed(below);
      expect(await run(key)).toEqual([]);
    });

    it("ignores rows older than the window, and rows after `now`", async () => {
      await seed([...below, extra].map((r) => ({ ...r, ago: (r.ago ?? 10) + 60 })));
      expect(await run(key)).toEqual([]);
      await seed([{ ...extra, ago: -1 }]);
      if (below.length) await seed(below);
      expect(await run(key)).toEqual([]);
    });

    it("counts a row at `now`", async () => {
      await seed([...below, { ...extra, ago: 0 }]);
      expect(await run(key)).toHaveLength(1);
    });

    it("does not count a row exactly a window old", async () => {
      await seed([...below, { ...extra, ago: 60 }]);
      expect(await run(key)).toEqual([]);
    });
  });

  describe("signup_flood_ip", () => {
    it("counts rejected sign-ups and provider sign-ins that created an account", async () => {
      const created = randomUUID();
      await seed([
        ...signups(2),
        { eventType: "signup_rejected", outcome: "failure", ip: IP, identifier: "bad@example.com" },
        { eventType: "oauth_login", ip: IP, profileId: created, detail: { newAccount: true } },
        { eventType: "external_login", ip: IP, detail: { newAccount: true } },
      ]);
      const [match] = await run("signup_flood_ip");
      expect(match).toMatchObject({ count: 5, evidence: { threshold: 5, attempts: 5, rejected: 1, sampleProfileIds: [created] } });
      expect(match!.evidence.sampleEmails).toEqual(["bad@example.com", "new0@example.com", "new1@example.com"]);
    });

    it("does not count a provider sign-in to an existing account", async () => {
      await seed([
        ...signups(4),
        { eventType: "oauth_login", ip: IP, detail: { newAccount: false } },
        { eventType: "oauth_login", ip: IP },
        { eventType: "external_login", ip: IP, detail: { newAccount: false } },
      ]);
      expect(await run("signup_flood_ip")).toEqual([]);
    });

    it("stops counting external sign-ins, and only those, when countExternalSignups is off", async () => {
      const config = { countExternalSignups: false };
      await seed([...signups(4), { eventType: "external_login", ip: IP, detail: { newAccount: true } }]);
      expect(await run("signup_flood_ip")).toHaveLength(1);
      expect(await run("signup_flood_ip", { config })).toEqual([]);
      await seed([{ eventType: "oauth_login", ip: IP, detail: { newAccount: true } }]);
      expect(await run("signup_flood_ip", { config })).toMatchObject([{ count: 5 }]);
    });

    it("uses the project's threshold and window", async () => {
      await seed(signups(2, { ago: 90 }));
      const config = { rules: { signup_flood_ip: { threshold: 2, windowMinutes: 120 } } };
      expect(await run("signup_flood_ip", { config })).toMatchObject([{ count: 2 }]);
    });

    it("returns at most `limit` matches, largest first", async () => {
      await seed([
        ...signups(5, { ip: "192.0.2.1" }), ...signups(7, { ip: "192.0.2.2" }), ...signups(6, { ip: "192.0.2.3" }),
      ]);
      expect((await run("signup_flood_ip", { limit: 2 })).map((m) => [m.subjectValue, m.count]))
        .toEqual([["192.0.2.2", 7], ["192.0.2.3", 6]]);
    });
  });

  it.each([
    ["signup_flood_ip", signups(30, { ip: null })],
    ["login_guessing_source", failedLogins(30, (i) => ({ ip: null, identifier: `u${i}@example.com` }))],
    ["login_guessing_pair", failedLogins(30, () => ({ ip: null }))],
  ] as const)("%s ignores rows with no IP", async (key, rows) => {
    await seed([...rows]);
    expect(await run(key)).toEqual([]);
  });

  describe("IPv6 networks and addresses that are never a subject", () => {
    const inside = (i: number) => `2001:db8:1:2::${(i + 1).toString(16)}`;
    const NETWORK = { subjectType: "ip_range", subjectValue: "2001:db8:1:2::/64" };

    it.each([
      ["signup_flood_ip", (ip: (i: number) => string) => signups(5).map((r, i) => ({ ...r, ip: ip(i) })), 5],
      ["login_guessing_source", (ip: (i: number) => string) =>
        failedLogins(10, (i) => ({ ip: ip(i), identifier: `u${i}@example.com` })), 10],
      ["login_guessing_pair", (ip: (i: number) => string) => failedLogins(20, (i) => ({ ip: ip(i) })), 20],
    ] as const)("%s: rotating inside one /64 is one subject, a private address none", async (key, rows, count) => {
      await seed(rows(() => "10.0.0.222"));
      await seed(rows(() => "::ffff:192.168.0.1"));
      await seed(rows((i) => `fe80::${i + 1}`));
      expect(await run(key)).toEqual([]);
      await seed(rows(inside));
      expect(await run(key, { limit: 1 })).toMatchObject([{ ...NETWORK, count }]);
    });

    it("counts an IPv4-mapped address with the IPv4 address", async () => {
      await seed([...signups(3), ...signups(2, { ip: `::ffff:${IP}` })]);
      expect(await run("signup_flood_ip")).toMatchObject([{ subjectType: "ip", subjectValue: IP, count: 5 }]);
    });

    it("login_guessing_target counts networks, not addresses", async () => {
      const networks = ["2001:db8:1:2::1", "2001:db8:1:2::2", "192.0.2.1"];
      await seed(failedLogins(30, (i) => ({ ip: networks[i % 3] })));
      expect(await run("login_guessing_target")).toEqual([]);
      await seed(failedLogins(1, () => ({ ip: "2001:db8:1:3::1" })));
      expect(await run("login_guessing_target")).toMatchObject([{ count: 31, evidence: { distinctIps: 3 } }]);
    });

    it.each([
      ["takeover_hint", [{ eventType: "login", ago: 20 }, { eventType: "password_change", ago: 10 }]],
      ["reset_new_network", [{ eventType: "password_reset_complete", ago: 10 }]],
    ] as const)("%s: another address in a known /64 is not new, another /64 is", async (key, events) => {
      const from = (ip: string) => events.map((e): Row => ({ ...e, profileId: someone, ip }));
      await seed([{ eventType: "login", profileId: someone, ip: inside(0), ago: 5000 }, ...from(inside(1))]);
      expect(await run(key)).toEqual([]);
      await seed(from("2001:db8:1:3::1"));
      expect(await run(key)).toMatchObject([{ subjectValue: someone, count: 1 }]);
    });
  });

  describe("signup_flood_domain", () => {
    it("never matches a public mail provider, built in or added by the project", async () => {
      await seed(times(20, (i) => ({ eventType: "signup", ip: IP, identifier: `a${i}@Gmail.com` })));
      expect(await run("signup_flood_domain")).toEqual([]);
      await seed(signups(20));
      expect(await run("signup_flood_domain")).toHaveLength(1);
      expect(await run("signup_flood_domain", { config: { publicMailDomains: ["example.com"] } })).toEqual([]);
    });

    it("takes the lower-cased part after the last @, counts rejections and skips identifiers without one", async () => {
      await seed([
        ...times(10, (i) => ({ eventType: "signup", identifier: `a${i}@EXAMPLE.org` })),
        ...times(10, (i): Row => ({ eventType: "signup_rejected", outcome: "failure", ip: IP, identifier: `"x@y${i}"@example.org` })),
        ...times(25, () => ({ eventType: "signup", identifier: "not-an-email" })),
        ...times(25, () => ({ eventType: "signup" })),
      ]);
      const matches = await run("signup_flood_domain");
      expect(matches).toMatchObject([{ subjectValue: "example.org", count: 20, evidence: { sampleIps: [IP] } }]);
      expect(matches[0]!.evidence.sampleEmails).toHaveLength(20);
    });
  });

  describe("login guessing", () => {
    it("counts emails that differ only by case as one", async () => {
      await seed(failedLogins(10, (i) => ({ identifier: i === 0 ? "U1@Example.com" : `u${i}@example.com` })));
      expect(await run("login_guessing_source")).toEqual([]);

      await seed(failedLogins(20, (i) => ({ ip: `192.0.2.${1 + (i % 3)}`, identifier: i % 2 ? "Mixed@example.com" : "mixed@example.com" })));
      expect(await run("login_guessing_target")).toMatchObject([{ subjectValue: "mixed@example.com", count: 20 }]);

      await seed(failedLogins(20, (i) => ({ identifier: i % 2 ? "Pair@example.com" : "pair@example.com" })));
      expect(await run("login_guessing_pair")).toMatchObject([{ count: 20, evidence: { sampleEmails: ["pair@example.com"] } }]);
    });

    it("ignores successful sign-ins", async () => {
      await seed(failedLogins(30, (i) => ({ outcome: "success", identifier: `u${i % 12}@example.com`, ip: `192.0.2.${i % 3}` })));
      await seed(failedLogins(30, () => ({ outcome: "success" })));
      for (const key of ["login_guessing_source", "login_guessing_target", "login_guessing_pair"] as const) {
        expect(await run(key)).toEqual([]);
      }
    });

    it("caps the sample at 20 while counting every email", async () => {
      await seed(failedLogins(25, (i) => ({ identifier: `u${i}@example.com` })));
      const [match] = await run("login_guessing_source");
      expect(match).toMatchObject({ count: 25, evidence: { distinctEmails: 25, minDistinctEmails: 10 } });
      expect(match!.evidence.sampleEmails).toHaveLength(20);
    });

    it("target needs three distinct known IPs", async () => {
      await seed(failedLogins(30, (i) => ({ ip: ["192.0.2.1", "192.0.2.2", null][i % 3] })));
      expect(await run("login_guessing_target")).toEqual([]);
      await seed(failedLogins(1, () => ({ ip: "192.0.2.3" })));
      expect(await run("login_guessing_target")).toMatchObject([{ count: 31, evidence: { distinctIps: 3 } }]);
    });

    it("pair reports one match per IP: the largest count, and only the emails that qualify", async () => {
      await seed([
        ...failedLogins(20, () => ({ identifier: "a@example.com" })),
        ...failedLogins(23, () => ({ identifier: "b@example.com" })),
        ...failedLogins(19, () => ({ identifier: "c@example.com" })),
      ]);
      const matches = await run("login_guessing_pair");
      expect(matches).toMatchObject([{ subjectValue: IP, count: 23 }]);
      expect(matches[0]!.evidence.sampleEmails).toEqual(["b@example.com", "a@example.com"]);
    });
  });

  it("token_replay ignores a revoked token, a row with no reason and a row with no account", async () => {
    const reuse = (over: Partial<Row>): Row => ({ eventType: "token_reuse_detected", outcome: "failure", ip: IP, profileId: someone, ...over });
    await seed([reuse({ detail: { reason: "revoked" } }), reuse({}), reuse({ profileId: null, detail: { reason: "rotated" } })]);
    expect(await run("token_replay")).toEqual([]);
  });

  describe("takeover_hint", () => {
    const home: Row = { eventType: "token_refresh", profileId: someone, ip: HOME_IP, ago: 5000 };
    const signIn: Row = { eventType: "login", profileId: someone, ip: NEW_IP, ago: 20 };
    const change: Row = { eventType: "password_change", profileId: someone, ip: NEW_IP, ago: 10 };

    it.each(["login", "oauth_login", "external_login"] as const)("counts %s as a sign-in", async (eventType) => {
      await seed([home, { ...signIn, eventType }, change]);
      expect(await run("takeover_hint")).toMatchObject([{ subjectValue: someone, evidence: { sampleIps: [NEW_IP] } }]);
    });

    it("matches a staff account too: a compromised admin matters most", async () => {
      const { id } = await createUser(projectId);
      await getDb().insert(projectRoles).values({ projectId, profileId: id, role: "owner" });
      await seed([home, signIn, change].map((r) => ({ ...r, profileId: id })));
      expect(await run("takeover_hint")).toMatchObject([{ subjectValue: id }]);
    });

    it("skips an account with no earlier IP-bearing event", async () => {
      await seed([{ ...home, ip: null }, signIn, change]);
      expect(await run("takeover_hint")).toEqual([]);
    });

    it("does not match when the account was seen on that IP before", async () => {
      await seed([home, { ...home, ip: NEW_IP, ago: 3000 }, signIn, change]);
      expect(await run("takeover_hint")).toEqual([]);
    });

    it("does not match when the password change comes before the sign-in", async () => {
      await seed([home, signIn, { ...change, ago: 30 }]);
      expect(await run("takeover_hint")).toEqual([]);
    });

    it("does not match a failed sign-in, a failed change, a sign-in with no IP or another account's change", async () => {
      await seed([home, { ...signIn, outcome: "failure" }, change]);
      expect(await run("takeover_hint")).toEqual([]);
      const second = randomUUID();
      const as = (r: Row): Row => ({ ...r, profileId: second });
      await seed([as(home), as({ ...signIn, ip: null }), as(change)]);
      const third = randomUUID();
      await seed([{ ...home, profileId: third }, { ...signIn, profileId: third }, { ...change, profileId: third, outcome: "failure" }]);
      expect(await run("takeover_hint")).toEqual([]);
    });

    it("does not take linking a provider for a sign-in", async () => {
      await seed([home, { ...signIn, eventType: "oauth_login", detail: { provider: "google", flow: "link" } }, change]);
      expect(await run("takeover_hint")).toEqual([]);
    });

    it.each([{ flow: "signin" }, {}])("counts an oauth_login with detail %j", async (detail) => {
      await seed([home, { ...signIn, eventType: "oauth_login", detail }, change]);
      expect(await run("takeover_hint")).toHaveLength(1);
    });

    it("needs the change inside the window; the sign-in may be older, and the evidence says how far back", async () => {
      await seed([home, { ...signIn, ago: 70 }, { ...change, ago: 60 }]);
      expect(await run("takeover_hint")).toEqual([]);
      await seed([{ ...change, ago: 59 }]);
      expect(await run("takeover_hint")).toMatchObject([
        { count: 1, evidence: { signInsSince: "2026-12-10T10:00:00.000Z", windowStart: "2026-12-10T11:00:00.000Z" } },
      ]);
    });

    it("matches a change exactly the window length after the sign-in", async () => {
      await seed([home, { ...signIn, ago: 70 }, change]);
      expect(await run("takeover_hint")).toHaveLength(1);
    });

    it("does not match when the change comes more than the window after the sign-in", async () => {
      await seed([home, { ...signIn, ago: 71 }, change]);
      expect(await run("takeover_hint")).toEqual([]);
    });
  });

  it.each(cases.filter((c) => c.key === "takeover_hint" || c.key === "reset_new_network"))(
    "$key: the same account id and IP in another project do not make the IP known", async ({ key, below, extra }) => {
      await seed([{ eventType: "login", profileId: someone, ip: NEW_IP, ago: 4000 }], otherProjectId);
      await seed([...below, extra]);
      expect(await run(key)).toHaveLength(1);
    });

  // A proxy chain that breaks records everyone with the proxy's own address.
  describe.each([
    ["takeover_hint", [{ eventType: "login", ago: 20 }, { eventType: "password_change", ago: 10 }]],
    ["reset_new_network", [{ eventType: "password_reset_complete", ago: 10 }]],
  ] as const)("%s and private addresses", (key, events) => {
    const from = (ip: string) => events.map((e): Row => ({ ...e, profileId: someone, ip }));
    const earlier = (ip: string): Row => ({ eventType: "login", profileId: someone, ip, ago: 5000 });

    it.each(["10.0.0.5", "::ffff:10.0.0.5", "127.0.0.1", "169.254.1.1", "100.64.0.1", "fd00::1"])(
      "%s is never a new network", async (ip) => {
        await seed([earlier(HOME_IP), ...from(ip)]);
        expect(await run(key)).toEqual([]);
      });

    it("still matches a new public network after earlier records from both kinds", async () => {
      await seed([earlier(HOME_IP), earlier("10.0.0.5"), ...from(NEW_IP)]);
      expect(await run(key)).toMatchObject([{ subjectValue: someone, count: 1, evidence: { sampleIps: [NEW_IP] } }]);
    });

    it("does not take earlier records from private addresses only for a history", async () => {
      await seed([earlier("10.0.0.5"), ...from(NEW_IP)]);
      expect(await run(key)).toEqual([]);
    });
  });

  describe("reset_new_network", () => {
    const reset: Row = { eventType: "password_reset_complete", profileId: someone, ip: NEW_IP };

    it("does not match a known IP", async () => {
      await seed([
        { eventType: "login", profileId: someone, ip: HOME_IP, ago: 5000 },
        { eventType: "login", profileId: someone, ip: NEW_IP, ago: 4000 }, reset,
      ]);
      expect(await run("reset_new_network")).toEqual([]);
    });

    it("skips an account with no earlier IP-bearing event, a reset with no account and one with no IP", async () => {
      await seed([
        { eventType: "login", profileId: someone, ip: null, ago: 5000 }, reset,
        { ...reset, profileId: null },
      ]);
      expect(await run("reset_new_network")).toEqual([]);
      const second = randomUUID();
      await seed([{ eventType: "login", profileId: second, ip: HOME_IP, ago: 5000 }, { ...reset, profileId: second, ip: null }]);
      expect(await run("reset_new_network")).toEqual([]);
    });

    it("does not take another project's or another account's history for this account's", async () => {
      await seed([{ eventType: "login", profileId: someone, ip: HOME_IP, ago: 5000 }], otherProjectId);
      await seed([{ eventType: "login", profileId: randomUUID(), ip: HOME_IP, ago: 5000 }, reset]);
      expect(await run("reset_new_network")).toEqual([]);
    });
  });
});
