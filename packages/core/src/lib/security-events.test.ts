import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthContext, Variables } from "../http/context.js";
import { runWithDb, type Db } from "../db/index.js";
import { logger } from "./logger.js";
import {
  buildSecurityEventRow, DETAIL_KEYS, ledgerAccount, recordSecurityEvent, SECURITY_EVENT_TYPES, writeSecurityEvent,
  type SecurityDetail, type SecurityEventInput, type SecurityEventRow, type SecurityService,
} from "./security-events.js";

const PROJECT_ID = "11111111-1111-1111-1111-111111111111";
const ctx = { projectId: PROJECT_ID, ip: "203.0.113.7", userAgent: "ua", service: "api" as const };
const build = (input: Partial<SecurityEventInput> = {}, userAgent: string | undefined = "ua") =>
  buildSecurityEventRow({ ...ctx, userAgent }, { type: "login", outcome: "failure", ...input });

/** A stand-in handle whose insert hands the row to `onInsert`. */
const fakeDb = (onInsert: (row: SecurityEventRow) => Promise<unknown>) =>
  ({ insert: () => ({ values: onInsert }) }) as unknown as Db;

/** One message-only call. The logger's trace-context proxy always forwards a second (msg) argument. */
const MESSAGE_ONLY = [["recording security event failed", undefined]];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildSecurityEventRow", () => {
  it("carries the context and defaults the optional fields to null", () => {
    expect(build()).toEqual({
      projectId: PROJECT_ID, eventType: "login", outcome: "failure", profileId: null, ip: "203.0.113.7",
      userAgent: "ua", deviceId: null, identifier: null, service: "api", detail: {},
    });
  });

  it("cleans and caps the user agent", () => {
    expect(build({}, "x".repeat(10_000)).userAgent).toHaveLength(512);
    expect(build({}, "a\u0000b").userAgent).toBe("ab");
    expect(build({}, " \u0000 ").userAgent).toBeNull();
    expect(buildSecurityEventRow({ ...ctx, userAgent: undefined }, { type: "login", outcome: "success" }).userAgent)
      .toBeNull();
  });

  it("normalises and caps the identifier", () => {
    expect(build({ identifier: "  Jane@Example.COM " }).identifier).toBe("jane@example.com");
    expect(build({ identifier: "\u0000 a\u0000@b.c" }).identifier).toBe("a@b.c");
    expect(build({ identifier: "x".repeat(1_000) }).identifier).toHaveLength(320);
    expect(build({ identifier: "  " }).identifier).toBeNull();
  });

  it("silently drops detail keys that are not allowlisted for the event type", () => {
    expect(build({ detail: { reason: "invalid-credentials", password: "x" } }).detail)
      .toEqual({ reason: "invalid-credentials" });
    expect(build({ type: "logout", detail: { reason: "x", token: "y" } }).detail).toEqual({});
    expect(build({ type: "token_reuse_detected", detail: { reason: "rotated", token: "y" } }).detail)
      .toEqual({ reason: "rotated" });
  });

  it("cleans and caps detail strings, keeping other scalars", () => {
    expect(build({ detail: { reason: `\u0000${"r".repeat(500)}`, method: null } }).detail)
      .toEqual({ reason: "r".repeat(200), method: null });
    expect(build({ type: "external_login", detail: { newAccount: false } }).detail).toEqual({ newAccount: false });
  });

  it("drops non-scalar detail values that slip past the types", () => {
    const detail = { reason: { password: "x" }, method: ["x"] } as unknown as SecurityDetail;
    expect(build({ detail }).detail).toEqual({});
  });

  it("never leaves half a surrogate pair, which jsonb rejects", () => {
    expect(build({ detail: { reason: `${"r".repeat(199)}\u{1F600}` } }).detail).toEqual({ reason: "r".repeat(199) });
    expect(build({ detail: { reason: "ok \u{1F600}" } }).detail).toEqual({ reason: "ok \u{1F600}" });
  });

  it("keeps the new-account and OAuth-flow markers", () => {
    const detail = { provider: "google", newAccount: true, flow: "signin" };
    expect(build({ type: "oauth_login", detail: { ...detail, email: "x@y.z" } }).detail).toEqual(detail);
    expect(build({ type: "external_login", detail: { newAccount: true, flow: "signin" } }).detail)
      .toEqual({ newAccount: true });
  });

  it("allowlists no credential-like key for any event type", () => {
    expect(Object.keys(DETAIL_KEYS).sort()).toEqual([...SECURITY_EVENT_TYPES].sort());
    expect(Object.values(DETAIL_KEYS).flat().filter((k) => /pass|token|code|secret|email/i.test(k))).toEqual([]);
  });
});

describe("ledgerAccount", () => {
  const OTHER = "22222222-2222-2222-2222-222222222222";
  const HEX = "abcdefab-1111-1111-1111-111111111111";
  const auth = (projectId: string | null) => ({ userId: "u", projectId }) as AuthContext;

  it("names the account only for this project's token, or one with no project", () => {
    expect(ledgerAccount(auth(PROJECT_ID), PROJECT_ID)).toBe("u");
    expect(ledgerAccount(auth(null), PROJECT_ID)).toBe("u");
    expect(ledgerAccount(auth(OTHER), PROJECT_ID)).toBeNull();
    expect(ledgerAccount(null, PROJECT_ID)).toBeNull();
    expect(ledgerAccount(undefined, PROJECT_ID)).toBeNull();
  });

  it("ignores the case of the project id in the URL", () => {
    expect(ledgerAccount(auth(HEX), HEX.toUpperCase())).toBe("u");
  });
});

describe("writeSecurityEvent", () => {
  it("resolves false on failure and keeps the error and personal data off the error level", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const err = new Error("boom jane@example.com");

    const row = build({ identifier: "jane@example.com" });
    await expect(writeSecurityEvent(fakeDb(() => Promise.reject(err)), row)).resolves.toBe(false);
    expect(error.mock.calls).toEqual(MESSAGE_ONLY);
    expect(debug.mock.calls).toEqual([[{ err }, "recording security event failed"]]);
  });

  it("resolves false when the handle throws synchronously", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await expect(writeSecurityEvent({} as Db, build())).resolves.toBe(false);
  });
});

describe("recordSecurityEvent", () => {
  /** Drive one request through a handler that records `input`, inside `db`'s request scope. */
  async function request(
    db: Db, input: SecurityEventInput, projectId: string | null = PROJECT_ID, service?: SecurityService,
    headers: Record<string, string> = { "x-forwarded-for": "198.51.100.1, 203.0.113.7", "user-agent": "agent/1" },
  ) {
    const app = new Hono<{ Variables: Variables }>();
    app.get("/", (c) => {
      if (projectId) c.set("projectId", projectId);
      recordSecurityEvent(c, input, service);
      return c.text("ok");
    });
    return runWithDb(db, () => app.request("/", { headers }));
  }

  it("records the trusted hop's IP and the user agent on the request's own handle", async () => {
    const insert = vi.fn(async () => undefined);
    await request(fakeDb(insert), { type: "login", outcome: "success", profileId: "p" });
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: PROJECT_ID, profileId: "p", ip: "203.0.113.7", userAgent: "agent/1", service: "api",
    }));
  });

  it("never records a client-chosen X-Real-IP", async () => {
    const insert = vi.fn(async () => undefined);
    await request(fakeDb(insert), { type: "login", outcome: "success" }, PROJECT_ID, "api", { "x-real-ip": "203.0.113.7" });
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ip: null }));
  });

  it("stamps the service the caller names", async () => {
    const insert = vi.fn(async () => undefined);
    await request(fakeDb(insert), { type: "login", outcome: "success" }, PROJECT_ID, "secure-chat");
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service: "secure-chat" }));
  });

  it("does not hold up the response while the insert is pending", async () => {
    const res = await request(fakeDb(() => new Promise(() => {})), { type: "login", outcome: "success" });
    expect(res.status).toBe(200);
  });

  it("records nothing when no project is resolved", async () => {
    const insert = vi.fn(async () => undefined);
    await request(fakeDb(insert), { type: "login", outcome: "success" }, null);
    expect(insert).not.toHaveBeenCalled();
  });

  it("never throws into the handler, even when building the row fails", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const insert = vi.fn(async () => undefined);
    const bad = { type: "login", outcome: "failure", identifier: 42 } as unknown as SecurityEventInput;
    expect((await request(fakeDb(insert), bad)).status).toBe(200);
    expect(insert).not.toHaveBeenCalled();
    expect(error.mock.calls).toEqual(MESSAGE_ONLY);
  });
});
