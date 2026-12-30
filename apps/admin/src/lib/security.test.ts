import { describe, expect, it } from "vitest";
import {
  SECURITY_RULES, securityActivityQuerySchema, securityEventsQuerySchema,
  type SecurityDetectorStatus, type SecurityFlag,
} from "@agora-server/contract";
import {
  canSaveNote, canSeeSecurity, describeEvidence, detectorBanner, dismissBody, filtersForView, flagFilters, pageToStepBackTo, flagIsActive,
  fromLocalInput, isAccessDenied, ledgerErrorMessage, ledgerLinkFor, ledgerPath, ledgerStateFrom,
  toLocalInput,
} from "./security";
import { ApiError } from "./api";

const NOW = new Date("2026-12-30T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const flag = (over: Partial<SecurityFlag> = {}): SecurityFlag => ({
  id: "f1", source: "ledger", rule: "login_guessing_source", ruleTitle: "Password guessing",
  severity: "high", status: "open", subjectType: "ip", subjectValue: "203.0.113.9", count: 12, peakCount: 15,
  evidence: {
    windowStart: "2026-12-30T09:20:00.000Z", windowEnd: "2026-12-30T10:20:00.000Z",
    minDistinctEmails: 10, distinctEmails: 12, failures: 30, sampleEmails: ["a@example.com"],
  },
  firstSeenAt: ago(30), lastSeenAt: ago(2), alerted: false, alertSeverity: null, dismissedById: null,
  dismissedAt: null, suppressUntil: null, note: null, createdAt: ago(30), updatedAt: ago(2), ...over,
});

const status = (over: Partial<SecurityDetectorStatus> = {}): SecurityDetectorStatus => ({
  lastStartedAt: ago(3), lastFinishedAt: ago(3), lastError: null, rulesRun: 10, rulesFailed: 0, rowsCapped: 0,
  running: false,
  rules: SECURITY_RULES.map((rule) => ({ rule, title: rule, state: "on" as const })),
  alerts: { configured: true, lastDelivery: null },
  ledger: { recentRowsWithoutIp: 0, recentRowsWithPrivateIp: 0 },
  ...over,
});

describe("canSeeSecurity", () => {
  const admin = { isProjectAdmin: true, isProjectOwner: false, isOperator: false };
  const writable = { settingsReadonly: false };

  it("allows a project admin, owner or operator", () => {
    expect(canSeeSecurity(admin, writable, false)).toBe(true);
    expect(canSeeSecurity({ ...admin, isProjectAdmin: false, isProjectOwner: true }, writable, false)).toBe(true);
    expect(canSeeSecurity({ ...admin, isProjectAdmin: false, isOperator: true }, writable, false)).toBe(true);
  });

  it("refuses everyone else", () => {
    expect(canSeeSecurity({ ...admin, isProjectAdmin: false }, writable, false)).toBe(false);
    expect(canSeeSecurity(admin, null, false)).toBe(false);
  });

  it("refuses a settings-read-only login, even an operator", () => {
    expect(canSeeSecurity({ ...admin, isOperator: true }, { settingsReadonly: true }, false)).toBe(false);
  });

  it("refuses when the whole deployment is read-only", () => {
    expect(canSeeSecurity(admin, writable, true)).toBe(false);
  });
});

describe("flagIsActive", () => {
  it("is active within four minutes of the last finished run", () => {
    expect(flagIsActive(flag({ lastSeenAt: ago(7) }), status(), NOW)).toBe(true);
    expect(flagIsActive(flag({ lastSeenAt: ago(8) }), status(), NOW)).toBe(false);
  });

  it("compares with now when no run has finished", () => {
    const never = status({ lastFinishedAt: null });
    expect(flagIsActive(flag({ lastSeenAt: ago(4) }), never, NOW)).toBe(true);
    expect(flagIsActive(flag({ lastSeenAt: ago(5) }), never, NOW)).toBe(false);
    expect(flagIsActive(flag({ lastSeenAt: ago(5) }), undefined, NOW)).toBe(false);
  });

  it("reads an old row against a newer run as finished, so rows must be refetched when a run finishes", () => {
    const row = flag({ lastSeenAt: ago(10) });
    expect(flagIsActive(row, status({ lastFinishedAt: ago(9) }), NOW)).toBe(true);
    expect(flagIsActive(row, status({ lastFinishedAt: ago(1) }), NOW)).toBe(false);
  });

  it("is never active once dismissed or expired", () => {
    expect(flagIsActive(flag({ status: "dismissed" }), status(), NOW)).toBe(false);
    expect(flagIsActive(flag({ status: "expired" }), status(), NOW)).toBe(false);
  });
});

describe("ledgerLinkFor", () => {
  const span = { since: "2026-12-30T09:20:00.000Z", until: "2026-12-30T10:20:00.000Z" };

  it.each([
    ["ip", "203.0.113.9", "ip"],
    ["ip_range", "2001:db8:1:2::/64", "ipRange"],
    ["profile", "9a1b2c3d-0000-4000-8000-000000000000", "profileId"],
    ["email", "a@example.com", "identifier"],
  ] as const)("filters a %s flag by %s", (subjectType, subjectValue, key) => {
    const link = ledgerLinkFor(flag({ subjectType, subjectValue }));
    expect(link).toEqual({ view: "events", filters: { [key]: subjectValue, ...span } });
    expect(securityEventsQuerySchema.safeParse(link.filters).success).toBe(true);
  });

  it("keeps only the time span for a whole email domain, and says why", () => {
    const link = ledgerLinkFor(flag({ rule: "signup_flood_domain", subjectType: "email_domain", subjectValue: "x.test" }));
    expect(link.filters).toEqual(span);
    expect(link.note).toBe("Search by email isn't available for a whole domain, so this shows everything from that time.");
  });

  it("reaches back to the sign-ins for a takeover hint", () => {
    const link = ledgerLinkFor(flag({
      rule: "takeover_hint", subjectType: "profile", subjectValue: "9a1b2c3d-0000-4000-8000-000000000000",
      evidence: { windowStart: span.since, windowEnd: span.until, signInsSince: "2026-12-30T08:20:00.000Z" },
    }));
    expect(link.filters).toMatchObject({ since: "2026-12-30T08:20:00.000Z", until: span.until });
  });

  it.each(["scraper_reads", "dormant_burst"] as const)("links %s to that hour of activity", (rule) => {
    const link = ledgerLinkFor(flag({ rule, evidence: { hour: "2026-12-30T09:00:00.000Z" } }));
    expect(link).toEqual({
      view: "activity",
      filters: { ip: "203.0.113.9", since: "2026-12-30T09:00:00.000Z", until: "2026-12-30T10:00:00.000Z" },
    });
    expect(securityActivityQuerySchema.safeParse(link.filters).success).toBe(true);
  });

  it("leaves out times the evidence doesn't have", () => {
    expect(ledgerLinkFor(flag({ evidence: {} })).filters).toEqual({ ip: "203.0.113.9" });
    expect(ledgerLinkFor(flag({ rule: "scraper_reads", evidence: { hour: "nonsense" } })).filters)
      .toEqual({ ip: "203.0.113.9" });
  });

  it("round-trips through the address bar", () => {
    const link = ledgerLinkFor(flag({ subjectType: "ip_range", subjectValue: "2001:db8:1:2::/64" }));
    const path = ledgerPath(link);
    expect(path.startsWith("/security?tab=ledger&view=events&")).toBe(true);
    const state = ledgerStateFrom(new URL(path, "http://admin.test").searchParams);
    expect(state).toEqual({ view: "events", filters: link.filters, page: 1 });
  });
});

describe("ledgerStateFrom", () => {
  it("defaults to the first page of events", () => {
    expect(ledgerStateFrom(new URLSearchParams())).toEqual({ view: "events", filters: {}, page: 1 });
  });

  it("drops filters the listing doesn't accept, and blank ones", () => {
    const params = new URLSearchParams("view=activity&type=login&identifier=a%40b.test&routeClass=auth&ip=&page=3&junk=1");
    expect(ledgerStateFrom(params)).toEqual({ view: "activity", filters: { routeClass: "auth" }, page: 3 });
  });

  it("ignores a page that isn't a positive whole number", () => {
    expect(ledgerStateFrom(new URLSearchParams("page=-2")).page).toBe(1);
    expect(ledgerStateFrom(new URLSearchParams("page=1.5")).page).toBe(1);
  });
});

describe("describeEvidence", () => {
  const value = (f: SecurityFlag, label: string) => describeEvidence(f).facts.find((x) => x.label === label)?.value;

  it("puts a password-guessing flag into words, in order", () => {
    const d = describeEvidence(flag());
    expect(d.facts.slice(0, 2)).toEqual([
      { label: "Different emails tried in one hour", value: "12" },
      { label: "Failed sign-ins", value: "30" },
    ]);
    expect(value(flag(), "Flagged at")).toBe("10 different emails or more");
    expect(d.samples).toEqual([{ label: "Emails tried", values: ["a@example.com"] }]);
  });

  it("says how long the window was", () => {
    const f = flag({
      rule: "signup_flood_ip",
      evidence: { windowStart: ago(30), windowEnd: ago(0), attempts: 12, rejected: 4, threshold: 5 },
    });
    expect(value(f, "Sign-up attempts in 30 minutes")).toBe("12");
    expect(value(f, "Of those, refused")).toBe("4");
  });

  const cases: Record<(typeof SECURITY_RULES)[number], Record<string, unknown>> = {
    signup_flood_ip: { attempts: 7 },
    signup_flood_domain: { attempts: 7 },
    login_guessing_source: { distinctEmails: 7 },
    login_guessing_target: { failures: 7, distinctIps: 3 },
    login_guessing_pair: { failures: 7 },
    token_replay: { events: 7 },
    scraper_reads: { reads: 7, writes: 0 },
    dormant_burst: { requests: 7 },
    takeover_hint: { signIns: 7 },
    reset_new_network: { resets: 7 },
  };
  it.each(SECURITY_RULES)("states the headline number of %s", (rule) => {
    const facts = describeEvidence(flag({ rule, evidence: cases[rule] })).facts;
    expect(facts[0]?.value).toBe("7");
  });

  it("lists sample addresses and account ids, ignoring anything that isn't text", () => {
    const d = describeEvidence(flag({
      rule: "signup_flood_ip",
      evidence: { sampleProfileIds: ["p1", 5, null, "p2"], sampleEmails: "not a list", sampleIps: [] },
    }));
    expect(d.samples).toEqual([{ label: "Accounts created", values: ["p1", "p2"] }]);
    expect(d.facts).toEqual([]);
  });

  it("describes the scraping thresholds", () => {
    const f = flag({ rule: "scraper_reads", evidence: { reads: 3000, writes: 2, minReads: 2000, maxWriteRatio: 0.01 } });
    expect(value(f, "Flagged at")).toBe("2,000 reads or more in one hour, with writes under 1%");
  });
});

describe("detectorBanner", () => {
  it("says when detection last ran", () => {
    expect(detectorBanner(status(), NOW)).toEqual({
      state: "ok", healthy: true, headline: "Detection last ran 3 minutes ago.",
      announcement: "Detection is running.", warnings: [], inactiveRules: [],
    });
    expect(detectorBanner(status({ lastFinishedAt: ago(0.2) }), NOW).headline)
      .toBe("Detection last ran less than a minute ago.");
    expect(detectorBanner(status({ lastFinishedAt: ago(1) }), NOW).headline).toBe("Detection last ran 1 minute ago.");
  });

  it("warns once no run has finished for more than ten minutes", () => {
    expect(detectorBanner(status({ lastFinishedAt: ago(10) }), NOW).state).toBe("ok");
    expect(detectorBanner(status({ lastFinishedAt: ago(25) }), NOW))
      .toMatchObject({ state: "stale", headline: "Detection has not run for 25 minutes." });
    expect(detectorBanner(status({ lastFinishedAt: ago(60 * 50) }), NOW).headline)
      .toBe("Detection has not run for 2 days.");
  });

  it("says when it never ran", () => {
    expect(detectorBanner(status({ lastStartedAt: null, lastFinishedAt: null }), NOW))
      .toMatchObject({ state: "never", headline: "Detection has not run yet — is the cron scheduled?" });
  });

  it("tells a run that never finished apart from no run at all", () => {
    expect(detectorBanner(status({ lastStartedAt: ago(1), lastFinishedAt: null }), NOW)).toMatchObject({
      state: "never", healthy: false, headline: "A detection run has started but has not finished yet.",
    });
  });

  it("claims nothing about the last run when the status check failed", () => {
    const b = detectorBanner(status({ lastFinishedAt: ago(25) }), NOW, true);
    expect(b).toMatchObject({ state: "unknown", healthy: false, headline: "Detection status is unknown right now." });
    expect(b.warnings).toEqual([
      "Couldn't check detection status — anything else shown here is from the last successful check.",
    ]);
    expect(b.announcement).not.toMatch(/\d/);
  });

  it("is not healthy while there is a warning, though runs are on time", () => {
    expect(detectorBanner(status({ rulesFailed: 1 }), NOW)).toMatchObject({ state: "ok", healthy: false });
  });

  it("keeps the ticking age out of what gets announced", () => {
    for (const lastFinishedAt of [ago(3), ago(25), null]) {
      expect(detectorBanner(status({ lastFinishedAt }), NOW).announcement).not.toMatch(/\d/);
    }
  });

  it("names the rules that failed", () => {
    const b = detectorBanner(status({ rulesFailed: 2, lastError: "2 rules failed: token_replay, scraper_reads" }), NOW);
    expect(b.warnings).toEqual(["Failed in the last run: Session token used twice, Possible scraping."]);
  });

  it("still warns when the failed rules can't be named", () => {
    expect(detectorBanner(status({ rulesFailed: 1, lastError: null }), NOW).warnings)
      .toEqual(["1 rule failed in the last run."]);
    expect(detectorBanner(status({ lastError: "The run failed" }), NOW).warnings)
      .toEqual(["The last run reported a problem: The run failed"]);
  });

  it("warns about capped rows, no alert address, a failed send and unusable addresses", () => {
    const b = detectorBanner(status({
      rowsCapped: 1,
      alerts: {
        configured: false,
        lastDelivery: { rule: "token_replay", status: "failed", attempts: 3, lastError: "http 5xx", createdAt: ago(5), sentAt: null },
      },
      ledger: { recentRowsWithoutIp: 0, recentRowsWithPrivateIp: 4 },
    }), NOW);
    expect(b.warnings).toEqual([
      "Some rules found more than one run can report, so there may be more than the flags listed.",
      "No alert address is set — nobody will be told. Flags still appear here.",
      "The last alert could not be sent (http 5xx).",
      "Some recent requests were recorded without a real client address — the proxy chain may be mis-set. Rules that need an address can't judge those requests and stay silent about them, the account-takeover rules included.",
    ]);
  });

  it("warns about rows with no address too, but not about a sent alert", () => {
    const b = detectorBanner(status({
      ledger: { recentRowsWithoutIp: 1, recentRowsWithPrivateIp: 0 },
      alerts: {
        configured: true,
        lastDelivery: { rule: "token_replay", status: "sent", attempts: 1, lastError: null, createdAt: ago(5), sentAt: ago(5) },
      },
    }), NOW);
    expect(b.warnings).toHaveLength(1);
  });

  it("lists rules that are off or unavailable with a reason", () => {
    const b = detectorBanner(status({
      rules: [
        { rule: "token_replay", title: "Session token used twice", state: "off", reason: "disabled" },
        { rule: "dormant_burst", title: "Dormant account suddenly busy", state: "unavailable", reason: "ledger-too-young" },
        { rule: "scraper_reads", title: "Possible scraping", state: "unavailable", reason: "retention-too-short" },
        { rule: "takeover_hint", title: "Possible account takeover", state: "on" },
      ],
    }), NOW);
    expect(b.inactiveRules).toEqual([
      { title: "Session token used twice", reason: "switched off in the settings" },
      { title: "Dormant account suddenly busy", reason: "not enough history recorded yet" },
      { title: "Possible scraping", reason: "request history isn't kept long enough for it" },
    ]);
  });
});

describe("notes", () => {
  it("saves only changed, non-blank text", () => {
    expect(canSaveNote("office", null)).toBe(true);
    expect(canSaveNote("  \n\t ", null)).toBe(false);
    expect(canSaveNote("", "office")).toBe(false);
    expect(canSaveNote(" office ", "office")).toBe(false);
  });

  it("omits an empty note when dismissing", () => {
    expect(dismissBody("   ")).toEqual({});
    expect(dismissBody(" our office ")).toEqual({ note: "our office" });
  });
});

describe("flagFilters", () => {
  it("sends no status for All, and only the filters chosen", () => {
    expect(flagFilters("all", "", "", 2)).toEqual({ page: 2 });
    expect(flagFilters("open", "high", "token_replay", 1))
      .toEqual({ status: "open", severity: "high", rule: "token_replay", page: 1 });
  });
});

describe("pageToStepBackTo", () => {
  it("goes to the last page once the one shown no longer exists", () => {
    expect(pageToStepBackTo({ page: 2, totalPages: 1 })).toBe(1);
    expect(pageToStepBackTo({ page: 5, totalPages: 3 })).toBe(3);
  });

  it("stays put on a page that exists, or before there is an answer", () => {
    expect(pageToStepBackTo({ page: 1, totalPages: 1 })).toBeNull();
    expect(pageToStepBackTo({ page: 2, totalPages: 2 })).toBeNull();
    expect(pageToStepBackTo(undefined)).toBeNull();
  });
});

describe("filtersForView", () => {
  const events = { type: "login", identifier: "a@b.test", ip: "203.0.113.9", since: "2026-12-30T09:20:00.000Z", until: "2026-12-30T10:20:00.000Z" };

  it("drops what the listing doesn't accept and starts activity on the hour, keeping that hour", () => {
    expect(filtersForView("activity", events)).toEqual({
      ip: "203.0.113.9", since: "2026-12-30T09:00:00.000Z", until: "2026-12-30T10:20:00.000Z",
    });
  });

  it("leaves event times exact", () => {
    expect(filtersForView("events", events)).toEqual(events);
  });

  it("passes a time it can't read on for the server to refuse", () => {
    expect(filtersForView("activity", { since: "nonsense" })).toEqual({ since: "nonsense" });
  });
});

describe("errors", () => {
  it("recognises a refusal of access", () => {
    expect(isAccessDenied(new ApiError(403, "security/ledger-denied", "no"))).toBe(true);
    expect(isAccessDenied(new ApiError(403, "roles/admin-only", "no"))).toBe(true);
    expect(isAccessDenied(new ApiError(500, "server/error", "no"))).toBe(false);
    expect(isAccessDenied(null)).toBe(false);
  });

  it("names the refused filter", () => {
    expect(ledgerErrorMessage(new ApiError(400, "security/invalid-filter", "Invalid ip", "ip")))
      .toBe("Check the “IP address” filter: Invalid ip");
    expect(ledgerErrorMessage(new ApiError(400, "security/invalid-filter", "Bad")))
      .toBe("Check the filters: Bad");
    expect(ledgerErrorMessage(new ApiError(500, "server/error", "Boom"))).toBe("Boom");
    expect(ledgerErrorMessage(new Error("offline"))).toBe("Couldn't load the ledger.");
  });
});

describe("time inputs", () => {
  it("shows an ISO time in the browser's own zone and reads it back", () => {
    const iso = "2026-12-30T09:20:00.000Z";
    expect(toLocalInput(iso)).toMatch(/^2026-12-(29|30|31)T\d\d:\d\d:00$/);
    expect(fromLocalInput(toLocalInput(iso), undefined)).toBe(iso);
  });

  it("keeps the exact time when the field wasn't changed", () => {
    const precise = "2026-12-30T09:20:00.412Z";
    expect(fromLocalInput(toLocalInput(precise), precise)).toBe(precise);
  });

  it("is empty for nothing or nonsense", () => {
    expect(toLocalInput(undefined)).toBe("");
    expect(toLocalInput("nonsense")).toBe("");
    expect(fromLocalInput("", "nonsense")).toBeUndefined();
  });
});
