// Client-IP derivation shared by the rate limiter and the signal ledger.
import { isIP } from "node:net";

/**
 * Real client IP for limiting. Trusted proxies append the peer to the RIGHT of X-Forwarded-For, so we
 * read `trustedHops` from the right — never the client-controlled left-most value. Falls back to
 * X-Real-IP, then "unknown", when XFF has fewer hops than expected (don't trust a short/forged chain).
 */
export function clientIp(xff: string | undefined, realIp: string | undefined, trustedHops: number): string {
  const hops = Math.max(1, Math.trunc(trustedHops) || 1);
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= hops) return parts[parts.length - hops]!;
  }
  return realIp?.trim() || "unknown";
}

/**
 * The client IP as storable evidence: `clientIp`'s choice, normalised, or null when it isn't a real
 * address (so "unknown" or a junk header value is never recorded). No socket-peer fallback. Never throws.
 */
export function ledgerIp(xff: string | undefined, realIp: string | undefined, trustedHops: number): string | null {
  let ip = clientIp(xff, realIp, trustedHops).trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  ip = ip.replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/, "$1");
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  // isIP() accepts an IPv6 zone id ("fe80::1%eth0") but Postgres `inet` rejects it — treat as unusable.
  return isIP(ip) && !ip.includes("%") ? ip : null;
}
