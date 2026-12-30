// Integration: the security-detection tables (migration 0078) — RLS backstop, one open flag per
// subject, the literal-set check constraints, and what a project or profile deletion takes with it.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  ALERT_FORMATS, FLAG_SEVERITIES, FLAG_STATUSES, FLAG_SUBJECT_TYPES, SECURITY_RULES,
} from "@agora-server/contract";
import { createProject, createUser, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import {
  profiles, projects, securityAlertDeliveries, securityDetectorRuns, securityFlags,
} from "../../src/db/schema/index.js";

const TABLES = ["security_alert_deliveries", "security_detector_runs", "security_flags"];

/** Run a statement expected to violate a constraint; returns the Postgres constraint name. */
async function violatedConstraint(run: () => PromiseLike<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (err) {
    const e = err as { constraint_name?: string; cause?: { constraint_name?: string } };
    return e.cause?.constraint_name ?? e.constraint_name;
  }
  throw new Error("expected the statement to be rejected");
}

type NewFlag = typeof securityFlags.$inferInsert;
type NewDelivery = typeof securityAlertDeliveries.$inferInsert;

describe("security detection schema (integration)", () => {
  let projectId: string;
  let otherProjectId: string;

  const flag = (over: Partial<NewFlag> = {}): NewFlag => ({
    projectId, rule: "signup_flood_ip", severity: "high", subjectType: "ip", subjectValue: "203.0.113.7",
    count: 5, peakCount: 5, ...over,
  });
  const delivery = (over: Partial<NewDelivery> = {}): NewDelivery => ({
    projectId, rule: "signup_flood_ip", severity: "high", format: "generic", flagCount: 1, ...over,
  });

  beforeAll(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
  });
  afterAll(async () => {
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  it("enables row level security with a deny-all policy on every table", async () => {
    const rows = await getDb().execute(sql`
      select c.relname, c.relrowsecurity, p.policyname, p.cmd, p.qual, p.with_check
      from pg_class c
      left join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
      where c.relnamespace = 'public'::regnamespace
        and c.relname in ('security_alert_deliveries', 'security_detector_runs', 'security_flags')
      order by c.relname`);
    expect([...rows]).toEqual(TABLES.map((relname) => ({
      relname, relrowsecurity: true, policyname: "deny_all", cmd: "ALL", qual: "false", with_check: "false",
    })));
  });

  it("fills a new flag's defaults", async () => {
    const [row] = await getDb().insert(securityFlags).values(flag({ subjectValue: "198.51.100.1" })).returning();
    expect(row).toMatchObject({
      source: "ledger", status: "open", evidence: {}, alertSeverity: null, note: null,
      dismissedById: null, dismissedAt: null, suppressUntil: null,
    });
    for (const at of [row!.firstSeenAt, row!.lastSeenAt, row!.createdAt, row!.updatedAt]) expect(at).toBeInstanceOf(Date);
  });

  it("allows only one open flag per (project, rule, subject)", async () => {
    const subject = { subjectValue: "198.51.100.2" };
    await getDb().insert(securityFlags).values(flag(subject));
    expect(await violatedConstraint(() => getDb().insert(securityFlags).values(flag(subject))))
      .toBe("security_flags_open_subject_key");

    // A different rule, subject type or project is a different problem.
    await getDb().insert(securityFlags).values([
      flag({ ...subject, rule: "login_guessing_source" }),
      flag({ ...subject, subjectType: "ip_range" }),
      flag({ ...subject, projectId: otherProjectId }),
    ]);
  });

  it("keeps dismissed and expired flags beside an open one", async () => {
    const subject = { subjectValue: "198.51.100.3" };
    await getDb().insert(securityFlags).values([
      flag({ ...subject, status: "dismissed" }),
      flag({ ...subject, status: "dismissed" }),
      flag({ ...subject, status: "expired" }),
      flag(subject),
    ]);
  });

  it("accepts every contract literal", async () => {
    await getDb().insert(securityFlags).values([
      ...SECURITY_RULES.map((rule) => flag({ rule, subjectValue: `rule-${rule}` })),
      ...FLAG_SEVERITIES.map((s) => flag({ severity: s, alertSeverity: s, subjectValue: `severity-${s}` })),
      ...FLAG_STATUSES.map((status) => flag({ status, subjectValue: `status-${status}` })),
      ...FLAG_SUBJECT_TYPES.map((subjectType) => flag({ subjectType, subjectValue: `type-${subjectType}` })),
    ]);
    await getDb().insert(securityAlertDeliveries).values([
      ...ALERT_FORMATS.map((format) => delivery({ format })),
      ...FLAG_SEVERITIES.map((severity) => delivery({ severity })),
      ...(["pending", "sent", "failed"] as const).map((status) => delivery({ status })),
    ]);
  });

  // Casts: the column types already forbid these values; the check constraint is what's under test.
  it.each([
    ["severity", { severity: "critical" }, "security_flags_severity_chk"],
    ["alert severity", { alertSeverity: "critical" }, "security_flags_alert_severity_chk"],
    ["status", { status: "closed" }, "security_flags_status_chk"],
    ["subject type", { subjectType: "asn" }, "security_flags_subject_type_chk"],
    ["note over 2000 characters", { note: "x".repeat(2001) }, "security_flags_note_len"],
  ])("rejects a flag with a bad %s", async (_what, over, constraint) => {
    const row = flag({ subjectValue: "198.51.100.4", ...over } as Partial<NewFlag>);
    expect(await violatedConstraint(() => getDb().insert(securityFlags).values(row))).toBe(constraint);
  });

  it.each([
    ["severity", { severity: "critical" }, "security_alert_deliveries_severity_chk"],
    ["format", { format: "email" }, "security_alert_deliveries_format_chk"],
    ["status", { status: "queued" }, "security_alert_deliveries_status_chk"],
  ])("rejects a delivery with a bad %s", async (_what, over, constraint) => {
    const row = delivery(over as Partial<NewDelivery>);
    expect(await violatedConstraint(() => getDb().insert(securityAlertDeliveries).values(row))).toBe(constraint);
  });

  it("keeps the ids of the flags a delivery included", async () => {
    const flagIds = [crypto.randomUUID(), crypto.randomUUID()];
    const [row] = await getDb().insert(securityAlertDeliveries).values(delivery({ flagIds, flagCount: 2 })).returning();
    expect(row).toMatchObject({ flagIds, status: "pending", attempts: 0, lastError: null, sentAt: null });
  });

  it("holds one detector-run row per project", async () => {
    const [row] = await getDb().insert(securityDetectorRuns).values({ projectId }).returning();
    expect(row).toMatchObject({
      leaseOwner: null, leaseExpiresAt: null, lastStartedAt: null, lastFinishedAt: null, lastError: null,
      rulesRun: 0, rulesFailed: 0, rowsCapped: 0,
    });
    expect(await violatedConstraint(() => getDb().insert(securityDetectorRuns).values({ projectId })))
      .toBe("security_detector_runs_pkey");
  });

  it("gives a project an empty security config", async () => {
    const [row] = await getDb().select({ config: projects.securityConfig }).from(projects).where(eq(projects.id, projectId));
    expect(row!.config).toEqual({});
  });

  it("keeps a dismissed flag when the profile that dismissed it is deleted", async () => {
    const { id } = await createUser(projectId);
    const [row] = await getDb().insert(securityFlags)
      .values(flag({ subjectValue: "198.51.100.5", status: "dismissed", dismissedById: id, dismissedAt: new Date() }))
      .returning();
    await getDb().delete(profiles).where(eq(profiles.id, id));

    const [after] = await getDb().select().from(securityFlags).where(eq(securityFlags.id, row!.id));
    expect(after).toMatchObject({ status: "dismissed", dismissedById: null });
  });

  it("drops a project's flags, run row and deliveries with the project", async () => {
    const doomed = await createProject();
    await getDb().insert(securityFlags).values(flag({ projectId: doomed }));
    await getDb().insert(securityDetectorRuns).values({ projectId: doomed });
    await getDb().insert(securityAlertDeliveries).values(delivery({ projectId: doomed }));
    await deleteProject(doomed);

    for (const table of [securityFlags, securityDetectorRuns, securityAlertDeliveries]) {
      expect(await getDb().select().from(table).where(eq(table.projectId, doomed))).toHaveLength(0);
    }
  });
});
