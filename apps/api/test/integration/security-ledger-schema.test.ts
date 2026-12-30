// Integration: the signal-ledger tables (migration 0067) — RLS backstop, the NULL-aware hourly
// upsert key, the deliberate absence of a profile FK, and the event_type / outcome / service checks.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { createProject, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { securityActivityHourly, securityEvents } from "../../src/db/schema/index.js";

const EVENT_TYPES = [
  "signup", "signup_rejected", "login", "logout", "oauth_login", "external_login", "token_refresh",
  "token_reuse_detected", "password_change", "password_reset_request", "password_reset_complete",
  "email_verify", "verification_email_request", "account_deletion_request", "account_deletion_complete",
];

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

describe("security ledger schema (integration)", () => {
  let projectId: string;

  beforeAll(async () => {
    projectId = await createProject();
  });
  afterAll(async () => {
    await deleteProject(projectId);
  });

  it("enables row level security on both tables", async () => {
    const rows = await getDb().execute(sql`
      select relname, relrowsecurity from pg_class
      where oid in ('security_events'::regclass, 'security_activity_hourly'::regclass)
      order by relname`);
    expect([...rows]).toEqual([
      { relname: "security_activity_hourly", relrowsecurity: true },
      { relname: "security_events", relrowsecurity: true },
    ]);
  });

  it("merges counters into one row when profile_id and ip are both null", async () => {
    const upsert = () => getDb().execute(sql`
      insert into security_activity_hourly (project_id, hour, profile_id, ip, route_class, is_write, requests)
      values (${projectId}::uuid, ${"2026-01-01T10:00:00Z"}::timestamptz, null, null, 'auth', true, 1)
      on conflict (project_id, hour, profile_id, ip, route_class, is_write)
      do update set requests = security_activity_hourly.requests + excluded.requests`);
    await upsert();
    await upsert();

    const rows = await getDb()
      .select()
      .from(securityActivityHourly)
      .where(eq(securityActivityHourly.projectId, projectId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      profileId: null, ip: null, requests: 2, denied: 0, notFound: 0, rateLimited: 0, errors: 0,
    });
  });

  it("accepts every event type for a profile_id that matches no profile", async () => {
    const profileId = randomUUID();
    await getDb().insert(securityEvents).values(
      EVENT_TYPES.map((eventType) => ({
        projectId, eventType, outcome: "success", service: "api", profileId, ip: "203.0.113.7",
      })),
    );

    const rows = await getDb().select().from(securityEvents).where(eq(securityEvents.profileId, profileId));
    expect(rows.map((r) => r.eventType).sort()).toEqual([...EVENT_TYPES].sort());
    expect(rows[0]).toMatchObject({ ip: "203.0.113.7", detail: {}, identifier: null });
    expect(rows[0]!.occurredAt).toBeInstanceOf(Date);
  });

  it.each([
    ["event_type", { eventType: "nonsense" }, "security_events_event_type_chk"],
    ["outcome", { outcome: "maybe" }, "security_events_outcome_chk"],
    ["service", { service: "scorer" }, "security_events_service_chk"],
  ])("rejects an unknown %s", async (_column, override, constraint) => {
    const row = { projectId, eventType: "login", outcome: "failure", service: "api", ...override };
    expect(await violatedConstraint(() => getDb().insert(securityEvents).values(row))).toBe(constraint);
  });

  it("drops a project's ledger rows with the project", async () => {
    const doomed = await createProject();
    await getDb().insert(securityEvents).values({
      projectId: doomed, eventType: "login", outcome: "success", service: "secure-chat",
    });
    await getDb().insert(securityActivityHourly).values({
      projectId: doomed, hour: new Date("2026-01-01T10:00:00Z"), routeClass: "auth", isWrite: false,
    });
    await deleteProject(doomed);

    const events = await getDb().select().from(securityEvents).where(eq(securityEvents.projectId, doomed));
    const activity = await getDb()
      .select().from(securityActivityHourly).where(eq(securityActivityHourly.projectId, doomed));
    expect(events).toHaveLength(0);
    expect(activity).toHaveLength(0);
  });
});
