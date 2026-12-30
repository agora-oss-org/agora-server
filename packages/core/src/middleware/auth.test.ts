// The `pid` access-token claim → c.var.auth.projectId (hosting-enablement spec §3, connections
// row), via optionalAuth; and the ledger-only profile id left by a suspension rejection. The
// suspension lookup is mocked, so the test stays Redis/DB-free. ACCESS_TOKEN_SECRET comes from vitest.config.ts dummies.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SignJWT } from "jose";
import type { AuthContext } from "../http/context.js";
import type { Variables } from "../http/context.js";
import { env } from "../lib/env.js";
import { ApiError } from "../http/errors.js";

const hasActiveSuspension = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>());
vi.mock("../lib/suspensions.js", () => ({ hasActiveSuspension }));

import { authWall, optionalAuth, requireAuth, tokenIsForProject } from "./auth.js";

const secret = new TextEncoder().encode(env.ACCESS_TOKEN_SECRET);

const USER = "00000000-0000-0000-0000-000000000001";

async function token(claims: Record<string, unknown>, key = secret) {
  return new SignJWT({ role: "visitor", ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(USER)
    .setExpirationTime("5m")
    .sign(key);
}

async function authFor(claims: Record<string, unknown>): Promise<AuthContext | null> {
  let seen: AuthContext | null = null;
  const app = new Hono<{ Variables: Variables }>().get("/probe", optionalAuth, (c) => {
    seen = c.var.auth;
    return c.json({ ok: true });
  });
  await app.request("/probe", { headers: { authorization: `Bearer ${await token(claims)}` } });
  return seen;
}

describe("auth verify × pid claim", () => {
  it("surfaces the pid claim as auth.projectId", async () => {
    const auth = await authFor({ pid: "11111111-1111-1111-1111-111111111111" });
    expect(auth?.projectId).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("is null on a pre-pid token (backward compatible)", async () => {
    const auth = await authFor({});
    expect(auth?.projectId).toBeNull();
  });

  it("ignores a non-string pid", async () => {
    const auth = await authFor({ pid: 42 });
    expect(auth?.projectId).toBeNull();
  });
});

describe("tokenIsForProject", () => {
  const PROJECT = "11111111-1111-1111-1111-111111111111";
  it("refuses only a token minted for another project", () => {
    expect(tokenIsForProject(PROJECT, PROJECT)).toBe(true);
    expect(tokenIsForProject("22222222-2222-2222-2222-222222222222", PROJECT)).toBe(false);
  });
  it("lets a token with no usable pid claim pass", () => {
    for (const pid of [null, undefined, "", 42]) expect(tokenIsForProject(pid, PROJECT)).toBe(true);
  });
});

describe.each([["requireAuth", requireAuth], ["authWall", authWall]])("%s × ledgerProfileId", (_name, gate) => {
  const PROJECT = "11111111-1111-1111-1111-111111111111";
  const OTHER = "22222222-2222-2222-2222-222222222222";

  beforeEach(() => {
    hasActiveSuspension.mockReset().mockResolvedValue(false);
  });

  async function probe(bearer: string) {
    let vars: Partial<Variables> = {};
    let handled = false;
    const app = new Hono<{ Variables: Variables }>();
    app.onError((err, c) => {
      const e = err as ApiError;
      return c.json({ code: e.code }, e.status as 401);
    });
    app.use("*", async (c, next) => {
      c.set("projectId", PROJECT);
      await next();
      vars = { auth: c.var.auth, ledgerProfileId: c.var.ledgerProfileId };
    });
    app.get("/v7/:projectId/entities", gate, (c) => {
      handled = true;
      return c.json({ ok: true });
    });
    const res = await app.request(`/v7/${PROJECT}/entities`, { headers: { authorization: `Bearer ${bearer}` } });
    return { status: res.status, body: await res.json(), handled, ...vars };
  }

  it.each([["bound to this project", { pid: PROJECT }], ["with no pid claim", {}]])(
    "names a suspended account, token %s, without authenticating it", async (_case, claims) => {
      hasActiveSuspension.mockResolvedValue(true);
      const r = await probe(await token(claims));
      expect(r).toMatchObject({ status: 403, body: { code: "auth/suspended" }, handled: false, ledgerProfileId: USER });
      expect(r.auth ?? null).toBeNull();
    },
  );

  it("does not name a suspended account from another project", async () => {
    hasActiveSuspension.mockResolvedValue(true);
    const r = await probe(await token({ pid: OTHER }));
    expect(r).toMatchObject({ status: 403, body: { code: "auth/suspended" }, handled: false });
    expect(r.ledgerProfileId).toBeUndefined();
  });

  it("stays unset for a garbage or wrongly signed token", async () => {
    hasActiveSuspension.mockResolvedValue(true);
    const forged = await token({}, new TextEncoder().encode("another-secret-another-secret-another"));
    for (const bearer of ["garbage", forged]) {
      const r = await probe(bearer);
      expect(r).toMatchObject({ status: 401, handled: false });
      expect(r.ledgerProfileId).toBeUndefined();
    }
  });

  it("stays unset for an account in good standing", async () => {
    const r = await probe(await token({ pid: PROJECT }));
    expect(r).toMatchObject({ status: 200, handled: true, auth: { userId: USER } });
    expect(r.ledgerProfileId).toBeUndefined();
  });
});

describe("authWall × ledgerProfileId", () => {
  it("stays unset when the token is for a different project", async () => {
    hasActiveSuspension.mockReset().mockResolvedValue(false);
    let seen: string | undefined;
    const app = new Hono<{ Variables: Variables }>();
    app.onError((err, c) => c.json({}, (err as ApiError).status as 401));
    app.use("*", async (c, next) => {
      c.set("projectId", "11111111-1111-1111-1111-111111111111");
      await next();
      seen = c.var.ledgerProfileId;
    });
    app.get("*", authWall, (c) => c.json({ ok: true }));
    const bearer = await token({ pid: "22222222-2222-2222-2222-222222222222" });
    const res = await app.request("/v7/x/entities", { headers: { authorization: `Bearer ${bearer}` } });
    expect(res.status).toBe(401);
    expect(seen).toBeUndefined();
  });
});
