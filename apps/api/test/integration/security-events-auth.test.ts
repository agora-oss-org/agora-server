// Integration: every authentication path leaves its signal-ledger row (security_events), and none of
// them leaks a credential into it. The recorder is fire-and-forget, so assertions poll for the row.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { exportPKCS8, exportSPKI, generateKeyPair } from "jose";
import { logger } from "@agora/core/lib/logger";
import { api, base, createProject, createUser, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { oauthStates, profiles, projects, refreshTokens, securityEvents } from "../../src/db/schema/index.js";
import { invalidateAuthProvider } from "../../src/lib/auth/index.js";
import { NativeAuthProvider } from "../../src/lib/auth/native-provider.js";
import { setEmailSender, type EmailSender } from "../../src/lib/auth/email/sender.js";
import { env } from "../../src/lib/env.js";
import { mintSession, revokeAllForProfile } from "../../src/lib/tokens.js";

// The OAuth callback's only un-hermetic step is Supabase's code exchange; stub that one boundary and
// run the rest of the handler (state lookup, profile upsert, session mint, redirect) for real.
const oauth = vi.hoisted(() => ({ exchangeCodeForSession: vi.fn() }));
vi.mock("../../src/lib/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/oauth.js")>()),
  oauthConfigured: () => true,
  pkceClient: () => ({ client: { auth: oauth }, dump: () => ({}) }),
}));

// The allowlist is read from env at import; stand in for it so the session responses can be checked both ways.
const readonlyLogin = vi.hoisted(() => ({ email: "" }));
vi.mock("../../src/lib/settings-readonly.js", () => ({
  isSettingsReadonly: (p: { email?: string | null }) => !!p.email && p.email === readonlyLogin.email,
}));

type EventType = (typeof securityEvents.$inferSelect)["eventType"];

const PASSWORD = "CorrectHorse9!";
const NEW_PASSWORD = "BrandNewHorse9!";
const WRONG_PASSWORD = "wrong-horse-9!";
const REDIRECT = "http://localhost:5173/cb";

class Capturing implements EmailSender {
  confirmToken = "";
  resetToken = "";
  deletionCode = "";
  private tok(link: string) { return new URL(link).searchParams.get("token") ?? ""; }
  async sendConfirmation(_to: string, link: string) { this.confirmToken = this.tok(link); }
  async sendPasswordReset(_to: string, link: string) { this.resetToken = this.tok(link); }
  async sendAccountDeletionCode(_to: string, code: string) { this.deletionCode = code; }
}

/** Poll until `probe` returns something truthy (max ~2s), then return it. */
async function eventually<T>(probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("eventually(): condition not met within 2s");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const rowsOf = (projectId: string, type?: EventType) => getDb().select().from(securityEvents)
  .where(and(eq(securityEvents.projectId, projectId), type ? eq(securityEvents.eventType, type) : undefined))
  .orderBy(asc(securityEvents.occurredAt));

/** Wait for the project's `type` rows to reach `count`, and return the newest. */
async function lastEvent(projectId: string, type: EventType, count = 1) {
  const rows = await eventually(async () => {
    const found = await rowsOf(projectId, type);
    return found.length >= count && found;
  });
  expect(rows).toHaveLength(count);
  return rows.at(-1)!;
}

describe("auth paths write security events (integration)", () => {
  let projectId: string;
  let B: string;
  const mail = new Capturing();
  const original = { hops: env.RATE_LIMIT_TRUSTED_HOPS, redirects: env.OAUTH_REDIRECT_ALLOWED_ORIGINS };

  const post = (path: string, body: unknown = {}, init: { token?: string; headers?: Record<string, string> } = {}) =>
    api("POST", `${B}/auth${path}`, { body, ...init });
  const signIn = (email: string, password = PASSWORD, headers?: Record<string, string>) =>
    post("/sign-in", { email, password }, { headers });

  /** Sign up, confirm and sign in `email`, returning its live session. */
  async function account(email: string): Promise<{ id: string; accessToken: string; refreshToken: string }> {
    expect((await post("/sign-up", { email, password: PASSWORD })).status).toBe(200);
    expect((await post("/verify-email", { tokenHash: mail.confirmToken, type: "signup" })).status).toBe(200);
    const res = await signIn(email);
    expect(res.status).toBe(200);
    return { id: res.body.user.id, accessToken: res.body.accessToken, refreshToken: res.body.refreshToken };
  }

  beforeAll(() => {
    // Pinned so an ambient deployment .env can't change which hop is trusted or where OAuth may redirect.
    env.RATE_LIMIT_TRUSTED_HOPS = 1;
    env.OAUTH_REDIRECT_ALLOWED_ORIGINS = "http://localhost:5173";
    setEmailSender(mail);
  });
  afterAll(() => {
    env.RATE_LIMIT_TRUSTED_HOPS = original.hops;
    env.OAUTH_REDIRECT_ALLOWED_ORIGINS = original.redirects;
    setEmailSender(null);
  });
  // A fresh project per test, so each one can assert exact row counts.
  beforeEach(async () => {
    projectId = await createProject();
    B = base(projectId);
    await getDb().update(projects).set({ authProvider: "native" }).where(eq(projects.id, projectId));
    invalidateAuthProvider(projectId);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteProject(projectId);
  });

  describe("sign-up", () => {
    it("records a sign-up awaiting confirmation, then the email verification", async () => {
      const email = "alice@example.com";
      await post("/sign-up", { email, password: PASSWORD });
      expect(await lastEvent(projectId, "signup")).toMatchObject({
        outcome: "success", identifier: email, profileId: null, service: "api",
        detail: { confirmationRequired: true },
      });

      await post("/verify-email", { tokenHash: mail.confirmToken, type: "signup" });
      expect(await lastEvent(projectId, "email_verify")).toMatchObject({
        outcome: "success", detail: { type: "signup" },
      });
    });

    it("records an auto-confirmed sign-up with its new profile", async () => {
      // The native provider always asks for confirmation; stand in for one that doesn't.
      vi.spyOn(NativeAuthProvider.prototype, "signUp").mockResolvedValue({ status: "confirmed", authUserId: randomUUID() });
      const res = await post("/sign-up", { email: "auto@example.com", password: PASSWORD });
      expect(res.status).toBe(201);
      expect(await lastEvent(projectId, "signup")).toMatchObject({
        outcome: "success", identifier: "auto@example.com", profileId: res.body.user.id,
        detail: { confirmationRequired: false },
      });
    });

    it("records a webhook rejection as signup_rejected only", async () => {
      // A closed port: the validation webhook fails closed, i.e. rejects.
      await getDb().update(projects)
        .set({ webhookUrl: "http://127.0.0.1:9/hook", webhookSecret: "s", webhookEvents: ["user.created"] })
        .where(eq(projects.id, projectId));
      const res = await post("/sign-up", { email: "nope@example.com", password: PASSWORD });
      expect(res.status).toBe(403);
      expect(await lastEvent(projectId, "signup_rejected")).toMatchObject({
        outcome: "failure", identifier: "nope@example.com", profileId: null, detail: { reason: "webhook" },
      });
      expect(await rowsOf(projectId, "signup")).toHaveLength(0);
    });
  });

  describe("sign-in and sign-out", () => {
    it("records a wrong password with the attempted email and no account", async () => {
      await account("bob@example.com");
      await lastEvent(projectId, "login");
      expect((await signIn("bob@example.com", WRONG_PASSWORD)).status).toBe(401);
      expect(await lastEvent(projectId, "login", 2)).toMatchObject({
        outcome: "failure", identifier: "bob@example.com", profileId: null,
        detail: { reason: "invalid-credentials" },
      });
    });

    it("records a correct password with the profile", async () => {
      const { id } = await account("bob@example.com");
      expect(await lastEvent(projectId, "login")).toMatchObject({
        outcome: "success", profileId: id, detail: { method: "password" },
      });
    });

    it("stores the forwarded client IP, or null without one", async () => {
      await signIn("ip@example.com", WRONG_PASSWORD, { "x-forwarded-for": "203.0.113.9" });
      expect((await lastEvent(projectId, "login")).ip).toBe("203.0.113.9");
      await signIn("ip@example.com", WRONG_PASSWORD);
      expect((await lastEvent(projectId, "login", 2)).ip).toBeNull();
    });

    it("never records an email field that failed validation (it may be a mistyped password)", async () => {
      expect((await signIn("hunter2-not-an-email")).status).toBe(400);
      // A later, recorded event proves the recorder had its chance before we count.
      await signIn("later@example.com", WRONG_PASSWORD);
      await lastEvent(projectId, "login");
      const [row] = await getDb().execute<{ n: number }>(sql`
        select count(*)::int as n from security_events
        where identifier ilike '%hunter2%' or detail::text ilike '%hunter2%'`);
      expect(row!.n).toBe(0);
    });

    it("records an authenticated sign-out with the profile", async () => {
      const { id, accessToken } = await account("bob@example.com");
      expect((await post("/sign-out", {}, { token: accessToken })).status).toBe(200);
      expect(await lastEvent(projectId, "logout")).toMatchObject({ outcome: "success", profileId: id, detail: {} });
    });

    it.each([["no", undefined], ["an unusable", "expired-or-garbage"]])(
      "names the account from its refresh token when the caller sends %s access token, once", async (_case, token) => {
        const { id, refreshToken } = await account("bob@example.com");
        for (let i = 0; i < 2; i++) { // the second presents an already signed-out session
          const res = await post("/sign-out", { refreshToken }, { token });
          expect(res).toMatchObject({ status: 200, body: { success: true } });
        }
        await signIn("later@example.com", WRONG_PASSWORD);
        await lastEvent(projectId, "login", 2);
        expect(await lastEvent(projectId, "logout")).toMatchObject({ outcome: "success", profileId: id, detail: {} });
      },
    );

    it("records nothing when an anonymous sign-out had nothing to sign out", async () => {
      for (const body of [{}, { refreshToken: "not-a-real-token" }]) {
        expect(await post("/sign-out", body)).toMatchObject({ status: 200, body: { success: true } });
      }
      // A later, recorded event proves the recorder had its chance before we count.
      await signIn("later@example.com", WRONG_PASSWORD);
      await lastEvent(projectId, "login");
      expect(await rowsOf(projectId, "logout")).toHaveLength(0);
    });

    it("never names another project's account on sign-out", async () => {
      const otherProject = await createProject();
      try {
        const foreign = await createUser(otherProject);
        expect((await post("/sign-out", {}, { token: foreign.token })).status).toBe(200);
        expect(await lastEvent(projectId, "logout")).toMatchObject({ outcome: "success", profileId: null });
        expect(await rowsOf(otherProject)).toHaveLength(0);
      } finally {
        await deleteProject(otherProject);
      }
    });

    it("still signs in when the ledger insert fails", async () => {
      await account("bob@example.com");
      await lastEvent(projectId, "login");

      const db = getDb();
      const insert = db.insert.bind(db);
      const ledgerInsert = vi.fn(() => Promise.reject(new Error("ledger down")));
      vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) =>
        (table as unknown) === securityEvents ? { values: ledgerInsert } : insert(table)) as typeof db.insert);
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

      const res = await signIn("bob@example.com");
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeTruthy();
      expect(ledgerInsert).toHaveBeenCalledOnce();
      await eventually(async () => error.mock.calls.length > 0);
      expect(error.mock.calls[0]![0]).toBe("recording security event failed");
      expect(await rowsOf(projectId, "login")).toHaveLength(1);
    });
  });

  it("tells a client whether its login is settings-read-only, at sign-in and at refresh", async () => {
    readonlyLogin.email = "demo@example.com";
    for (const [email, expected] of [["demo@example.com", true], ["plain@example.com", false]] as const) {
      await account(email);
      const signed = await signIn(email);
      expect(signed.body.user.settingsReadonly).toBe(expected);
      const refreshed = await post("/request-new-access-token", { refreshToken: signed.body.refreshToken });
      expect(refreshed.body.user.settingsReadonly).toBe(expected);
    }
    readonlyLogin.email = "";
  });

  describe("refresh tokens", () => {
    const refresh = (refreshToken: string) => post("/request-new-access-token", { refreshToken });

    it("records a refresh", async () => {
      const user = await createUser(projectId);
      const session = await mintSession(projectId, user.id, "visitor");
      expect((await refresh(session.refreshToken)).status).toBe(200);
      expect(await lastEvent(projectId, "token_refresh")).toMatchObject({ outcome: "success", profileId: user.id });
      expect(await rowsOf(projectId, "token_reuse_detected")).toHaveLength(0);
    });

    it("records reuse of a spent token past grace, and again once the family is revoked", async () => {
      const user = await createUser(projectId);
      const { refreshToken } = await mintSession(projectId, user.id, "visitor");
      await refresh(refreshToken);
      await lastEvent(projectId, "token_refresh");
      await getDb().update(refreshTokens).set({ rotatedAt: new Date(Date.now() - 120_000) })
        .where(eq(refreshTokens.tokenHash, createHash("sha256").update(refreshToken).digest("hex")));

      // 1: rotated past grace · 2: the family is revoked by then
      for (const [count, reason] of [[1, "rotated"], [2, "revoked"]] as const) {
        const res = await refresh(refreshToken);
        expect(res.status).toBe(401);
        expect(res.body.code).toBe("auth/refresh-reused");
        expect(await lastEvent(projectId, "token_reuse_detected", count)).toMatchObject({
          outcome: "failure", profileId: user.id, detail: { reason },
        });
      }
      expect(await rowsOf(projectId, "token_refresh")).toHaveLength(1);
    });

    it("records reuse after a global sign-out as revoked, not rotated", async () => {
      const user = await createUser(projectId);
      const { refreshToken } = await mintSession(projectId, user.id, "visitor");
      await revokeAllForProfile(user.id);

      expect((await refresh(refreshToken)).status).toBe(401);
      expect(await lastEvent(projectId, "token_reuse_detected")).toMatchObject({
        outcome: "failure", profileId: user.id, detail: { reason: "revoked" },
      });
    });

    it("records nothing for an unknown token", async () => {
      expect((await refresh("not-a-real-token")).status).toBe(401);
      await signIn("later@example.com", WRONG_PASSWORD);
      await lastEvent(projectId, "login");
      expect(await rowsOf(projectId)).toHaveLength(1);
    });
  });

  it("records the password and verification-email flows", async () => {
    const email = "carol@example.com";
    const { id, accessToken } = await account(email);

    const changed = await post("/change-password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { token: accessToken });
    expect(changed.status).toBe(200);
    expect(await lastEvent(projectId, "password_change")).toMatchObject({ outcome: "success", profileId: id });

    expect((await post("/request-password-reset", { email })).status).toBe(200);
    expect(await lastEvent(projectId, "password_reset_request")).toMatchObject({ outcome: "success", identifier: email });

    expect((await post("/reset-password", { token: mail.resetToken, newPassword: PASSWORD })).status).toBe(200);
    expect(await lastEvent(projectId, "password_reset_complete")).toMatchObject({ outcome: "success", profileId: id });

    expect((await post("/send-verification-email", { email })).status).toBe(200);
    expect(await lastEvent(projectId, "verification_email_request")).toMatchObject({ outcome: "success", identifier: email });
  });

  it("keeps an account's rows after a hard deletion", async () => {
    const { id, accessToken } = await account("gone@example.com");
    await lastEvent(projectId, "login");
    await post("/request-account-deletion", {}, { token: accessToken });
    expect(await lastEvent(projectId, "account_deletion_request")).toMatchObject({ outcome: "success", profileId: id });

    expect((await post("/confirm-account-deletion", { code: mail.deletionCode }, { token: accessToken })).status).toBe(200);
    expect(await lastEvent(projectId, "account_deletion_complete")).toMatchObject({
      outcome: "success", profileId: id, detail: { mode: "hard" },
    });
    expect(await getDb().select().from(profiles).where(eq(profiles.id, id))).toHaveLength(0);
    expect(await lastEvent(projectId, "login")).toMatchObject({ profileId: id });
  });

  it("records an external sign-in, marking the one that created the account", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
    await getDb().update(projects).set({ externalAuthPublicKey: await exportSPKI(publicKey) }).where(eq(projects.id, projectId));
    const jwt = await api("POST", `${B}/crypto/sign-testing-jwt/v2`, {
      body: { projectId, privateKey: await exportPKCS8(privateKey), userData: { id: "ext-1", name: "Ext" } },
    });
    for (const [count, newAccount] of [[1, true], [2, false]] as const) { // first sign-in, then a returning one
      const res = await post("/verify-external-user", { userJwt: jwt.body });
      expect(res.status).toBe(200);
      expect(await lastEvent(projectId, "external_login", count)).toMatchObject({
        outcome: "success", profileId: res.body.user.id, detail: { newAccount },
      });
    }
  });

  describe("OAuth callback", () => {
    async function callback(provider = "google", state: { flow?: string; profileId?: string } = {}) {
      const id = randomUUID();
      await getDb().insert(oauthStates).values({
        id, projectId, profileId: null, provider, flow: "signin", redirectAfterAuth: REDIRECT, pkce: {}, ...state,
      });
      const res = await api("GET", `${B}/oauth/callback?aid=${id}&code=abc`);
      expect(res.status).toBe(302);
      return res.headers.get("location")!;
    }

    it("records the session it mints, marking a new account and then a returning one", async () => {
      const authUserId = randomUUID();
      oauth.exchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: authUserId, email: "dana@example.com", identities: [{ id: "g-1", provider: "google" }] } } },
        error: null,
      });
      expect(await callback()).toContain(`${REDIRECT}#accessToken=`);
      const [profile] = await getDb().select().from(profiles)
        .where(and(eq(profiles.projectId, projectId), eq(profiles.authUserId, authUserId)));
      expect(await lastEvent(projectId, "oauth_login")).toMatchObject({
        outcome: "success", profileId: profile!.id, detail: { provider: "google", newAccount: true, flow: "signin" },
      });

      await callback();
      const again = await lastEvent(projectId, "oauth_login", 2);
      expect(again.profileId).toBe(profile!.id);
      expect(again.detail).toEqual({ provider: "google", newAccount: false, flow: "signin" });
    });

    it("marks a provider linked to an existing account", async () => {
      const user = await createUser(projectId);
      oauth.exchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: randomUUID(), email: "link@example.com", identities: [{ id: "g-3", provider: "google" }] } } },
        error: null,
      });
      expect(await callback("google", { flow: "link", profileId: user.id })).toContain(`${REDIRECT}#accessToken=`);
      const row = await lastEvent(projectId, "oauth_login");
      expect(row.profileId).toBe(user.id);
      expect(row.detail).toEqual({ provider: "google", newAccount: false, flow: "link" });
    });

    it("omits a flow that is neither signin nor link", async () => {
      oauth.exchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: randomUUID(), email: "odd@example.com", identities: [{ id: "g-4", provider: "google" }] } } },
        error: null,
      });
      expect(await callback("google", { flow: "junk" })).toContain(`${REDIRECT}#accessToken=`);
      expect((await lastEvent(projectId, "oauth_login")).detail).toEqual({ provider: "google", newAccount: true });
    });

    it("never stores a provider name Supabase did not confirm (the client picks the state's one)", async () => {
      oauth.exchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: randomUUID(), email: "eve@example.com", identities: [{ id: "g-2", provider: "google" }] } } },
        error: null,
      });
      expect(await callback("junk-from-client")).toContain(`${REDIRECT}#accessToken=`);
      const row = await lastEvent(projectId, "oauth_login");
      expect(row).toMatchObject({ outcome: "success", detail: { provider: null } });
      expect(JSON.stringify(row)).not.toContain("junk-from-client");
    });

    it("records no login when the code exchange fails", async () => {
      oauth.exchangeCodeForSession.mockResolvedValue({ data: { session: null }, error: { message: "bad code" } });
      expect(await callback()).toContain("error=oauth_failed");
      await signIn("later@example.com", WRONG_PASSWORD);
      await lastEvent(projectId, "login");
      expect(await rowsOf(projectId, "oauth_login")).toHaveLength(0);
    });
  });

  it("stores no password, token or code in any column", async () => {
    const { accessToken, refreshToken } = await account("erin@example.com");
    const secrets = [PASSWORD, NEW_PASSWORD, WRONG_PASSWORD, accessToken, refreshToken, mail.confirmToken];
    await signIn("erin@example.com", WRONG_PASSWORD);
    const rotated = await post("/request-new-access-token", { refreshToken });
    const changed = await post("/change-password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { token: accessToken });
    await post("/request-password-reset", { email: "erin@example.com" });
    await post("/reset-password", { token: mail.resetToken, newPassword: PASSWORD });
    await post("/request-account-deletion", {}, { token: accessToken });
    await post("/confirm-account-deletion", { code: mail.deletionCode }, { token: accessToken });
    secrets.push(rotated.body.refreshToken, changed.body.refreshToken, mail.resetToken, mail.deletionCode);
    expect(secrets.every((s) => s.length > 5)).toBe(true);

    // signup, verify, login ×2, refresh, change, reset ×2, deletion ×2
    const rows = await eventually(async () => {
      const found = await rowsOf(projectId);
      return found.length >= 10 && found;
    });
    expect(rows).toHaveLength(10);
    const stored = JSON.stringify(rows);
    expect(secrets.filter((s) => stored.includes(s))).toEqual([]);
  });
});
