// Signal-ledger activity counters: every /v7 request increments an in-memory bucket per (project,
// hour, account, IP, route class, read/write); a timer flushes the deltas to
// `security_activity_hourly` with an additive upsert. No I/O on the request path, and replicas can
// flush the same key independently. Separate from the api's product metering (`api_usage`) on purpose.
//
// The key contains a value the client can influence (the IP), so the map has a hard cap: at the cap new keys are dropped, counted and logged. A crash loses at most
// the unflushed window.
import { sql } from "drizzle-orm";
import { resolveDbFor } from "../db/index.js";
import { logger } from "./logger.js";

export const ROUTE_CLASSES = [
  "auth", "oauth", "entities", "comments", "public", "users", "follows", "connections", "spaces",
  "events", "chat", "collections", "db", "app-notifications", "reports", "search", "storage", "admin",
  "steward", "roles", "social", "push-notifications", "match", "secure-chat", "other",
] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

export const MAX_ACTIVITY_BUCKETS = 50_000;
export const ACTIVITY_FLUSH_INTERVAL_MS = 10_000;

const HOUR_MS = 3_600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const routeClasses: ReadonlySet<string> = new Set(ROUTE_CLASSES);

/** UUID-shaped first segment after /v7, else null. */
export function projectIdFromPath(path: string): string | null {
  const segment = path.split("/", 3)[2];
  return segment && UUID_RE.test(segment) ? segment : null;
}

/** "/v7/<uuid>/<seg>/…" or "/v7/<seg>/…" → seg when it is a known class, else "other". */
export function routeClass(path: string): RouteClass {
  const segment = path.split("/", 4)[projectIdFromPath(path) ? 3 : 2];
  return segment && routeClasses.has(segment) ? (segment as RouteClass) : "other";
}

/** UUIDs are case-insensitive, so respelling one must not mint a new key. */
const canonicalId = (projectId: string) => projectId.toLowerCase();

const knownProjects = new Set<string>();

/** Remember a project id that passed project resolution. The cap is a safety net, not an expected path. */
export function noteKnownProject(projectId: string): void {
  if (knownProjects.size < MAX_ACTIVITY_BUCKETS) knownProjects.add(canonicalId(projectId));
}

/** Has this process resolved the project? An id read from the path alone is only counted if so. */
export function isKnownProject(projectId: string): boolean {
  return knownProjects.has(canonicalId(projectId));
}

export interface ActivitySample {
  projectId: string;
  profileId: string | null;
  ip: string | null;
  routeClass: RouteClass;
  isWrite: boolean;
  status: number;
  at?: Date;
}

interface Counters {
  requests: number;
  denied: number;
  notFound: number;
  rateLimited: number;
  errors: number;
}

interface Bucket extends Counters {
  projectId: string;
  hour: string; // ISO, truncated to the hour
  profileId: string | null;
  ip: string | null;
  routeClass: RouteClass;
  isWrite: boolean;
}

const buckets = new Map<string, Bucket>();

let dropHook: (dropped: number) => void = () => {};
let lastDropLogAt = -Infinity;

/** Called with the number of requests lost each time the cap drops some. */
export function setActivityDropHook(fn: (dropped: number) => void): void {
  dropHook = fn;
}

function reportDropped(requests: number): void {
  dropHook(requests);
  const now = Date.now();
  if (now - lastDropLogAt < ACTIVITY_FLUSH_INTERVAL_MS) return;
  lastDropLogAt = now;
  logger.error("security activity buckets full — dropping");
}

let flushScheduled = false;

/** Flush early without making the current request pay for the snapshot. */
function scheduleFlush(): void {
  if (flushScheduled || flushing) return;
  flushScheduled = true;
  setImmediate(() => {
    flushScheduled = false;
    void flushSecurityActivity();
  });
}

/** Record one request. Cheap + synchronous (no I/O). */
export function recordActivity(s: ActivitySample): void {
  const hourMs = Math.floor((s.at ?? new Date()).getTime() / HOUR_MS) * HOUR_MS;
  const projectId = canonicalId(s.projectId);
  const key = [projectId, hourMs, s.profileId ?? "", s.ip ?? "", s.routeClass, s.isWrite].join("|");
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= MAX_ACTIVITY_BUCKETS) {
      scheduleFlush();
      reportDropped(1);
      return;
    }
    b = {
      projectId, hour: new Date(hourMs).toISOString(), profileId: s.profileId, ip: s.ip,
      routeClass: s.routeClass, isWrite: s.isWrite,
      requests: 0, denied: 0, notFound: 0, rateLimited: 0, errors: 0,
    };
    buckets.set(key, b);
  }
  b.requests += 1;
  if (s.status === 401 || s.status === 403) b.denied += 1;
  else if (s.status === 404) b.notFound += 1;
  else if (s.status === 429) b.rateLimited += 1;
  else if (s.status >= 500) b.errors += 1;
}

/** Re-queue a bucket whose write failed. The cap applies here too, or an outage would defeat it. */
function mergeBack(key: string, b: Bucket): void {
  const cur = buckets.get(key);
  if (cur) {
    cur.requests += b.requests;
    cur.denied += b.denied;
    cur.notFound += b.notFound;
    cur.rateLimited += b.rateLimited;
    cur.errors += b.errors;
  } else if (buckets.size < MAX_ACTIVITY_BUCKETS) {
    buckets.set(key, b);
  } else {
    reportDropped(b.requests);
  }
}

/** Postgres `foreign_key_violation`. Drizzle wraps the driver error, so walk the cause chain. */
function isForeignKeyViolation(e: unknown): boolean {
  for (let cur = e; cur != null; cur = (cur as { cause?: unknown }).cause) {
    if ((cur as { code?: unknown }).code === "23503") return true;
  }
  return false;
}

let flushing = false;

/** Flush accumulated deltas to `security_activity_hourly`. Safe to call concurrently; never rejects. */
export async function flushSecurityActivity(): Promise<void> {
  if (flushing || buckets.size === 0) return;
  flushing = true;
  const snapshot = [...buckets.entries()];
  buckets.clear();
  let failureLogged = false;
  try {
    // Each bucket is written and handled on its own, so a failure neither blocks the others nor
    // re-queues (and double-counts) ones that already landed.
    for (const [key, b] of snapshot) {
      try {
        let db;
        try {
          db = await resolveDbFor(b.projectId);
        } catch (err) {
          logger.debug({ err, projectId: b.projectId }, "dropping security activity for unresolvable project");
          continue;
        }
        await db.execute(sql`
          insert into security_activity_hourly
            (project_id, hour, profile_id, ip, route_class, is_write,
             requests, denied, not_found, rate_limited, errors)
          values
            (${b.projectId}::uuid, ${b.hour}::timestamptz, ${b.profileId}::uuid, ${b.ip}::inet,
             ${b.routeClass}::text, ${b.isWrite}::boolean, ${b.requests}::bigint, ${b.denied}::bigint,
             ${b.notFound}::bigint, ${b.rateLimited}::bigint, ${b.errors}::bigint)
          on conflict (project_id, hour, profile_id, ip, route_class, is_write) do update set
            requests     = security_activity_hourly.requests + excluded.requests,
            denied       = security_activity_hourly.denied + excluded.denied,
            not_found    = security_activity_hourly.not_found + excluded.not_found,
            rate_limited = security_activity_hourly.rate_limited + excluded.rate_limited,
            errors       = security_activity_hourly.errors + excluded.errors
        `);
      } catch (err) {
        // The project was deleted since these requests were counted: the row can never land.
        if (isForeignKeyViolation(err)) {
          logger.debug({ projectId: b.projectId }, "dropping security activity for unknown project");
          continue;
        }
        mergeBack(key, b);
        // One line per flush: an outage would otherwise log once per bucket, up to the cap.
        if (!failureLogged) logger.error("security activity flush failed");
        failureLogged = true;
        logger.debug({ err }, "security activity flush failed");
      }
    }
  } finally {
    flushing = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Start the periodic flush loop (idempotent). Call once at server startup. */
export function startSecurityActivityFlush(): void {
  if (timer) return;
  timer = setInterval(() => void flushSecurityActivity(), ACTIVITY_FLUSH_INTERVAL_MS);
  timer.unref?.(); // don't keep the process alive just for the ledger
}

/** Number of unflushed buckets (test helper). */
export function _activityBucketCount(): number {
  return buckets.size;
}

/** Discard unflushed buckets and forget known projects (test helper). Leaves the drop hook in place. */
export function _resetSecurityActivity(): void {
  buckets.clear();
  knownProjects.clear();
  lastDropLogAt = -Infinity;
}
