// Integration: the signal-ledger read API. The ledger holds IPs, user agents and attempted sign-in
// emails, so the negative cases are the point: only this project's admins, never the settings-read-only
// (public demo) principal, never another project's rows, never via a member-facing read.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { mintSession } from "../../src/lib/tokens.js";
import { getDb } from "../../src/db/index.js";
import { securityActivityHourly, securityEvents } from "../../src/db/schema/index.js";

const ENDPOINTS = ["/admin/security/events", "/admin/security/activity"] as const;
const USER_IP = "198.51.100.77";
const USER_IDENTIFIER = "ledger-only-identifier@example.com";
const FAILED_IDENTIFIER = "nobody@example.com";
const FOREIGN_IP = "192.0.2.200";

const T1 = new Date("2026-12-01T10:00:00Z");
const T2 = new Date("2026-12-02T10:00:00Z");
const T3 = new Date("2026-12-03T10:00:00Z");

describe("security ledger read API", () => {
  let projectId: string;
  let otherProjectId: string;
  let B: string;
  let member: { id: string; token: string };
  let subject: { id: string; token: string };
  let adminToken: string;
  let ownerToken: string;
  let demoOwnerToken: string;

  const events = (query = "", token = adminToken) => api("GET", `${B}/admin/security/events${query}`, { token });
  const activity = (query = "", token = adminToken) => api("GET", `${B}/admin/security/activity${query}`, { token });
  const types = (res: { body: any }) => res.body.data.map((e: any) => `${e.type}:${e.outcome}`);
  const classes = (res: { body: any }) => res.body.data.map((a: any) => a.routeClass);

  beforeAll(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
    B = base(projectId);
    member = await createUser(projectId);
    subject = await createUser(projectId);
    const { id } = await createUser(projectId);
    adminToken = await signToken(id, "visitor", false, false, false, true, projectId);
    ownerToken = await signToken(id, "visitor", false, false, true, false, projectId);
    demoOwnerToken = await signToken(id, "visitor", false, false, true, false, projectId, true);

    const row = { projectId, service: "api" as const };
    await getDb().insert(securityEvents).values([
      { ...row, occurredAt: T1, eventType: "signup", outcome: "success", profileId: subject.id, ip: USER_IP },
      {
        ...row, occurredAt: T3, eventType: "login", outcome: "failure", ip: "203.0.113.9", userAgent: "<b>agent</b>",
        identifier: FAILED_IDENTIFIER, detail: { reason: "invalid-credentials" },
      },
      { ...row, occurredAt: T2, eventType: "login", outcome: "success", profileId: subject.id, ip: USER_IP, identifier: USER_IDENTIFIER },
      { projectId: otherProjectId, service: "api", occurredAt: T3, eventType: "logout", outcome: "success", ip: FOREIGN_IP },
    ]);
    const bucket = { projectId, isWrite: false, requests: 1 };
    await getDb().insert(securityActivityHourly).values([
      { ...bucket, hour: T1, profileId: subject.id, ip: USER_IP, routeClass: "users" },
      { ...bucket, hour: T3, ip: "203.0.113.9", routeClass: "auth", isWrite: true, requests: 7, denied: 5 },
      { ...bucket, hour: T2, profileId: subject.id, ip: USER_IP, routeClass: "entities" },
      { ...bucket, projectId: otherProjectId, hour: T3, ip: FOREIGN_IP, routeClass: "chat" },
    ]);
  });

  afterAll(async () => {
    if (projectId) await deleteProject(projectId);
    if (otherProjectId) await deleteProject(otherProjectId);
  });

  describe("listing", () => {
    it("lists this project's events newest first, in the standard envelope", async () => {
      const res = await events();
      expect(res.status).toBe(200);
      expect(types(res)).toEqual(["login:failure", "login:success", "signup:success"]);
      expect(res.body.pagination).toEqual({ page: 1, pageSize: 20, totalPages: 1, totalItems: 3, hasMore: false });
      expect(res.body.data[0]).toEqual({
        id: expect.any(String), occurredAt: T3.toISOString(), type: "login", outcome: "failure", profileId: null,
        ip: "203.0.113.9", userAgent: "<b>agent</b>", deviceId: null, identifier: FAILED_IDENTIFIER,
        service: "api", detail: { reason: "invalid-credentials" },
      });
    });

    it("lists this project's activity newest first, in the standard envelope", async () => {
      const res = await activity();
      expect(res.status).toBe(200);
      expect(classes(res)).toEqual(["auth", "entities", "users"]);
      expect(res.body.pagination).toMatchObject({ totalItems: 3 });
      expect(res.body.data[0]).toEqual({
        hour: T3.toISOString(), profileId: null, ip: "203.0.113.9", routeClass: "auth", isWrite: true,
        requests: 7, denied: 5, notFound: 0, rateLimited: 0, errors: 0,
      });
    });

    it("paginates", async () => {
      const res = await events("?limit=1&page=2");
      expect(types(res)).toEqual(["login:success"]);
      expect(res.body.pagination).toEqual({ page: 2, pageSize: 1, totalPages: 3, totalItems: 3, hasMore: true });
      expect(classes(await activity("?limit=1&page=2"))).toEqual(["entities"]);
    });

    it("lets a project owner read both", async () => {
      expect((await events("", ownerToken)).status).toBe(200);
      expect((await activity("", ownerToken)).status).toBe(200);
    });
  });

  describe("filters", () => {
    it("narrows events", async () => {
      expect(types(await events("?type=login&outcome=failure"))).toEqual(["login:failure"]);
      expect(types(await events("?type=login"))).toEqual(["login:failure", "login:success"]);
      expect(types(await events("?ip=203.0.113.9"))).toEqual(["login:failure"]);
      expect(types(await events(`?profileId=${subject.id}`))).toEqual(["login:success", "signup:success"]);
      expect(types(await events(`?identifier=${encodeURIComponent(` ${USER_IDENTIFIER.toUpperCase()} `)}`))).toEqual(["login:success"]);
      expect(types(await events("?identifier=ledger-only"))).toEqual([]); // exact match, not a prefix search
    });

    it("narrows activity", async () => {
      expect(classes(await activity("?routeClass=auth"))).toEqual(["auth"]);
      expect(classes(await activity(`?ip=${USER_IP}`))).toEqual(["entities", "users"]);
      expect(classes(await activity(`?profileId=${subject.id}`))).toEqual(["entities", "users"]);
    });

    it("treats since as inclusive and until as exclusive", async () => {
      const [t2, t3] = [T2.toISOString(), T3.toISOString()];
      expect(types(await events(`?since=${t2}`))).toEqual(["login:failure", "login:success"]);
      expect(types(await events(`?since=${t2}&until=${t3}`))).toEqual(["login:success"]);
      expect(classes(await activity(`?since=${t2}`))).toEqual(["auth", "entities"]);
      expect(classes(await activity(`?since=${t2}&until=${t3}`))).toEqual(["entities"]);
    });

    it("counts only the matching rows", async () => {
      expect((await events("?type=login")).body.pagination.totalItems).toBe(2);
      expect((await activity("?routeClass=auth")).body.pagination.totalItems).toBe(1);
    });
  });

  describe("access control", () => {
    it.each(ENDPOINTS)("GET %s → 401 unauthenticated", async (path) => {
      expect((await api("GET", `${B}${path}`)).status).toBe(401);
    });

    it.each(ENDPOINTS)("GET %s → 403 for a plain member", async (path) => {
      const res = await api("GET", `${B}${path}`, { token: member.token });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("roles/admin-only");
    });

    it.each(ENDPOINTS)("GET %s → 403 for a settings-read-only owner", async (path) => {
      const res = await api("GET", `${B}${path}`, { token: demoOwnerToken });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("security/ledger-denied");
      expect(res.body.data).toBeUndefined();
    });

    it("a settings-read-only owner cannot reach the ledger by granting admin to a second account", async () => {
      const second = await createUser(projectId);
      const session = await mintSession(projectId, second.id, "visitor");
      const grant = await api("POST", `${B}/roles`, { token: demoOwnerToken, body: { userId: second.id, role: "admin" } });
      expect(grant.status).toBe(403);
      expect(grant.body.code).toBe("settings/read-only");

      // Grants take effect at refresh, so check with a freshly rotated token.
      const rotated = await api("POST", `${B}/auth/request-new-access-token`, { body: { refreshToken: session.refreshToken } });
      expect(rotated.status).toBe(200);
      for (const path of ENDPOINTS) {
        const res = await api("GET", `${B}${path}`, { token: rotated.body.accessToken });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("roles/admin-only");
      }
    });

    it.each(ENDPOINTS)("GET %s → 401 for another project's admin", async (path) => {
      const res = await api("GET", `${base(otherProjectId)}${path}`, { token: adminToken });
      expect(res.status).toBe(401);
      expect(res.body.data).toBeUndefined();
    });

    it("never returns another project's rows, even when filtering for them", async () => {
      expect(JSON.stringify((await events()).body)).not.toContain(FOREIGN_IP);
      expect(JSON.stringify((await activity()).body)).not.toContain(FOREIGN_IP);
      expect((await events(`?ip=${FOREIGN_IP}`)).body).toMatchObject({ data: [], pagination: { totalItems: 0 } });
      expect((await activity(`?ip=${FOREIGN_IP}`)).body).toMatchObject({ data: [], pagination: { totalItems: 0 } });
    });

    it("a member-facing profile read carries no ledger values", async () => {
      // Anchor: the ledger does hold these values for this user.
      const ledger = JSON.stringify((await events()).body);
      expect(ledger).toContain(USER_IP);
      expect(ledger).toContain(USER_IDENTIFIER);

      const res = await api("GET", `${B}/users/${subject.id}`, { token: member.token });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(subject.id);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(USER_IP);
      expect(text).not.toContain(USER_IDENTIFIER);
    });
  });

  describe("ipRange", () => {
    let rangeProject: string;
    let token: string;
    const get = (path: string, query: string) => api("GET", `${base(rangeProject)}/admin/security/${path}?${query}`, { token });
    const ips = (res: { body: any }) => res.body.data.map((r: any) => r.ip).sort();
    const INSIDE = ["2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff"];
    const OUTSIDE = ["2001:db8:1:3::1", "198.51.100.5"];

    beforeAll(async () => {
      rangeProject = await createProject();
      const { id } = await createUser(rangeProject);
      token = await signToken(id, "visitor", false, false, false, true, rangeProject);
      const all = [...INSIDE, ...OUTSIDE, null];
      await getDb().insert(securityEvents).values(all.map((ip) => ({
        projectId: rangeProject, service: "api" as const, occurredAt: T1, eventType: "login" as const,
        outcome: "failure" as const, ip,
      })));
      await getDb().insert(securityActivityHourly).values(all.map((ip) => ({
        projectId: rangeProject, hour: T1, ip, routeClass: "auth", isWrite: true, requests: 1,
      })));
    });
    afterAll(async () => {
      if (rangeProject) await deleteProject(rangeProject);
    });

    it.each(["events", "activity"])("%s returns only rows inside an IPv6 /64", async (path) => {
      const res = await get(path, "ipRange=2001:db8:1:2::/64");
      expect(res.status).toBe(200);
      expect(ips(res)).toEqual(INSIDE);
      expect(res.body.pagination.totalItems).toBe(2);
    });

    it.each(["events", "activity"])("%s accepts an IPv4 range and combines it with other filters", async (path) => {
      expect(ips(await get(path, "ipRange=198.51.100.0/24"))).toEqual(["198.51.100.5"]);
      expect(ips(await get(path, "ipRange=198.51.100.5/32&ip=198.51.100.5"))).toEqual(["198.51.100.5"]);
      expect(ips(await get(path, "ipRange=2001:db8:1:2::/64&ip=2001:db8:1:3::1"))).toEqual([]);
    });

    it("never reaches another project's rows", async () => {
      expect((await events("?ipRange=0.0.0.0/0")).body.pagination.totalItems).toBe(3);
      expect(JSON.stringify((await events("?ipRange=192.0.2.0/24")).body.data)).toBe("[]");
    });
  });

  describe("invalid filters → 400, never 500", () => {
    const shared = [
      "ip=not-an-ip", "ip=fe80::1%25eth0", "profileId=x", "since=yesterday", "until=tomorrow", "since=0000-01-01T00:00:00Z",
      "ipRange=nonsense", "ipRange=198.51.100.0", "ipRange=198.51.100.77/24", "ipRange=198.51.100.0/33",
      "ipRange=2001:db8::1/64", "ipRange=2001:db8::/129", "ipRange=fe80::%25eth0/64",
      // A misspelt name must not return an unfiltered listing.
      "profileid=x", "iprange=10.0.0.0/8",
    ];
    it.each([...shared, "type=nonsense", "outcome=maybe", "identifier=a%00b"])("events ?%s", async (query) => {
      const res = await events(`?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "security/invalid-filter", field: query.split("=")[0] });
    });
    it.each([...shared, "routeClass=nonsense"])("activity ?%s", async (query) => {
      const res = await activity(`?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "security/invalid-filter", field: query.split("=")[0] });
    });
    it("still accepts page and limit", async () => {
      expect((await events("?page=1&limit=2")).status).toBe(200);
      expect((await activity("?page=1&limit=2")).status).toBe(200);
    });
    it("accepts unusual but valid addresses and timestamps", async () => {
      for (const ip of ["::", "::1.2.3.4", "64:ff9b::1.2.3.4", "1:2:3:4:5:6:7::", "::2:3:4:5:6:7:8"]) {
        expect((await events(`?ip=${ip}`)).status, ip).toBe(200);
      }
      for (const since of ["0001-01-01T00:00Z", "9999-12-31T23:59:59.999999999999Z"]) {
        expect((await events(`?since=${since}`)).status, since).toBe(200);
      }
    });
  });
});
