import { describe, expect, it } from "vitest";
import {
  ALERT_FAILURE_REASONS, SECURITY_CONFIG_LIMITS, SECURITY_PUBLIC_MAIL_DOMAINS_MAX, SECURITY_RULES,
  SECURITY_RULE_DEFAULTS, securityConfigPatchSchema,
  type SecurityConfigView,
} from "@agora-server/contract";
import { ApiError } from "./api";
import {
  RULE_DESCRIPTIONS, addMailDomain, alertNeeds, buildPatch, canEditSecurity, draftFrom, fieldWarning, hasUnsavedChanges,
  resetRule, ruleFields, saveFailure, testResultMessage, validateDraft, withFormat, withUrlRemoval,
  type SecurityDraft,
} from "./security-settings";

const rules = () => structuredClone(SECURITY_RULE_DEFAULTS) as SecurityConfigView["rules"];
const view = (alert: Partial<SecurityConfigView["alert"]> = {}): SecurityConfigView => ({
  rules: rules(),
  publicMailDomains: ["corp.example"],
  countExternalSignups: true,
  alertCooldownMinutes: 30,
  alert: { format: "generic", configured: false, host: null, secretSet: false, tokenSet: false, ...alert },
});
const generic = () => view({ configured: true, host: "hooks.example.com", secretSet: true });
const ntfy = () => view({ format: "ntfy", configured: true, host: "ntfy.example.com", tokenSet: true });

/** The patch, after checking that the strict server schema accepts it. */
function patchOf(loaded: SecurityConfigView, draft: SecurityDraft) {
  const patch = buildPatch(loaded, draft);
  expect(securityConfigPatchSchema.safeParse(patch).success).toBe(true);
  return patch;
}
const edit = (loaded: SecurityConfigView, change: (d: SecurityDraft) => void) => {
  const draft = draftFrom(loaded);
  change(draft);
  return draft;
};

describe("ruleFields", () => {
  it.each(SECURITY_RULES)("%s has a field for every threshold", (rule) => {
    const thresholds = Object.keys(SECURITY_RULE_DEFAULTS[rule]).filter((k) => k !== "enabled" && k !== "severity");
    expect(ruleFields(rule).map((f) => f.key).sort()).toEqual(thresholds.sort());
    expect(RULE_DESCRIPTIONS[rule]).toBeTruthy();
  });

  it("takes limits from the contract and orders fields as people read them", () => {
    const [threshold, window] = ruleFields("signup_flood_ip");
    expect(threshold).toMatchObject({ key: "threshold", label: "Sign-up attempts from one address" });
    expect([threshold!.min, threshold!.max]).toEqual([...SECURITY_CONFIG_LIMITS.threshold]);
    expect(window).toMatchObject({ key: "windowMinutes", label: "Within (minutes)", min: 5, max: 1440 });
  });

  it("shows the write ratio as a percentage", () => {
    expect(ruleFields("scraper_reads")[1]).toMatchObject({ key: "maxWriteRatio", unit: "%", max: 100 });
    expect(draftFrom(view()).rules.scraper_reads.values.maxWriteRatio).toBe("1");
  });
});

describe("buildPatch", () => {
  it("is empty for an untouched form", () => {
    for (const loaded of [view(), generic(), ntfy()]) {
      expect(patchOf(loaded, draftFrom(loaded))).toEqual({});
      expect(hasUnsavedChanges(loaded, draftFrom(loaded))).toBe(false);
    }
  });

  it("has nothing unsaved when a value is only written differently", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => { d.rules.signup_flood_ip.values.threshold = "5.0"; });
    expect(hasUnsavedChanges(loaded, draft)).toBe(false);
  });

  it("sends only the changed rule settings", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => {
      d.rules.signup_flood_ip.values.threshold = "9";
      d.rules.token_replay.enabled = false;
      d.rules.dormant_burst.severity = "high";
      d.rules.scraper_reads.values.maxWriteRatio = "2.5";
    });
    expect(patchOf(loaded, draft)).toEqual({
      rules: {
        signup_flood_ip: { threshold: 9 },
        token_replay: { enabled: false },
        dormant_burst: { severity: "high" },
        scraper_reads: { maxWriteRatio: 0.025 },
      },
    });
  });

  it("does not report a percentage as changed by rounding", () => {
    const loaded = view();
    loaded.rules.scraper_reads.maxWriteRatio = 0.07;
    expect(patchOf(loaded, draftFrom(loaded))).toEqual({});
  });

  it("sends sign-up settings and the cooldown", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => {
      d.countExternalSignups = false;
      d.publicMailDomains = ["corp.example", "other.example"];
      d.alertCooldownMinutes = "60";
    });
    expect(patchOf(loaded, draft)).toEqual({
      countExternalSignups: false,
      publicMailDomains: ["corp.example", "other.example"],
      alertCooldownMinutes: 60,
    });
  });

  it("leaves out values the server's schema would refuse", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => {
      d.rules.signup_flood_ip.values.threshold = "";
      d.rules.signup_flood_ip.values.windowMinutes = "7.5";
      d.alertCooldownMinutes = "abc";
      d.publicMailDomains = ["not a domain"];
      d.format = "ntfy";
      d.url = "https://ntfy.example.com/a\tb";
      d.token = "has space";
    });
    expect(patchOf(loaded, draft)).toEqual({ alert: { format: "ntfy" } });
    expect(hasUnsavedChanges(loaded, draft)).toBe(true);
  });

  it("keeps a stored address when the field is blank", () => {
    const loaded = generic();
    expect(patchOf(loaded, edit(loaded, (d) => { d.url = "   "; }))).toEqual({});
  });

  it("removes the address only when asked to", () => {
    const loaded = generic();
    expect(patchOf(loaded, edit(loaded, (d) => { d.removeUrl = true; }))).toEqual({ alert: { url: null } });
  });

  it("never sends a typed credential while the address is being removed", () => {
    const secretDraft = edit(generic(), (d) => { d.removeSecret = true; d.secret = "typed"; d.removeUrl = true; });
    expect(patchOf(generic(), secretDraft)).toEqual({ alert: { url: null, secret: null } });
    expect(patchOf(generic(), { ...secretDraft, removeSecret: false })).toEqual({ alert: { url: null } });
    const tokenDraft = edit(ntfy(), (d) => { d.token = "typed"; d.removeUrl = true; });
    expect(patchOf(ntfy(), tokenDraft)).toEqual({ alert: { url: null } });
    expect(validateDraft(ntfy(), { ...tokenDraft, token: "has space" })).toEqual({});
  });

  it("forgets what was typed when the address is removed, and not when that is undone", () => {
    const draft = edit(generic(), (d) => { d.url = "https://a.example"; d.secret = "s"; d.token = "t"; d.removeSecret = true; });
    expect(withUrlRemoval(draft, true)).toMatchObject({ removeUrl: true, url: "", secret: "", token: "", removeSecret: true });
    expect(withUrlRemoval({ ...draft, removeUrl: true }, false)).toMatchObject({ removeUrl: false, secret: "s", token: "t" });
  });

  it("sends a typed address and secret", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => { d.url = " https://hooks.example.com/x "; d.secret = "s3cret"; });
    expect(patchOf(loaded, draft)).toEqual({ alert: { url: "https://hooks.example.com/x", secret: "s3cret" } });
  });

  it("clears a stored secret or token with null", () => {
    expect(patchOf(generic(), edit(generic(), (d) => { d.removeSecret = true; })))
      .toEqual({ alert: { secret: null } });
    expect(patchOf(ntfy(), edit(ntfy(), (d) => { d.removeToken = true; })))
      .toEqual({ alert: { token: null } });
  });

  it("never sends a credential that belongs to another format", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => { d.format = "slack"; d.secret = "s"; d.token = "t"; });
    expect(patchOf(loaded, draft)).toEqual({ alert: { format: "slack" } });
  });

  it("forgets typed credentials when the format changes", () => {
    const draft = withFormat(edit(ntfy(), (d) => { d.token = "t"; d.secret = "s"; d.removeToken = true; }), "slack");
    expect(draft).toMatchObject({ format: "slack", secret: "", token: "", removeSecret: false, removeToken: false });
  });
});

describe("stored credentials the help text says are dropped", () => {
  it("clears a stored ntfy token for a new address on the same server when the box is blank", () => {
    const loaded = ntfy();
    const draft = edit(loaded, (d) => { d.url = "https://ntfy.example.com/another-topic"; });
    expect(patchOf(loaded, draft)).toEqual({
      alert: { url: "https://ntfy.example.com/another-topic", token: null },
    });
    expect(patchOf(loaded, { ...draft, token: "tk" }).alert).toMatchObject({ token: "tk" });
  });

  it("clears a stored credential that a new slack address won't be re-sent with", () => {
    const loaded = view({ format: "slack", configured: true, host: "hooks.slack.com", secretSet: true, tokenSet: true });
    const draft = edit(loaded, (d) => { d.url = "https://hooks.slack.com/services/new"; });
    expect(patchOf(loaded, draft).alert).toMatchObject({ secret: null, token: null });
  });

  it("clears the credential the new format does not use", () => {
    expect(patchOf(generic(), withFormat(draftFrom(generic()), "slack")))
      .toEqual({ alert: { format: "slack", secret: null } });
    expect(patchOf(generic(), withFormat(draftFrom(generic()), "ntfy")))
      .toEqual({ alert: { format: "ntfy", secret: null } });
    expect(patchOf(ntfy(), withFormat(draftFrom(ntfy()), "slack")))
      .toEqual({ alert: { format: "slack", token: null } });
    expect(patchOf(ntfy(), { ...withFormat(draftFrom(ntfy()), "generic"), secret: "s" }))
      .toEqual({ alert: { format: "generic", secret: "s", token: null } });
  });

  it("still demands a secret on the way back from slack to generic", () => {
    const slack = view({ format: "slack", configured: true, host: "hooks.slack.com" });
    expect(validateDraft(slack, withFormat(draftFrom(slack), "generic"))["alert.secret"]).toBeTruthy();
  });

  it("leaves stored credentials alone when neither the format nor the address changes", () => {
    const loaded = view({ format: "slack", configured: true, host: "hooks.slack.com", secretSet: true });
    expect(patchOf(loaded, edit(loaded, (d) => { d.countExternalSignups = false; })))
      .toEqual({ countExternalSignups: false });
  });
});

describe("a stored write ratio of 0", () => {
  const stored = () => {
    const loaded = view();
    loaded.rules.scraper_reads.maxWriteRatio = 0;
    return loaded;
  };

  it("opens clean, with a warning rather than an error", () => {
    const loaded = stored();
    const draft = draftFrom(loaded);
    expect(validateDraft(loaded, draft)).toEqual({});
    expect(hasUnsavedChanges(loaded, draft)).toBe(false);
    expect(fieldWarning("maxWriteRatio", draft.rules.scraper_reads.values.maxWriteRatio!)).toMatch(/never/);
    expect(fieldWarning("maxWriteRatio", "1")).toBeUndefined();
    expect(fieldWarning("reads", "0")).toBeUndefined();
  });

  it("does not block saving other fields", () => {
    const loaded = stored();
    const draft = edit(loaded, (d) => { d.rules.scraper_reads.values.reads = "500"; });
    expect(validateDraft(loaded, draft)).toEqual({});
    expect(patchOf(loaded, draft)).toEqual({ rules: { scraper_reads: { reads: 500 } } });
  });
});

describe("a generic secret marked for removal", () => {
  it("says what to do about it", () => {
    const draft = edit(generic(), (d) => { d.removeSecret = true; });
    expect(validateDraft(generic(), draft)["alert.secret"]).toMatch(/needs a secret.*keep the current one.*remove the address/i);
  });

  it("does not offer to keep it once a new address is typed, which needs it entered again", () => {
    const draft = edit(generic(), (d) => { d.removeSecret = true; d.url = "https://a.example"; });
    expect(validateDraft(generic(), draft)["alert.secret"]).toMatch(/a new address needs it again/i);
    expect(validateDraft(generic(), draft)["alert.secret"]).not.toMatch(/keep the current one/i);
  });
});

describe("alertNeeds", () => {
  it("asks for nothing when there is no address", () => {
    expect(alertNeeds(view(), draftFrom(view())).secret).toBe(false);
    const removing = edit(generic(), (d) => { d.removeUrl = true; });
    expect(alertNeeds(generic(), removing).secret).toBe(false);
  });

  it("asks for a secret again when a generic address is set or changed", () => {
    for (const loaded of [view(), generic()]) {
      expect(alertNeeds(loaded, edit(loaded, (d) => { d.url = "https://a.example"; })).secret).toBe(true);
    }
  });

  it("asks for a secret when generic has an address and none is stored or it is being removed", () => {
    const fromSlack = view({ format: "slack", configured: true, host: "hooks.slack.com" });
    expect(alertNeeds(fromSlack, withFormat(draftFrom(fromSlack), "generic")).secret).toBe(true);
    expect(alertNeeds(generic(), edit(generic(), (d) => { d.removeSecret = true; })).secret).toBe(true);
    expect(alertNeeds(generic(), draftFrom(generic())).secret).toBe(false);
  });

  it("asks for nothing extra for slack", () => {
    const loaded = view();
    const draft = edit(loaded, (d) => { d.format = "slack"; d.url = "https://hooks.slack.com/services/x"; });
    expect(alertNeeds(loaded, draft)).toEqual({ secret: false, tokenDropped: false });
  });

  it("warns that a stored ntfy token is dropped by a new address unless re-entered", () => {
    const moved = edit(ntfy(), (d) => { d.url = "https://ntfy.example.com/new"; });
    expect(alertNeeds(ntfy(), moved).tokenDropped).toBe(true);
    expect(alertNeeds(ntfy(), { ...moved, token: "tk" }).tokenDropped).toBe(false);
    expect(alertNeeds(ntfy(), draftFrom(ntfy())).tokenDropped).toBe(false);
  });
});

describe("validateDraft", () => {
  const errorsFor = (change: (d: SecurityDraft) => void, loaded = view()) =>
    validateDraft(loaded, edit(loaded, change));

  it("accepts an untouched form", () => {
    for (const loaded of [view(), generic(), ntfy()]) expect(validateDraft(loaded, draftFrom(loaded))).toEqual({});
  });

  it("refuses numbers outside the contract limits, blank or fractional", () => {
    for (const bad of ["0", "100001", "", "2.5", "x"]) {
      const errors = errorsFor((d) => { d.rules.signup_flood_ip.values.threshold = bad; });
      expect(errors["rules.signup_flood_ip.threshold"], bad).toContain("1");
    }
    expect(errorsFor((d) => { d.alertCooldownMinutes = "4"; }).alertCooldownMinutes).toBeTruthy();
    expect(errorsFor((d) => { d.rules.dormant_burst.values.dormantDays = "366"; })["rules.dormant_burst.dormantDays"])
      .toBeTruthy();
  });

  it("refuses 0%, which would stop the scraping rule from ever firing", () => {
    const key = "rules.scraper_reads.maxWriteRatio";
    expect(errorsFor((d) => { d.rules.scraper_reads.values.maxWriteRatio = "0"; })[key]).toMatch(/never/);
    expect(errorsFor((d) => { d.rules.scraper_reads.values.maxWriteRatio = "101"; })[key]).toBeTruthy();
    expect(errorsFor((d) => { d.rules.scraper_reads.values.maxWriteRatio = "0.5"; })[key]).toBeUndefined();
  });

  it("refuses malformed, excess and not-yet-added mail domains", () => {
    expect(errorsFor((d) => { d.publicMailDomains = ["nope"]; }).publicMailDomains).toBeTruthy();
    const many = Array.from({ length: SECURITY_PUBLIC_MAIL_DOMAINS_MAX + 1 }, (_, i) => `d${i}.example`);
    expect(errorsFor((d) => { d.publicMailDomains = many; }).publicMailDomains).toBeTruthy();
    expect(errorsFor((d) => { d.newDomain = "a.example"; }).newDomain).toBeTruthy();
  });

  it("refuses a non-http address and control characters", () => {
    for (const url of ["ftp://a.example", "javascript:alert(1)", "hooks.example.com", "https://a.example/\t1"]) {
      expect(errorsFor((d) => { d.format = "slack"; d.url = url; })["alert.url"], url).toBeTruthy();
    }
    expect(errorsFor((d) => { d.url = "https://a.example"; d.secret = "a\tb"; })["alert.secret"]).toBeTruthy();
    expect(errorsFor((d) => { d.format = "ntfy"; d.token = "a b"; })["alert.token"]).toBeTruthy();
  });

  it("requires the secret alertNeeds asks for", () => {
    expect(errorsFor((d) => { d.url = "https://a.example"; })["alert.secret"]).toBeTruthy();
    expect(errorsFor((d) => { d.url = "https://a.example"; d.secret = "s"; })).toEqual({});
  });
});

describe("addMailDomain", () => {
  it("normalises, de-duplicates and clears the box", () => {
    const draft = { ...draftFrom(view()), newDomain: "  Other.Example " };
    expect(addMailDomain(draft)).toMatchObject({ publicMailDomains: ["corp.example", "other.example"], newDomain: "" });
    expect(addMailDomain({ ...draft, newDomain: "corp.example" }).publicMailDomains).toEqual(["corp.example"]);
  });

  it("leaves a malformed entry in the box", () => {
    const draft = { ...draftFrom(view()), newDomain: "nope" };
    expect(addMailDomain(draft)).toBe(draft);
  });
});

describe("resetRule", () => {
  it("restores one rule's defaults and no other", () => {
    const draft = edit(view(), (d) => {
      d.rules.scraper_reads.values.reads = "5";
      d.rules.scraper_reads.enabled = false;
      d.rules.token_replay.enabled = false;
    });
    const reset = resetRule(draft, "scraper_reads");
    expect(reset.rules.scraper_reads).toEqual(draftFrom(view()).rules.scraper_reads);
    expect(reset.rules.token_replay.enabled).toBe(false);
  });
});

describe("saveFailure", () => {
  it("never guesses why an address was refused", () => {
    expect(saveFailure(new ApiError(400, "security/alert-target-refused", "resolver says no", "alert.url"))).toEqual({
      denied: false,
      field: "alert.url",
      message: "This address can't be used. It must be a public http(s) address.",
    });
  });

  it("puts a field error on its field", () => {
    expect(saveFailure(new ApiError(400, "security/invalid-config", "Not a domain name", "publicMailDomains.2")))
      .toEqual({ denied: false, field: "publicMailDomains", message: "Not a domain name" });
  });

  it("treats 403 as read-only and anything else as general", () => {
    expect(saveFailure(new ApiError(403, "settings/read-only", "no"))).toMatchObject({ denied: true });
    expect(saveFailure(new Error("boom"))).toEqual({ denied: false, message: "Couldn't save. Try again." });
  });
});

describe("testResultMessage", () => {
  it("describes every outcome in plain words", () => {
    expect(testResultMessage({ status: "sent" })).toMatchObject({ ok: true });
    expect(testResultMessage({ status: "not-configured" }).text).toMatch(/address/i);
    const texts = ALERT_FAILURE_REASONS.map((reason) => testResultMessage({ status: "failed", reason }).text);
    expect(new Set(texts).size).toBe(ALERT_FAILURE_REASONS.length);
  });

  it("asks the person to wait after a 429, and does not echo other errors", () => {
    expect(testResultMessage(new ApiError(429, "security/alert-test-too-soon", "x")).text)
      .toMatch(/wait a few seconds and try again/i);
    expect(testResultMessage(new Error("secret-host.internal")).text).not.toContain("internal");
  });
});

describe("canEditSecurity", () => {
  const owner = { isProjectAdmin: true, isProjectOwner: true, isOperator: false };
  const admin = { isProjectAdmin: true, isProjectOwner: false, isOperator: false };
  const operator = { isProjectAdmin: false, isProjectOwner: false, isOperator: true };

  it("lets owners and operators edit, not other admins", () => {
    expect(canEditSecurity(owner, {}, false)).toBe(true);
    expect(canEditSecurity(operator, {}, false)).toBe(true);
    expect(canEditSecurity(admin, {}, false)).toBe(false);
  });

  it("refuses read-only logins, read-only deployments and signed-out callers", () => {
    expect(canEditSecurity(owner, { settingsReadonly: true }, false)).toBe(false);
    expect(canEditSecurity(owner, {}, true)).toBe(false);
    expect(canEditSecurity(owner, null, false)).toBe(false);
  });
});
