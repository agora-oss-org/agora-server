// countActivity: which requests are counted, and under which project / account / IP.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { resetDbResolver, setDbResolver, type Db } from "../db/index.js";
import type { AuthContext, Variables } from "../http/context.js";
import { logger } from "../lib/logger.js";

// Spied, not replaced: the real recorder still runs, so bucket counts are observable.
vi.mock("../lib/security-activity.js", async (original) => {
  const actual = await original<typeof import("../lib/security-activity.js")>();
  return { ...actual, recordActivity: vi.fn(actual.recordActivity) };
});

import * as activity from "../lib/security-activity.js";
import { countActivity } from "./security-activity.js";

const recordActivity = vi.mocked(activity.recordActivity);
const P1 = "11111111-1111-1111-1111-111111111111";
const P2 = "22222222-2222-2222-2222-222222222222";
const USER = "33333333-3333-3333-3333-333333333333";
const auth = { userId: USER, projectId: P2 } as AuthContext;

function app(vars: Partial<Variables> = {}) {
  const a = new Hono<{ Variables: Variables }>();
  a.onError((_err, c) => c.json({ error: "boom" }, 500));
  a.use("/v7/*", countActivity());
  a.all("/v7/*", (c) => {
    if (vars.projectId) c.set("projectId", vars.projectId);
    if (vars.auth) c.set("auth", vars.auth);
    if (vars.ledgerProfileId) {
      c.set("ledgerProfileId", vars.ledgerProfileId);
      return c.body(null, 403);
    }
    if (c.req.header("x-test-limited")) return c.body(null, 429);
    if (c.req.path.endsWith("/throw")) throw new Error("boom");
    return c.body(null, 200);
  });
  return a;
}

/** Flush to a stub; the first bucket's requests, denied, not_found, rate_limited, errors. */
async function flushedCounters() {
  const execute = vi.fn<(query: SQL) => Promise<unknown>>().mockResolvedValue([]);
  setDbResolver(async () => ({ execute }) as unknown as Db);
  try {
    await activity.flushSecurityActivity();
  } finally {
    resetDbResolver();
  }
  return new PgDialect().sqlToQuery(execute.mock.calls[0]![0]).params.slice(6);
}

beforeEach(() => {
  recordActivity.mockReset();
  activity._resetSecurityActivity();
});
afterEach(() => {
  activity._resetSecurityActivity();
});

describe("countActivity", () => {
  it("records the resolved project, account, IP, class and status", async () => {
    await app({ projectId: P1, auth: { ...auth, projectId: P1 } }).request(`/v7/${P1}/entities`, {
      headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.9" },
    });
    expect(recordActivity.mock.calls).toEqual([[{
      projectId: P1, profileId: USER, ip: "203.0.113.9", routeClass: "entities", isWrite: false, status: 200,
    }]]);
  });

  it("counts another project's token without naming its account", async () => {
    await app({ projectId: P1, auth }).request(`/v7/${P1}/auth/sign-in`);
    expect(recordActivity.mock.calls).toEqual([[expect.objectContaining({ projectId: P1, profileId: null })]]);
  });

  it("names the account when the token carries no project", async () => {
    await app({ projectId: P1, auth: { ...auth, projectId: null } }).request(`/v7/${P1}/entities`);
    expect(recordActivity.mock.calls).toEqual([[expect.objectContaining({ projectId: P1, profileId: USER })]]);
  });

  it("never records a client-chosen X-Real-IP", async () => {
    await app({ projectId: P1 }).request(`/v7/${P1}/entities`, { headers: { "x-real-ip": "203.0.113.9" } });
    expect(recordActivity.mock.calls).toEqual([[expect.objectContaining({ ip: null })]]);
  });

  it("counts a suspended account's rejected request under that account", async () => {
    await app({ projectId: P1, ledgerProfileId: USER }).request(`/v7/${P1}/entities`);
    expect(recordActivity.mock.calls).toEqual([[expect.objectContaining({ profileId: USER, status: 403 })]]);
    expect(await flushedCounters()).toEqual([1, 1, 0, 0, 0]);
  });

  it("uses the token's project on a root-mounted route", async () => {
    await app({ auth }).request("/v7/connections");
    expect(recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: P2, profileId: USER, routeClass: "connections" }),
    );
  });

  it("falls back to a known project in the path, anonymous and without an IP", async () => {
    activity.noteKnownProject(P1);
    await app().request(`/v7/${P1}/auth/sign-in`, { method: "POST", headers: { "x-forwarded-for": "junk" } });
    expect(recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: P1, profileId: null, ip: null, isWrite: true }),
    );
  });

  it("does not count a request with no project", async () => {
    await app().request("/v7/connections");
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it.each([["GET", false], ["HEAD", false], ["POST", true], ["PATCH", true], ["DELETE", true]])(
    "%s → isWrite %s", async (method, isWrite) => {
      await app({ projectId: P1 }).request(`/v7/${P1}/entities`, { method });
      expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ isWrite }));
    },
  );

  it("skips OPTIONS", async () => {
    await app({ projectId: P1 }).request(`/v7/${P1}/entities`, { method: "OPTIONS" });
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it("counts a handler that throws, with the error response's status", async () => {
    await app({ projectId: P1 }).request(`/v7/${P1}/entities/throw`);
    expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 500 }));
  });

  it("never fails the request when recording throws", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    recordActivity.mockImplementation(() => { throw new Error("ledger bug"); });
    const res = await app({ projectId: P1 }).request(`/v7/${P1}/entities`);
    expect(res.status).toBe(200);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

describe("a project id that comes only from the path", () => {
  const limited = (projectId: string) =>
    app().request(`/v7/${projectId}/entities`, { headers: { "x-test-limited": "1" } });

  it("is not counted when this process never resolved it", async () => {
    expect((await limited(P1)).status).toBe(429);
    expect(activity._activityBucketCount()).toBe(0);
  });

  it("is counted as rate_limited once a request has resolved it", async () => {
    await app({ projectId: P1 }).request(`/v7/${P1}/entities`);
    recordActivity.mockClear();
    await limited(P1);
    expect(recordActivity.mock.calls).toEqual([[expect.objectContaining({ projectId: P1, status: 429 })]]);
    // Same key as the resolved (anonymous) request, so it joins that bucket; the flush carries the 429.
    expect(activity._activityBucketCount()).toBe(1);
    expect(await flushedCounters()).toEqual([2, 0, 0, 1, 0]);
  });

  it("cannot fill the bucket map with made-up ids", async () => {
    for (let i = 0; i < 200; i++) await limited(randomUUID());
    expect(activity._activityBucketCount()).toBe(0);
  });

  it("is not made known by the token's project alone", async () => {
    await app({ auth }).request("/v7/connections");
    expect(activity.isKnownProject(P2)).toBe(false);
  });
});
