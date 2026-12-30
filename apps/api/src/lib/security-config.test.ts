import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_FORMATS, SECURITY_CONFIG_LIMITS, SECURITY_RULES, securityConfigPatchSchema,
} from "@agora-server/contract";
import {
  BUILT_IN_PUBLIC_MAIL_DOMAINS, alertConfigured, assertAlertTargetAllowed, assertSecurityConfigConsistent,
  effectivePublicMailDomains, mergeSecurityConfig, parseSecurityConfigPatch, resolveSecurityConfig,
  saveSecurityConfig, securityConfigView,
} from "./security-config.js";
import { isDbConnectionError } from "@agora/core/db/errors";
import { logger } from "./logger.js";

const update = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../db/index.js", () => ({ getDb: () => ({ update: () => ({ set: () => ({ where: update }) }) }) }));

const DEFAULT_RULES = {
  signup_flood_ip: { enabled: true, severity: "high", threshold: 5, windowMinutes: 60 },
  signup_flood_domain: { enabled: true, severity: "high", threshold: 20, windowMinutes: 60 },
  login_guessing_source: { enabled: true, severity: "high", distinctEmails: 10, windowMinutes: 60 },
  login_guessing_target: { enabled: true, severity: "medium", failures: 10, distinctIps: 3, windowMinutes: 60 },
  login_guessing_pair: { enabled: true, severity: "medium", failures: 20, windowMinutes: 60 },
  token_replay: { enabled: true, severity: "high", windowMinutes: 60 },
  scraper_reads: { enabled: true, severity: "medium", reads: 2000, maxWriteRatio: 0.01 },
  dormant_burst: { enabled: true, severity: "low", dormantDays: 30, requests: 200 },
  takeover_hint: { enabled: true, severity: "high", windowMinutes: 60 },
  reset_new_network: { enabled: true, severity: "medium", windowMinutes: 60 },
} as const;

describe("resolveSecurityConfig", () => {
  it.each([{}, null, undefined, "junk", []])("yields the defaults for stored=%j", (stored) => {
    const cfg = resolveSecurityConfig(stored);
    expect(cfg.rules).toEqual(DEFAULT_RULES);
    expect(Object.keys(cfg.rules)).toEqual([...SECURITY_RULES]);
    expect(cfg.publicMailDomains).toEqual([]);
    expect(cfg.countExternalSignups).toBe(true);
    expect(cfg.alertCooldownMinutes).toBe(30);
    expect(cfg.alert).toEqual({ format: "generic", url: null, secret: null, token: null });
  });

  const thresholds = SECURITY_RULES.flatMap((rule) =>
    Object.keys(DEFAULT_RULES[rule])
      .filter((k) => k !== "enabled" && k !== "severity")
      .map((field) => [rule, field] as const));

  it.each(thresholds)("clamps %s.%s at both ends", (rule, field) => {
    const [min, max] = SECURITY_CONFIG_LIMITS[field as keyof typeof SECURITY_CONFIG_LIMITS];
    const read = (v: unknown) =>
      (resolveSecurityConfig({ rules: { [rule]: { [field]: v } } }).rules[rule] as unknown as Record<string, number>)[field];
    expect(read(-1e12)).toBe(min);
    expect(read(1e12)).toBe(max);
    expect(read(min)).toBe(min);
    expect(read(max)).toBe(max);
    expect(read("7")).toBe((DEFAULT_RULES[rule] as Record<string, unknown>)[field]);
    expect(read(Number.NaN)).toBe((DEFAULT_RULES[rule] as Record<string, unknown>)[field]);
  });

  it("clamps the alert cooldown to 5..1440", () => {
    expect(resolveSecurityConfig({ alertCooldownMinutes: 0 }).alertCooldownMinutes).toBe(5);
    expect(resolveSecurityConfig({ alertCooldownMinutes: 99999 }).alertCooldownMinutes).toBe(1440);
  });

  it("keeps the write ratio fractional and rounds integer fields", () => {
    const cfg = resolveSecurityConfig({ rules: { scraper_reads: { maxWriteRatio: 0.5, reads: 10.6 } } });
    expect(cfg.rules.scraper_reads).toMatchObject({ maxWriteRatio: 0.5, reads: 11 });
  });

  it("overlays stored values and falls back per field on garbage", () => {
    const cfg = resolveSecurityConfig({
      rules: { token_replay: { enabled: false, severity: "low" }, takeover_hint: { enabled: "no", severity: "huge" }, nope: {} },
      countExternalSignups: false,
      publicMailDomains: ["Example.ORG", "example.org", "not a domain", 3],
      alert: { format: "carrier-pigeon", url: 7, secret: "", token: "t" },
    });
    expect(cfg.rules.token_replay).toEqual({ enabled: false, severity: "low", windowMinutes: 60 });
    expect(cfg.rules.takeover_hint).toEqual(DEFAULT_RULES.takeover_hint);
    expect(cfg.rules).not.toHaveProperty("nope");
    expect(cfg.countExternalSignups).toBe(false);
    expect(cfg.publicMailDomains).toEqual(["example.org"]);
    expect(cfg.alert).toEqual({ format: "generic", url: null, secret: null, token: "t" });
  });

  it("caps stored public mail domains at 200", () => {
    const many = Array.from({ length: 250 }, (_, i) => `d${i}.example.com`);
    expect(resolveSecurityConfig({ publicMailDomains: many }).publicMailDomains).toHaveLength(200);
  });

  it("adds the project domains to the built-in list without duplicates", () => {
    const eff = effectivePublicMailDomains(resolveSecurityConfig({ publicMailDomains: ["gmail.com", "corp.example"] }));
    expect(BUILT_IN_PUBLIC_MAIL_DOMAINS).toContain("gmail.com");
    expect(eff).toEqual([...BUILT_IN_PUBLIC_MAIL_DOMAINS, "corp.example"]);
  });
});

describe("securityConfigPatchSchema", () => {
  it.each([
    [{ bogus: 1 }, "bogus"],
    [{ rules: { not_a_rule: {} } }, "rules.not_a_rule"],
    [{ rules: { token_replay: { threshold: 2 } } }, "rules.token_replay.threshold"],
    [{ alert: { password: "x" } }, "alert.password"],
    [{ rules: { token_replay: { severity: "critical" } } }, "rules.token_replay.severity"],
    [{ rules: { token_replay: { enabled: "true" } } }, "rules.token_replay.enabled"],
    [{ rules: { signup_flood_ip: { threshold: 2.5 } } }, "rules.signup_flood_ip.threshold"],
    [{ alertCooldownMinutes: "30" }, "alertCooldownMinutes"],
    [{ publicMailDomains: ["nope"] }, "publicMailDomains.0"],
    [{ publicMailDomains: Array.from({ length: 201 }, (_, i) => `d${i}.example.com`) }, "publicMailDomains"],
    [{ alert: { token: "has\r\nnewline" } }, "alert.token"],
    [{ alert: { token: "a\u0000b" } }, "alert.token"],
    [{ alert: { secret: "a\u0000b" } }, "alert.secret"],
    [{ alert: { secret: "a\nb" } }, "alert.secret"],
    [{ alert: { secret: "a\u0085b" } }, "alert.secret"],
    [{ alert: { secret: "a\ud800b" } }, "alert.secret"],
    [{ alert: { url: "https://h.example/\u0000" } }, "alert.url"],
    [{ alert: { url: "https://h.example/a\tb" } }, "alert.url"],
    [{ alert: { url: "https://h.example/\udc00" } }, "alert.url"],
  ])("rejects %j naming the field", (body, field) => {
    expect(securityConfigPatchSchema.safeParse(body).success).toBe(false);
    expect(() => parseSecurityConfigPatch(body)).toThrowError(
      expect.objectContaining({ status: 400, code: "security/invalid-config", field }));
  });

  it.each([null, "x", [1]])("rejects a non-object body %j", (body) => {
    expect(() => parseSecurityConfigPatch(body)).toThrowError(expect.objectContaining({ code: "security/invalid-config" }));
  });

  it("accepts printable non-ASCII in a secret, including surrogate pairs", () => {
    expect(parseSecurityConfigPatch({ alert: { secret: "clé secrète \u{1F511}" } }).alert?.secret).toBe("clé secrète \u{1F511}");
  });

  it("lower-cases and de-duplicates domains", () => {
    expect(parseSecurityConfigPatch({ publicMailDomains: [" Corp.Example", "corp.example"] }))
      .toEqual({ publicMailDomains: ["corp.example"] });
  });
});

describe("mergeSecurityConfig", () => {
  it("merges deeply, replaces arrays, and null clears alert credentials", () => {
    const stored = {
      rules: { token_replay: { enabled: false }, scraper_reads: { reads: 50 } },
      publicMailDomains: ["a.example"],
      alert: { format: "ntfy", url: "https://ntfy.example/t", token: "tok", secret: "sec" },
    };
    const next = mergeSecurityConfig(stored, {
      rules: { token_replay: { severity: "low" } },
      publicMailDomains: ["b.example"],
      alert: { token: null, secret: null },
    });
    expect(next).toEqual({
      rules: { token_replay: { enabled: false, severity: "low" }, scraper_reads: { reads: 50 } },
      publicMailDomains: ["b.example"],
      alert: { format: "ntfy", url: "https://ntfy.example/t" },
    });
    expect(stored.alert.token).toBe("tok"); // input untouched
  });
});

describe("mergeSecurityConfig and a change of destination", () => {
  const stored = (url?: string) => ({ alert: { format: "ntfy", ...(url ? { url } : {}), secret: "old-sec", token: "old-tok" } });
  const alertAfter = (from: object, alert: object) => mergeSecurityConfig(from, { alert }).alert;

  it.each([
    ["another host", "https://b.example/t"],
    ["another port", "https://a.example:8443/t"],
    ["a scheme downgrade", "http://a.example/t"],
    ["an unparsable URL", "not a url"],
  ])("drops the stored secret and token for %s", (_what, url) => {
    expect(alertAfter(stored("https://a.example/t"), { url })).toEqual({ format: "ntfy", url });
  });

  it("treats no stored URL as a new destination", () => {
    expect(alertAfter(stored(), { url: "https://a.example/t" })).toEqual({ format: "ntfy", url: "https://a.example/t" });
  });

  it.each(["https://a.example/other?x=1", "https://A.EXAMPLE:443/t"])("keeps them for the same origin %s", (url) => {
    expect(alertAfter(stored("https://a.example/t"), { url })).toMatchObject({ secret: "old-sec", token: "old-tok" });
  });

  it("keeps the credentials re-supplied with the new URL, and only those", () => {
    expect(alertAfter(stored("https://a.example/t"), { url: "https://b.example/t", token: "new-tok" }))
      .toEqual({ format: "ntfy", url: "https://b.example/t", token: "new-tok" });
  });

  it("leaves credentials alone when the patch does not set a URL", () => {
    expect(alertAfter(stored("https://a.example/t"), { format: "slack" })).toMatchObject({ secret: "old-sec", token: "old-tok" });
    expect(alertAfter(stored("https://a.example/t"), { url: null })).toMatchObject({ secret: "old-sec", token: "old-tok" });
  });
});

describe("saveSecurityConfig", () => {
  const next = { alert: { url: "https://h.example/URLCRED", secret: "SECRETVAL", token: "TOKENVAL" } };
  const json = JSON.stringify(next);
  const failure = (code: string) => new DrizzleQueryError(
    'update "projects" set "security_config" = $1', [json],
    Object.assign(new Error("driver said " + json), { code, where: "JSON data: " + json, parameters: [json] }),
  );

  beforeEach(() => {
    update.mockReset();
    vi.restoreAllMocks();
  });

  it("resolves when the update succeeds", async () => {
    update.mockResolvedValue(undefined);
    await expect(saveSecurityConfig("p", next)).resolves.toBeUndefined();
  });

  it("rethrows and logs nothing that carries the query, parameters or driver text", async () => {
    update.mockRejectedValue(failure("22P05"));
    const logs = [vi.spyOn(logger, "error"), vi.spyOn(logger, "debug")];
    const err = await saveSecurityConfig("p", next).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    const seen = inspect([err, logs.map((l) => l.mock.calls)], { depth: 20, showHidden: true });
    for (const s of ["URLCRED", "SECRETVAL", "TOKENVAL", "security_config"]) expect(seen).not.toContain(s);
    expect(logs[0]!.mock.calls[0]![0]).toBe("saving security detection config failed");
  });

  it("keeps the driver code, so an unreachable database is still classed as one", async () => {
    update.mockRejectedValue(failure("ECONNREFUSED"));
    const err = await saveSecurityConfig("p", next).catch((e) => e);
    expect(isDbConnectionError(err)).toBe(true);
  });
});

describe("alert consistency", () => {
  const cfg = (alert: object) => resolveSecurityConfig({ alert });

  it("requires a secret for a generic target with a URL", () => {
    expect(() => assertSecurityConfigConsistent(cfg({ url: "https://h.example/x" })))
      .toThrowError(expect.objectContaining({ code: "security/invalid-config", field: "alert.secret" }));
  });

  it("accepts generic with a secret, slack and ntfy without credentials, and no URL at all", () => {
    for (const alert of [
      { url: "https://h.example/x", secret: "s" },
      { format: "slack", url: "https://h.example/x" },
      { format: "ntfy", url: "https://h.example/x" },
      { format: "generic" },
    ]) expect(() => assertSecurityConfigConsistent(cfg(alert))).not.toThrow();
  });

  it("reports configured only when an alert could be sent", () => {
    expect(alertConfigured(cfg({}).alert)).toBe(false);
    expect(alertConfigured(cfg({ url: "https://h.example/x" }).alert)).toBe(false); // generic, no secret
    expect(alertConfigured(cfg({ url: "https://h.example/x", secret: "s" }).alert)).toBe(true);
    expect(alertConfigured(cfg({ format: "slack", url: "https://h.example/x" }).alert)).toBe(true);
  });
});

describe("securityConfigView", () => {
  it.each(ALERT_FORMATS)("returns the host only for %s, never the URL, secret or token", (format) => {
    const view = securityConfigView(resolveSecurityConfig({
      alert: { format, url: "https://hooks.slack.com/services/T000/B000/PATHCRED?q=QUERYCRED", secret: "SECRETVAL", token: "TOKENVAL" },
    }));
    expect(view.alert).toEqual({ format, configured: true, host: "hooks.slack.com", secretSet: true, tokenSet: true });
    const json = JSON.stringify(view);
    for (const s of ["PATHCRED", "QUERYCRED", "SECRETVAL", "TOKENVAL", "/services/"]) expect(json).not.toContain(s);
  });

  it("carries the effective rules and top-level values, and reports an unset target", () => {
    const view = securityConfigView(resolveSecurityConfig({}));
    expect(view).toEqual({
      rules: DEFAULT_RULES,
      publicMailDomains: [],
      countExternalSignups: true,
      alertCooldownMinutes: 30,
      alert: { format: "generic", configured: false, host: null, secretSet: false, tokenSet: false },
    });
  });

  it("gives a null host for an unparsable stored URL", () => {
    expect(securityConfigView(resolveSecurityConfig({ alert: { url: "not a url" } })).alert.host).toBeNull();
  });
});

describe("assertAlertTargetAllowed", () => {
  const refused = expect.objectContaining({ status: 400, code: "security/alert-target-refused", field: "alert.url" });
  const publicDns = async () => [{ address: "203.0.113.10", family: 4 }];
  const privateDns = async () => [{ address: "10.0.0.5", family: 4 }];

  it.each([
    "http://127.0.0.1/x", "http://10.1.2.3/x", "http://[::1]/x", "http://localhost:8080/x", "http://2130706433/x",
  ])("refuses the private target %s by default", async (url) => {
    await expect(assertAlertTargetAllowed(url, { lookup: publicDns })).rejects.toThrowError(refused);
  });

  it("refuses a name that resolves to a private address", async () => {
    await expect(assertAlertTargetAllowed("https://ntfy.example/t", { lookup: privateDns })).rejects.toThrowError(refused);
  });

  it("does not echo resolver error text", async () => {
    const lookup = vi.fn(async () => { throw new Error("getaddrinfo ENOTFOUND RESOLVERDETAIL"); });
    const err = await assertAlertTargetAllowed("https://ntfy.example/t", { lookup }).catch((e) => e);
    expect(err).toEqual(refused);
    expect(err.message).not.toContain("RESOLVERDETAIL");
  });

  it("accepts a public http(s) target", async () => {
    await expect(assertAlertTargetAllowed("https://ntfy.example/t", { lookup: publicDns })).resolves.toBeUndefined();
    await expect(assertAlertTargetAllowed("http://203.0.113.10/x", { lookup: publicDns })).resolves.toBeUndefined();
  });

  it("allows private targets when the deployment switch is on", async () => {
    await expect(assertAlertTargetAllowed("http://10.1.2.3/x", { allowPrivate: true })).resolves.toBeUndefined();
  });

  it.each([true, false])("always refuses bad schemes, embedded credentials and non-URLs (allowPrivate=%s)", async (allowPrivate) => {
    for (const url of ["ftp://203.0.113.10/x", "file:///etc/passwd", "https://u:p@203.0.113.10/x", "nope"]) {
      await expect(assertAlertTargetAllowed(url, { allowPrivate, lookup: publicDns })).rejects.toThrowError(refused);
    }
  });
});
