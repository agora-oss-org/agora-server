// Integration: the signal-ledger event recorder against real Postgres — a valid row lands intact, and
// a rejected write reports false instead of throwing (a ledger failure must never fail a request).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { buildSecurityEventRow, writeSecurityEvent } from "@agora/core/lib/security-events";
import { logger } from "@agora/core/lib/logger";
import { createProject, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { securityEvents } from "../../src/db/schema/index.js";

const rowFor = (projectId: string) => buildSecurityEventRow(
  { projectId, ip: "2001:db8::7", userAgent: "agent/1", service: "api" },
  {
    type: "login", outcome: "failure", profileId: randomUUID(), identifier: "Jane@Example.com",
    detail: { reason: "invalid-credentials", method: "password" },
  },
);

describe("security event recorder (integration)", () => {
  let projectId: string;

  beforeAll(async () => {
    projectId = await createProject();
  });
  afterAll(async () => {
    await deleteProject(projectId);
  });

  it("writes a readable row", async () => {
    const row = rowFor(projectId);
    expect(await writeSecurityEvent(getDb(), row)).toBe(true);

    const rows = await getDb().select().from(securityEvents).where(eq(securityEvents.projectId, projectId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ...row, identifier: "jane@example.com" });
  });

  it("resolves false, without throwing, when the database rejects the row", async () => {
    const unknownProject = randomUUID();
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    expect(await writeSecurityEvent(getDb(), rowFor(unknownProject))).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
    const rows = await getDb().select().from(securityEvents).where(eq(securityEvents.projectId, unknownProject));
    expect(rows).toHaveLength(0);
  });
});
