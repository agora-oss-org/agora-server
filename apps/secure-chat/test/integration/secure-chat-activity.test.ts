// Integration: the delivery service counts who connects, from where and how often in
// `security_activity_hourly` — and never which conversation, MLS group or device was involved.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { getDb } from "@agora/core/db";
import { securityActivityHourly } from "@agora/core/db/schema";
import { _resetSecurityActivity, flushSecurityActivity } from "@agora/core/lib/security-activity";
import { api, base, createProject, createUser, deleteProject } from "./helpers.js";
import { b64d, b64e, claimKeyPackage, enc, provisionDevice } from "./secure-helpers.js";

const IP = "203.0.113.24";
const headers = { "x-forwarded-for": IP };

describe("secure-chat activity counters (integration)", () => {
  let projectId: string;
  let alice: { id: string; token: string };
  let bob: { id: string; token: string };

  beforeAll(async () => {
    projectId = await createProject();
    alice = await createUser(projectId);
    bob = await createUser(projectId);
  });
  beforeEach(() => {
    _resetSecurityActivity();
  });
  afterAll(async () => {
    _resetSecurityActivity();
    if (projectId) await deleteProject(projectId);
  });

  it("counts requests per account and IP without recording any conversation, group or device id", async () => {
    // Setup requests go through the app too (with no forwarded address), so they are counted as well.
    const aliceDev = await provisionDevice(projectId, alice, "alice-activity-device");
    const bobDev = await provisionDevice(projectId, bob, "bob-activity-device");
    const claim = await claimKeyPackage(projectId, alice, bobDev.rowId);
    const { group, welcomes } = await aliceDev.crypto.createGroup({
      initialMembers: [{ deviceId: bobDev.deviceId, keyPackage: b64d(claim.keyPackage!) }],
    });
    const mlsGroupId = b64e(group.mlsGroupId);

    const secure = `${base(projectId)}/secure-chat`;
    const created = await api("POST", `${secure}/conversations`, {
      token: alice.token,
      headers,
      body: {
        type: "dm",
        mlsGroupId,
        memberUserIds: [bob.id],
        welcomes: [{ targetDeviceId: bobDev.rowId, payload: b64e(welcomes[0]!.payload), epoch: "0" }],
      },
    });
    expect(created.status).toBe(201);
    const conversationId: string = created.body.id;

    const { ciphertext, epoch } = await aliceDev.crypto.encryptMessage(group, enc.encode("hello"));
    const sent = await api("POST", `${secure}/conversations/${conversationId}/messages`, {
      token: alice.token,
      headers,
      body: { ciphertext: b64e(ciphertext), epoch: epoch.toString(), senderDeviceId: aliceDev.rowId },
    });
    expect(sent.status).toBe(201);

    for (const path of [
      `/conversations/${conversationId}`,
      `/conversations/${conversationId}/messages`,
      `/devices/${aliceDev.rowId}/key-packages/count`,
    ]) {
      expect((await api("GET", `${secure}${path}`, { token: alice.token, headers })).status).toBe(200);
    }
    expect((await api("GET", `${secure}/conversations/${conversationId}`, { headers })).status).toBe(401);

    await flushSecurityActivity();

    const rows = await getDb()
      .select().from(securityActivityHourly).where(eq(securityActivityHourly.projectId, projectId));
    const fromIp = rows.filter((r) => r.ip === IP);
    // Summed, so an hour rollover mid-test can't split them.
    const total = (profileId: string | null, isWrite: boolean, key: "requests" | "denied") =>
      fromIp.filter((r) => r.profileId === profileId && r.isWrite === isWrite).reduce((n, r) => n + r[key], 0);
    expect(total(alice.id, true, "requests")).toBe(2);
    expect(total(alice.id, false, "requests")).toBe(3);
    expect(total(null, false, "requests")).toBe(1);
    expect(total(null, false, "denied")).toBe(1);
    expect(new Set(fromIp.map((r) => r.profileId))).toEqual(new Set([alice.id, null]));

    const other = await getDb().execute<{ n: number }>(sql`
      select count(*)::int as n from security_activity_hourly
      where project_id = ${projectId}::uuid and route_class <> 'secure-chat'`);
    expect(other[0]!.n).toBe(0);

    // Whole rows as text, so a column added later is scanned too.
    const dumped = await getDb().execute<{ line: string }>(sql`
      select a::text as line from security_activity_hourly a where a.project_id = ${projectId}::uuid`);
    const dump = dumped.map((r) => r.line).join("\n");
    expect(dump).toContain(alice.id); // the scan sees real values
    for (const secret of [
      conversationId, mlsGroupId, Buffer.from(group.mlsGroupId).toString("hex"), sent.body.id as string,
      aliceDev.rowId, aliceDev.deviceId, bobDev.rowId, bobDev.deviceId,
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});
