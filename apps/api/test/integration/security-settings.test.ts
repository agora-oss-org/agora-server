// GET/PATCH /settings/security: who may read and change the security-detection config, what is stored,
// and that the alert target's URL, secret and token are write-only.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { projects } from "../../src/db/schema/index.js";
import { getSecurityConfig } from "../../src/lib/security-config.js";

describe("security detection settings", () => {
  let projectId: string;
  let B: string;
  const tok: Record<"member" | "steward" | "admin" | "owner" | "readonlyOwner" | "operator", string> = {} as never;

  beforeAll(async () => {
    projectId = await createProject();
    B = base(projectId);
    const u = async () => (await createUser(projectId)).id;
    tok.member = (await createUser(projectId)).token;
    tok.steward = await signToken(await u(), "visitor", false, true, false, false, projectId);
    tok.admin = await signToken(await u(), "visitor", false, false, false, true, projectId);
    tok.owner = await signToken(await u(), "visitor", false, false, true, false, projectId);
    tok.readonlyOwner = await signToken(await u(), "visitor", false, false, true, false, projectId, true);
    tok.operator = await signToken(await u(), "visitor", true, false, false, false, projectId);
  });

  afterAll(async () => {
    await deleteProject(projectId);
  });

  const get = (token?: string) => api("GET", `${B}/settings/security`, { token });
  const patch = (token: string | undefined, body: unknown) => api("PATCH", `${B}/settings/security`, { token, body });
  const stored = async () => {
    const [row] = await getDb().select({ c: projects.securityConfig }).from(projects).where(eq(projects.id, projectId));
    return row!.c as Record<string, any>;
  };

  it("requires authentication", async () => {
    expect((await get()).status).toBe(401);
    expect((await patch(undefined, {})).status).toBe(401);
  });

  it.each(["member", "steward", "readonlyOwner"] as const)("refuses %s on GET and PATCH, writing nothing", async (who) => {
    const read = await get(tok[who]);
    expect(read.status).toBe(403);
    expect(read.body).not.toHaveProperty("rules");
    const write = await patch(tok[who], { countExternalSignups: false });
    expect(write.status).toBe(403);
    if (who === "readonlyOwner") {
      expect(read.body.code).toBe("security/ledger-denied");
      expect(write.body.code).toBe("security/ledger-denied");
    }
    expect(await stored()).toEqual({});
  });

  it("lets a non-owner admin GET the defaults but not PATCH", async () => {
    const read = await get(tok.admin);
    expect(read.status).toBe(200);
    expect(read.body.rules.signup_flood_ip).toEqual({ enabled: true, severity: "high", threshold: 5, windowMinutes: 60 });
    expect(read.body.alert).toEqual({ format: "generic", configured: false, host: null, secretSet: false, tokenSet: false });
    const write = await patch(tok.admin, { countExternalSignups: false });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe("roles/owner-only");
    expect(await stored()).toEqual({});
  });

  it("saves an owner's change, merging into what is stored, and the next read reflects it", async () => {
    expect((await getSecurityConfig(projectId)).alertCooldownMinutes).toBe(30); // primes the cache
    const first = await patch(tok.owner, { rules: { token_replay: { enabled: false } }, alertCooldownMinutes: 2 });
    expect(first.status).toBe(200);
    expect(first.body.alertCooldownMinutes).toBe(5); // clamped on read
    const second = await patch(tok.owner, { rules: { token_replay: { severity: "low" } }, publicMailDomains: ["Corp.Example"] });
    expect(second.status).toBe(200);
    const read = await get(tok.admin);
    expect(read.body.rules.token_replay).toEqual({ enabled: false, severity: "low", windowMinutes: 60 });
    expect(read.body.publicMailDomains).toEqual(["corp.example"]);
    expect((await getSecurityConfig(projectId)).alertCooldownMinutes).toBe(5); // cache invalidated
  });

  it("lets an operator save", async () => {
    expect((await patch(tok.operator, { countExternalSignups: false })).status).toBe(200);
  });

  it.each([
    [{ nope: true }, "nope"],
    [{ rules: { nope: {} } }, "rules.nope"],
    [{ rules: { token_replay: { nope: 1 } } }, "rules.token_replay.nope"],
  ])("rejects unknown keys %j", async (body, field) => {
    const before = await stored();
    const res = await patch(tok.owner, body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "security/invalid-config", field });
    expect(await stored()).toEqual(before);
  });

  it("rejects a body that is not JSON", async () => {
    const res = await api("PATCH", `${B}/settings/security`, { token: tok.owner });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("security/invalid-config");
  });

  it.each(["http://127.0.0.1:9/hook", "http://10.0.0.8/hook", "ftp://203.0.113.10/hook"])(
    "refuses the alert target %s and stores nothing", async (url) => {
      const before = await stored();
      const res = await patch(tok.owner, { alert: { url, secret: "s3cret-value" } });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "security/alert-target-refused", field: "alert.url" });
      expect(await stored()).toEqual(before);
    });

  it("requires a secret for a generic target", async () => {
    const res = await patch(tok.owner, { alert: { url: "https://203.0.113.10/hook" } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "security/invalid-config", field: "alert.secret" });
  });

  it("stores the target but never returns the URL, secret or token", async () => {
    const res = await patch(tok.owner, {
      alert: { url: "https://203.0.113.10/hook/PATHCRED", secret: "SECRETVAL", token: "TOKENVAL" },
    });
    expect(res.status).toBe(200);
    expect(res.body.alert).toEqual({ format: "generic", configured: true, host: "203.0.113.10", secretSet: true, tokenSet: true });
    for (const r of [res, await get(tok.admin)]) {
      const json = JSON.stringify(r.body);
      for (const s of ["PATHCRED", "SECRETVAL", "TOKENVAL"]) expect(json).not.toContain(s);
    }
    expect((await stored()).alert).toMatchObject({ secret: "SECRETVAL", token: "TOKENVAL" });
  });

  it("will not clear the secret while a generic URL remains", async () => {
    const res = await patch(tok.owner, { alert: { secret: null } });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe("alert.secret");
    expect((await stored()).alert.secret).toBe("SECRETVAL");
  });

  it("clears URL, secret and token with null", async () => {
    const res = await patch(tok.owner, { alert: { url: null, secret: null, token: null } });
    expect(res.status).toBe(200);
    expect(res.body.alert).toEqual({ format: "generic", configured: false, host: null, secretSet: false, tokenSet: false });
    expect((await stored()).alert).toEqual({});
  });

  it.each([
    [{ secret: "a\u0000b" }, "alert.secret"],
    [{ token: "a\u0000b" }, "alert.token"],
    [{ url: "https://203.0.113.10/\u0000" }, "alert.url"],
  ])("rejects control characters %j and stores nothing", async (alert, field) => {
    const before = await stored();
    const res = await patch(tok.owner, { alert: { url: "https://203.0.113.10/hook", secret: "fine", ...alert } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "security/invalid-config", field });
    expect(await stored()).toEqual(before);
  });

  describe("changing the alert destination", () => {
    const A = "https://203.0.113.10/hook";
    const B_HOST = "https://203.0.113.20/hook";
    const reset = async (format = "generic") => {
      const res = await patch(tok.owner, { alert: { format, url: A, secret: "old-sec", token: "old-tok" } });
      expect(res.status).toBe(200);
    };

    it("asks for a new secret when a generic URL moves to another host, then drops the old token", async () => {
      await reset();
      const refused = await patch(tok.owner, { alert: { url: B_HOST } });
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ code: "security/invalid-config", field: "alert.secret" });
      expect((await stored()).alert).toMatchObject({ url: A, secret: "old-sec" });
      const ok = await patch(tok.owner, { alert: { url: B_HOST, secret: "new-sec" } });
      expect(ok.status).toBe(200);
      expect(ok.body.alert).toMatchObject({ secretSet: true, tokenSet: false });
      expect((await stored()).alert).toEqual({ format: "generic", url: B_HOST, secret: "new-sec" });
    });

    it("drops the ntfy token on a host change and on a scheme downgrade", async () => {
      for (const url of [B_HOST, "http://203.0.113.10/hook"]) {
        await reset("ntfy");
        const res = await patch(tok.owner, { alert: { url } });
        expect(res.status).toBe(200);
        expect(res.body.alert).toMatchObject({ secretSet: false, tokenSet: false });
        expect((await stored()).alert).toEqual({ format: "ntfy", url });
      }
    });

    it("cannot be bypassed by clearing the URL and setting it in a second request", async () => {
      await reset("ntfy");
      expect((await patch(tok.owner, { alert: { url: null } })).status).toBe(200);
      const res = await patch(tok.owner, { alert: { url: B_HOST } });
      expect(res.body.alert).toMatchObject({ secretSet: false, tokenSet: false });
    });

    it("keeps the credentials on a path change within the same origin", async () => {
      await reset();
      const res = await patch(tok.owner, { alert: { url: "https://203.0.113.10/other" } });
      expect(res.status).toBe(200);
      expect((await stored()).alert).toMatchObject({ secret: "old-sec", token: "old-tok" });
    });

    it("keeps the values supplied along with the new URL", async () => {
      await reset("ntfy");
      await patch(tok.owner, { alert: { url: B_HOST, secret: "new-sec", token: "new-tok" } });
      expect((await stored()).alert).toEqual({ format: "ntfy", url: B_HOST, secret: "new-sec", token: "new-tok" });
    });
  });
});
