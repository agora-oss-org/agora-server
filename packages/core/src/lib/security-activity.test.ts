// The hourly activity accumulator: route classification, bucketing, the hard memory cap, and the
// flush's drop / merge-back policy. The DB is a stub reached through the per-project resolver.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { resetDbResolver, setDbResolver, type Db } from "../db/index.js";
import { logger } from "./logger.js";
import {
  ACTIVITY_FLUSH_INTERVAL_MS,
  MAX_ACTIVITY_BUCKETS,
  _activityBucketCount,
  _resetSecurityActivity,
  flushSecurityActivity,
  isKnownProject,
  noteKnownProject,
  projectIdFromPath,
  recordActivity,
  routeClass,
  setActivityDropHook,
  type ActivitySample,
} from "./security-activity.js";

const P1 = "11111111-1111-1111-1111-111111111111";
const P2 = "22222222-2222-2222-2222-222222222222";
const USER = "33333333-3333-3333-3333-333333333333";
const AT = new Date("2026-01-01T10:15:00Z");

const execute = vi.fn<(query: SQL) => Promise<unknown>>();
const dropped = vi.fn<(n: number) => void>();
const error = vi.spyOn(logger, "error");

const sample = (over: Partial<ActivitySample> = {}): ActivitySample => ({
  projectId: P1, profileId: USER, ip: "203.0.113.9", routeClass: "entities", isWrite: false, status: 200, at: AT, ...over,
});

/** The bound parameters of the nth upsert, in column order. */
const params = (n = 0) => new PgDialect().sqlToQuery(execute.mock.calls[n]![0]).params;
/** requests, denied, not_found, rate_limited, errors */
const counters = (n = 0) => params(n).slice(6);

/** Occupy every remaining bucket with distinct IPs. */
function fill(): void {
  for (let i = 0; _activityBucketCount() < MAX_ACTIVITY_BUCKETS; i++) {
    recordActivity(sample({ ip: `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}` }));
  }
}

/** Every `error` line, as its bare message — or the whole call if it carried a payload. */
const loggedErrors = () =>
  (error.mock.calls as unknown[][]).map((call) => (call.slice(1).every((a) => a === undefined) ? call[0] : call));

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

/** Postgres foreign_key_violation as Drizzle surfaces it (driver error under `.cause`). */
const fkError = () =>
  Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("fk"), { code: "23503" }) });

beforeEach(() => {
  _resetSecurityActivity();
  execute.mockReset().mockResolvedValue([]);
  dropped.mockReset();
  error.mockReset().mockImplementation(() => undefined);
  setActivityDropHook(dropped);
  setDbResolver(async () => ({ execute }) as unknown as Db);
});
afterEach(async () => {
  await nextTick(); // let any flush the cap scheduled run against this test's stub
  await flushSecurityActivity();
  resetDbResolver();
});

describe("routeClass", () => {
  it.each([
    [`/v7/${P1}/entities/abc`, "entities"],
    [`/v7/${P1}/secure-chat/groups/xyz`, "secure-chat"],
    ["/v7/connections/x", "connections"],
    [`/v7/${P1}/wat`, "other"],
    [`/v7/${P1}/constructor`, "other"],
    [`/v7/${P1}`, "other"],
    ["/v7", "other"],
  ])("%s → %s", (path, expected) => {
    expect(routeClass(path)).toBe(expected);
  });
});

describe("projectIdFromPath", () => {
  it.each([
    [`/v7/${P1}/entities`, P1],
    [`/v7/${P1}`, P1],
    ["/v7/connections", null],
    [`/v7/connections/${P1}`, null],
    [`/v7/${P1}0/entities`, null],
    ["/v7", null],
  ])("%s → %s", (path, expected) => {
    expect(projectIdFromPath(path)).toBe(expected);
  });
});

describe("recordActivity", () => {
  it("folds samples with the same key into one bucket", async () => {
    for (let i = 0; i < 3; i++) recordActivity(sample());
    expect(_activityBucketCount()).toBe(1);
    await flushSecurityActivity();
    expect(params()).toEqual([
      P1, "2026-01-01T10:00:00.000Z", USER, "203.0.113.9", "entities", false, 3, 0, 0, 0, 0,
    ]);
  });

  it.each([
    ["project", { projectId: P2 }],
    ["profile", { profileId: null }],
    ["ip", { ip: null }],
    ["route class", { routeClass: "chat" as const }],
    ["write flag", { isWrite: true }],
  ])("separates samples by %s", (_dimension, over) => {
    recordActivity(sample());
    recordActivity(sample(over));
    expect(_activityBucketCount()).toBe(2);
  });

  it("splits samples either side of an hour boundary", () => {
    recordActivity(sample({ at: new Date("2026-01-01T10:59:59Z") }));
    recordActivity(sample({ at: new Date("2026-01-01T11:00:01Z") }));
    expect(_activityBucketCount()).toBe(2);
  });

  it.each([
    [200, [1, 0, 0, 0, 0]],
    [400, [1, 0, 0, 0, 0]],
    [401, [1, 1, 0, 0, 0]],
    [403, [1, 1, 0, 0, 0]],
    [404, [1, 0, 1, 0, 0]],
    [429, [1, 0, 0, 1, 0]],
    [500, [1, 0, 0, 0, 1]],
    [503, [1, 0, 0, 0, 1]],
  ])("maps status %i to its counters", async (status, expected) => {
    recordActivity(sample({ status }));
    await flushSecurityActivity();
    expect(counters()).toEqual(expected);
  });
});

describe("known projects", () => {
  const P = "abcdefab-1111-1111-1111-111111111111";

  it("remembers an id whatever its letter case, until reset", () => {
    expect(isKnownProject(P)).toBe(false);
    noteKnownProject(P.toUpperCase());
    expect(isKnownProject(P)).toBe(true);
    _resetSecurityActivity();
    expect(isKnownProject(P)).toBe(false);
  });

  it("stops adding at the cap and keeps what it has", () => {
    noteKnownProject(P);
    for (let i = 1; i < MAX_ACTIVITY_BUCKETS; i++) noteKnownProject(`id-${i}`);
    noteKnownProject(P2);
    expect(isKnownProject(P2)).toBe(false);
    expect(isKnownProject(P)).toBe(true);
  });

  it("puts every letter-case spelling of a project id in one bucket", () => {
    recordActivity(sample({ projectId: P }));
    recordActivity(sample({ projectId: P.toUpperCase() }));
    expect(_activityBucketCount()).toBe(1);
  });
});

describe("the bucket cap", () => {
  it("drops a new key at the cap, still counts existing keys, and flushes off the request path", async () => {
    recordActivity(sample());
    fill();
    recordActivity(sample({ ip: "198.51.100.1" }));
    expect(_activityBucketCount()).toBe(MAX_ACTIVITY_BUCKETS);
    expect(dropped.mock.calls).toEqual([[1]]);

    recordActivity(sample()); // existing key
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();

    await nextTick();
    expect(_activityBucketCount()).toBe(0); // the scheduled flush took the snapshot
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(MAX_ACTIVITY_BUCKETS));
    expect(counters()[0]).toBe(2);
  });

  it("logs at most once per flush interval, with no IP in the message", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    fill();
    recordActivity(sample({ ip: "198.51.100.1" }));
    recordActivity(sample({ ip: "198.51.100.2" }));
    expect(loggedErrors()).toEqual(["security activity buckets full — dropping"]);
    now.mockReturnValue(1_000_000 + ACTIVITY_FLUSH_INTERVAL_MS);
    recordActivity(sample({ ip: "198.51.100.3" }));
    expect(error).toHaveBeenCalledTimes(2);
    expect(dropped).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });

  it("holds when a failed bucket is merged back into a full map", async () => {
    for (let i = 0; i < 3; i++) recordActivity(sample({ ip: "198.51.100.1" }));
    execute.mockImplementationOnce(async () => {
      fill(); // a flood refills the map while the write is in flight
      throw new Error("connection reset");
    });
    await flushSecurityActivity();
    expect(_activityBucketCount()).toBe(MAX_ACTIVITY_BUCKETS);
    expect(dropped.mock.calls).toEqual([[3]]); // every request in the lost bucket is accounted for
  });
});

describe("flushSecurityActivity", () => {
  it("merges a transiently failed bucket back, adding to what arrived meanwhile", async () => {
    recordActivity(sample({ status: 404 }));
    execute.mockImplementationOnce(async () => {
      recordActivity(sample());
      throw new Error("connection reset");
    });
    await flushSecurityActivity();
    expect(_activityBucketCount()).toBe(1);

    await flushSecurityActivity();
    expect(counters(1)).toEqual([2, 0, 1, 0, 0]);
    expect(_activityBucketCount()).toBe(0);
  });

  it("drops a deleted project's bucket without affecting the others", async () => {
    recordActivity(sample());
    recordActivity(sample({ projectId: P2 }));
    execute.mockRejectedValueOnce(fkError());
    await flushSecurityActivity();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(_activityBucketCount()).toBe(0);
  });

  it("drops a bucket whose project cannot be resolved", async () => {
    resetDbResolver();
    setDbResolver(async () => { throw new Error("unknown project"); });
    recordActivity(sample());
    await flushSecurityActivity();
    expect(_activityBucketCount()).toBe(0);
  });

  it("logs one message-only error per failed flush, however many buckets failed", async () => {
    recordActivity(sample());
    recordActivity(sample({ projectId: P2 }));
    execute.mockRejectedValue(new Error("connection reset"));
    await flushSecurityActivity();
    expect(loggedErrors()).toEqual(["security activity flush failed"]);
    execute.mockResolvedValue([]);
  });
});
