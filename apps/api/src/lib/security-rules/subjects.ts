// What a flag is about, and how an address becomes a subject: IPv4 is the single address; IPv6 is its /64,
// because one customer can rotate freely inside it; an IPv4-mapped IPv6 address is the IPv4 address.
// Rules decide this in SQL, wherever they filter, group, compare or count addresses. `normalizeIpSubject`
// makes the same decisions in TypeScript (test/integration/security-rules-subjects.test.ts compares them).
import { BlockList, isIP } from "node:net";
import { sql, type SQL } from "drizzle-orm";
import type { Subject } from "./types.js";

/** Private, loopback, link-local, CGNAT and unspecified: never a subject. Seeing one means the proxy
 *  chain is mis-set. `::/64` stands for `::1` and `::`, whose network it is; no public address is in it. */
const NEVER_A_SUBJECT = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
  "::/64", "fc00::/7", "fe80::/10",
] as const;

// One list per family: a BlockList sees an IPv4 address as `::ffff:a.b.c.d` too, which is inside `::/64`.
const neverASubject = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const cidr of NEVER_A_SUBJECT) {
  const [network, bits] = cidr.split("/") as [string, string];
  const family = isIP(network) === 6 ? "ipv6" : "ipv4";
  neverASubject[family].addSubnet(network, Number(bits), family);
}

/** The `inet` two addresses share when they count as one source. */
export const ipNetwork = (ip: SQL): SQL => sql`(case
  when family(${ip}) = 4 then set_masklen(${ip}, 32)
  when ${ip} <<= '::ffff:0:0/96'::inet then '0.0.0.0'::inet + (${ip} - '::ffff:0:0'::inet)
  else network(set_masklen(${ip}, 64))::inet end)`;

/** Rows whose address can be a subject. Applied in SQL so that skipped rows never use up the limit. */
export const isSubjectIp = (ip: SQL): SQL =>
  sql`(${ip} is not null and not ${ipNetwork(ip)} <<= any(${`{${NEVER_A_SUBJECT.join(",")}}`}::text::inet[]))`;

/** The text rows are grouped by; its value goes to `ipSubject`. */
export const ipGroupExpr = (ip: SQL): SQL => sql`abbrev(${ipNetwork(ip)})`;

/** Names a value of `ipGroupExpr`. For an address from elsewhere use `normalizeIpSubject`. */
export const ipSubject = (group: string): Subject =>
  ({ subjectType: group.includes("/") ? "ip_range" : "ip", subjectValue: group });

/** Lower-case, zero-compressed IPv6 text, as Postgres writes a /64. */
const canonicalIpv6 = (ip: string): string => new URL(`http://[${ip}]/`).hostname.slice(1, -1);

function ipv6Groups(canonical: string): string[] {
  const [head = "", tail] = canonical.split("::");
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  return [...before, ...Array<string>(8 - before.length - after.length).fill("0"), ...after];
}

/** The subject an address belongs to, or null when it can't be one or is not an address. */
export function normalizeIpSubject(ip: string): Subject | null {
  const family = isIP(ip);
  if (family === 0 || ip.includes("%")) return null; // isIP accepts a zone id, `inet` does not
  if (family === 4) return neverASubject.ipv4.check(ip, "ipv4") ? null : ipSubject(ip);

  const canonical = canonicalIpv6(ip);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    return normalizeIpSubject([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  if (neverASubject.ipv6.check(canonical, "ipv6")) return null;
  return ipSubject(`${canonicalIpv6(`${ipv6Groups(canonical).slice(0, 4).join(":")}::`)}/64`);
}

export const profileSubject = (id: string): Subject => ({ subjectType: "profile", subjectValue: id });
export const emailSubject = (email: string): Subject => ({ subjectType: "email", subjectValue: email });
export const emailDomainSubject = (domain: string): Subject => ({ subjectType: "email_domain", subjectValue: domain });
