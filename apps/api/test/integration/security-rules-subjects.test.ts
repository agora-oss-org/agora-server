// Integration: which address becomes which flag subject is decided in SQL (so that skipped rows never use
// up a rule's limit) and again in TypeScript. This holds the two together, on real Postgres.
import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getDb } from "../../src/db/index.js";
import { ipGroupExpr, ipSubject, isSubjectIp, normalizeIpSubject } from "../../src/lib/security-rules/subjects.js";

it.each([
  "203.0.113.9", "8.8.8.8", "9.255.255.255", "10.0.0.0", "10.0.0.222", "10.255.255.255", "11.0.0.0",
  "172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0", "192.167.255.255", "192.168.0.0", "192.169.0.0",
  "126.255.255.255", "127.0.0.1", "128.0.0.0", "169.253.0.1", "169.254.0.1", "169.255.0.1",
  "100.63.255.255", "100.64.0.0", "100.127.255.255", "100.128.0.0", "0.0.0.0", "0.255.255.255", "1.0.0.0", "255.255.255.255",
  "::", "::1", "::2", "::1.2.3.4", "0:0:0:1::1", "::ffff:203.0.113.9", "::ffff:cb00:7109", "::ffff:10.0.0.222", "::ffff:255.255.255.255",
  "::fffe:203.0.113.9", "fe7f::1", "fe80::1", "febf:ffff::1", "fec0::1", "fbff::1", "fc00::1", "fdff:ffff::1", "fe00::1",
  "2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:3::1", "2001:db8::1", "2001:db8:0:1::1",
  "2001:0:0:1::1", "2001:0:1::1", "1:0:0:2:3:0:0:4", "64:ff9b::203.0.113.9",
])("SQL and TypeScript agree on %s", async (address) => {
  const ip = sql`${address}::text::inet`;
  const [row] = await getDb().execute<{ subject: string; ok: boolean }>(
    sql`select ${ipGroupExpr(ip)} as "subject", ${isSubjectIp(ip)} as "ok"`);
  expect(row!.ok ? ipSubject(row!.subject) : null).toEqual(normalizeIpSubject(address));
});

it("a missing address is never a subject", async () => {
  const rows = await getDb().execute(sql`select 1 where ${isSubjectIp(sql`null::inet`)}`);
  expect(rows).toHaveLength(0);
});
