// Counts each /v7 request into the signal ledger's hourly activity buckets (lib/security-activity.ts).
// Mount it OUTSIDE the rate limiter so 429s are counted. All work happens after next(), in memory.
import type { MiddlewareHandler } from "hono";
import type { Variables } from "../http/context.js";
import { ledgerIp } from "../lib/client-ip.js";
import { env } from "../lib/env.js";
import { logger } from "../lib/logger.js";
import {
  isKnownProject,
  noteKnownProject,
  projectIdFromPath,
  recordActivity,
  routeClass,
} from "../lib/security-activity.js";
import { ledgerAccount } from "../lib/security-events.js";

const READ_METHODS = new Set(["GET", "HEAD"]);

/** The path's project id, unless this process never resolved it — made-up ids must not mint buckets. */
function knownProjectInPath(path: string): string | null {
  const projectId = projectIdFromPath(path);
  return projectId && isKnownProject(projectId) ? projectId : null;
}

export function countActivity(): MiddlewareHandler<{ Variables: Variables }> {
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    try {
      await next();
    } finally {
      try {
        if (c.var.projectId) noteKnownProject(c.var.projectId);
        // Rejected before resolution (e.g. a 429) → the path's id; root-mounted routes → the token's.
        const projectId = c.var.projectId ?? c.var.auth?.projectId ?? knownProjectInPath(c.req.path);
        if (projectId) {
          recordActivity({
            projectId,
            profileId: ledgerAccount(c.var.auth, projectId) ?? c.var.ledgerProfileId ?? null,
            ip: ledgerIp(c.req.header("x-forwarded-for"), env.RATE_LIMIT_TRUSTED_HOPS),
            routeClass: routeClass(c.req.path),
            isWrite: !READ_METHODS.has(c.req.method),
            status: c.res.status,
          });
        }
      } catch (err) {
        // A ledger failure never fails the request.
        logger.error("counting security activity failed");
        logger.debug({ err }, "counting security activity failed");
      }
    }
  };
}
