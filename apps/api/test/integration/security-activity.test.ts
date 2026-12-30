// Integration: every /v7 request is counted per account + IP + hour in `security_activity_hourly`,
// additively across flushes, including requests the rate limiter rejected.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { SignJWT } from "jose";
import {
  _activityBucketCount,
  _resetSecurityActivity,
  flushSecurityActivity,
  recordActivity,
} from "@agora/core/lib/security-activity";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { securityActivityHourly } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { _reset as resetRateLimits } from "../../src/lib/rate-limit.js";

const IP = "203.0.113.9";
const headers = { "x-forwarded-for": IP };

describe("security activity counters (integration)", () => {
  let projectId: string;
  let user: { id: string; token: string };
  const configuredMax = env.RATE_LIMIT_MAX;

  /** This project's counters for one kind of request, summed so an hour rollover mid-test can't split them. */
  async function totals(match: { isWrite: boolean; profileId: string | null }) {
    const rows = (await getDb()
      .select().from(securityActivityHourly).where(eq(securityActivityHourly.projectId, projectId)))
      .filter((r) => r.ip === IP && r.routeClass === "entities"
        && r.isWrite === match.isWrite && r.profileId === match.profileId);
    const sum = (key: "requests" | "denied" | "notFound" | "rateLimited" | "errors") =>
      rows.reduce((n, r) => n + r[key], 0);
    return {
      requests: sum("requests"), denied: sum("denied"), notFound: sum("notFound"),
      rateLimited: sum("rateLimited"), errors: sum("errors"),
    };
  }
  const list = () => api("GET", `${base(projectId)}/entities`, { token: user.token, headers });

  beforeAll(async () => {
    projectId = await createProject();
    user = await createUser(projectId);
  });
  beforeEach(() => {
    _resetSecurityActivity();
  });
  afterEach(() => {
    env.RATE_LIMIT_MAX = configuredMax;
    resetRateLimits();
  });
  afterAll(async () => {
    _resetSecurityActivity();
    await deleteProject(projectId);
  });

  it("counts reads and writes per account and IP, adding across flushes", async () => {
    for (let i = 0; i < 3; i++) expect((await list()).status).toBe(200);
    const created = await api("POST", `${base(projectId)}/entities`, {
      token: user.token, headers, body: { title: "counted" },
    });
    expect(created.status).toBe(201);
    await flushSecurityActivity();
    const clean = { denied: 0, notFound: 0, rateLimited: 0, errors: 0 };
    expect(await totals({ isWrite: false, profileId: user.id })).toEqual({ requests: 3, ...clean });
    expect(await totals({ isWrite: true, profileId: user.id })).toEqual({ requests: 1, ...clean });

    await list();
    await list();
    await flushSecurityActivity();
    expect(await totals({ isWrite: false, profileId: user.id })).toEqual({ requests: 5, ...clean });
  });

  it("counts a missing entity as not_found", async () => {
    const res = await api("GET", `${base(projectId)}/entities/${randomUUID()}`, { token: user.token, headers });
    expect(res.status).toBe(404);
    await flushSecurityActivity();
    expect((await totals({ isWrite: false, profileId: user.id })).notFound).toBe(1);
  });

  it("counts an over-limit request, which never reached auth, as rate_limited and anonymous", async () => {
    env.RATE_LIMIT_MAX = 1;
    expect((await list()).status).toBe(200);
    expect((await list()).status).toBe(429);
    await flushSecurityActivity();
    expect(await totals({ isWrite: false, profileId: null })).toMatchObject({ requests: 1, rateLimited: 1 });
  });

  it("counts a suspended account's blocked requests under that account", async () => {
    const suspended = await createUser(projectId);
    const operator = await createUser(projectId);
    const suspend = await api("POST", `${base(projectId)}/users/${suspended.id}/suspend`, {
      token: await signToken(operator.id, "visitor", true), body: { reason: "spam" },
    });
    expect(suspend.status).toBe(201);

    const res = await api("GET", `${base(projectId)}/entities`, { token: suspended.token, headers });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("auth/suspended");
    expect(res.body).not.toHaveProperty("data");
    await flushSecurityActivity();
    expect(await totals({ isWrite: false, profileId: suspended.id })).toMatchObject({ requests: 1, denied: 1 });
  });

  it("never takes an account id from a token it could not verify", async () => {
    const before = await totals({ isWrite: false, profileId: null });
    const target = await createUser(projectId);
    const forged = await new SignJWT({ role: "visitor", pid: projectId })
      .setProtectedHeader({ alg: "HS256" }).setSubject(target.id).setExpirationTime("1h")
      .sign(new TextEncoder().encode("not-the-server-secret-not-the-server-secret"));
    for (const token of ["garbage", forged]) {
      expect((await api("GET", `${base(projectId)}/entities`, { token, headers })).status).toBe(401);
    }
    await flushSecurityActivity();
    expect((await totals({ isWrite: false, profileId: null })).denied).toBe(before.denied + 2);
    expect((await totals({ isWrite: false, profileId: target.id })).requests).toBe(0);
  });

  it("drops a bucket for a project that does not exist", async () => {
    recordActivity({
      projectId: randomUUID(), profileId: null, ip: IP, routeClass: "entities", isWrite: false, status: 404,
    });
    await flushSecurityActivity();
    expect(_activityBucketCount()).toBe(0);
  });
});
