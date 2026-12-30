// countActivity: which requests are counted, and under which project / account / IP.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthContext, Variables } from "../http/context.js";
import { logger } from "../lib/logger.js";

const recordActivity = vi.hoisted(() => vi.fn());
vi.mock("../lib/security-activity.js", async (original) => ({
  ...(await original<typeof import("../lib/security-activity.js")>()),
  recordActivity,
}));

import { countActivity } from "./security-activity.js";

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
    if (c.req.path.endsWith("/throw")) throw new Error("boom");
    return c.body(null, 200);
  });
  return a;
}

beforeEach(() => {
  recordActivity.mockReset();
});

describe("countActivity", () => {
  it("records the resolved project, account, IP, class and status", async () => {
    await app({ projectId: P1, auth }).request(`/v7/${P1}/entities`, {
      headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.9" },
    });
    expect(recordActivity.mock.calls).toEqual([[{
      projectId: P1, profileId: USER, ip: "203.0.113.9", routeClass: "entities", isWrite: false, status: 200,
    }]]);
  });

  it("uses the token's project on a root-mounted route", async () => {
    await app({ auth }).request("/v7/connections");
    expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ projectId: P2, routeClass: "connections" }));
  });

  it("falls back to the path's project, anonymous and without an IP", async () => {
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
      await app().request(`/v7/${P1}/entities`, { method });
      expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ isWrite }));
    },
  );

  it("skips OPTIONS", async () => {
    await app().request(`/v7/${P1}/entities`, { method: "OPTIONS" });
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it("counts a handler that throws, with the error response's status", async () => {
    await app().request(`/v7/${P1}/entities/throw`);
    expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 500 }));
  });

  it("never fails the request when recording throws", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    recordActivity.mockImplementation(() => { throw new Error("ledger bug"); });
    const res = await app().request(`/v7/${P1}/entities`);
    expect(res.status).toBe(200);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});
