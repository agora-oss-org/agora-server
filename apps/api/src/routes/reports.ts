// /v7/:projectId/reports/*
import { Hono } from "hono";
import { and, eq, isNull, isNotNull, desc, count, inArray } from "drizzle-orm";
import type { Variables } from "../http/context.js";
import { requireAuth } from "../middleware/auth.js";
import { getDb } from "../db/index.js";
import { logger } from "../lib/logger.js";
import { reports, entities, comments } from "../db/schema/index.js";
import { readPagination, paginate } from "../http/envelope.js";
import { shapeReport, loadReportParticipants } from "../lib/shape.js";
import { parseBody, createReportSchema, moderatedReportsQuerySchema } from "../lib/validation.js";
import { ApiError, Errors } from "../http/errors.js";
import { isProjectAdmin, requireProjectAdmin } from "../lib/project-roles.js";
import { spaceRepGate } from "../middleware/space-rep.js";
import { enrichSpaceReputation } from "../lib/space-reputation-enrich.js";
import { removedPolicy } from "../lib/moderation-visibility.js";
import { fileMessageReport, listModeratedReports, moderatedSpaceIds, notAboutOwnMessage, openReportedFile, resolveMessageReport, safeContentType, type ReportHandler } from "../lib/reports.js";

// Narrow a base report condition to what the caller may see: project admins (operator ‖ owner ‖ admin)
// see everything; everyone else is limited to reports in spaces they moderate. `empty: true` means "no
// visible reports" (a non-admin who moderates nothing) — the caller should short-circuit to an empty page.
// Nobody, admin or not, sees a report about their own chat message (lib/reports.ts).
async function scopeReports(c: any, base: ReturnType<typeof and>): Promise<{ where: ReturnType<typeof and>; empty: boolean }> {
  base = and(base, notAboutOwnMessage(c.var.auth.userId));
  if (isProjectAdmin(c.var.auth)) return { where: base, empty: false };
  const spaceIds = await moderatedSpaceIds(c.var.projectId, c.var.auth.userId);
  if (spaceIds.length === 0) return { where: base, empty: true };
  return { where: and(base, inArray(reports.spaceId, spaceIds)), empty: false };
}

/** The caller, for the reads that serve a reported message's words and files (lib/reports.ts). */
async function reportHandler(c: any): Promise<ReportHandler> {
  const viewer = { userId: c.var.auth.userId, policy: await removedPolicy(c) };
  return {
    viewer, mayOpenFiles: !c.var.auth.settingsReadonly,
    spaceIds: isProjectAdmin(c.var.auth) ? null : await moderatedSpaceIds(c.var.projectId, viewer.userId),
  };
}

export const reportRoutes = new Hono<{ Variables: Variables }>()
  .use("*", spaceRepGate("context"))
  .post("/", requireAuth, async (c) => {
    const body = parseBody(createReportSchema, await c.req.json().catch(() => ({})), "reports");
    if (body.targetType === "message") {
      const { report, created } = await fileMessageReport({
        projectId: c.var.projectId, reporter: { userId: c.var.auth!.userId, policy: await removedPolicy(c) },
        messageId: body.targetId, reason: body.reason, details: body.details,
      });
      logger.debug({ projectId: c.var.projectId, reportId: report.id, messageId: report.targetId, spaceId: report.spaceId, created }, "report: chat message");
      return c.json(shapeReport(report), created ? 201 : 200);
    }
    const [row] = await getDb().insert(reports).values({
      projectId: c.var.projectId,
      reporterId: c.var.auth!.userId,
      targetType: body.targetType,
      targetId: body.targetId,
      reason: body.reason,
      details: body.details,
      spaceId: body.spaceId,
    }).returning();
    logger.info({ projectId: c.var.projectId, reportId: row!.id, reporterId: c.var.auth!.userId, targetType: body.targetType, targetId: body.targetId, spaceId: body.spaceId ?? null, reason: body.reason }, "report: filed");
    return c.json(await enrichSpaceReputation(c, shapeReport(row!)), 201);
  })
  // Open (unresolved) reports — the moderation inbox. A project admin (operator ‖ owner ‖ admin) sees
  // every unresolved report in the project (incl. project-level reports with no space); a plain
  // space-moderator sees only those filed against content in spaces they own or moderate. Newest first.
  .get("/pending", requireAuth, async (c) => {
    const { page, limit, offset } = readPagination(c);
    const { where, empty } = await scopeReports(c, and(eq(reports.projectId, c.var.projectId), isNull(reports.resolvedAt)));
    if (empty) return c.json(paginate([], 0, page, limit));
    const [{ n } = { n: 0 }] = await getDb().select({ n: count() }).from(reports).where(where);
    const rows = await getDb().select().from(reports).where(where)
      .orderBy(desc(reports.createdAt)).limit(limit).offset(offset);
    const { authorByReport, reporterByReport } = await loadReportParticipants(c.var.projectId, rows);
    const data = rows.map((r) => shapeReport(r, { author: authorByReport.get(r.id), reporter: reporterByReport.get(r.id) }));
    return c.json(await enrichSpaceReputation(c, paginate(data, n, page, limit)));
  })
  // The SDK's useFetchModeratedReports: one item per target with everyone who reported it, open or
  // handled, for the spaces the caller moderates (project admins: every space). A reported chat message
  // comes in full even when its author has deleted it, so this must stay closed to everyone else.
  .get("/moderated", requireAuth, async (c) => {
    const { page, limit, offset } = readPagination(c);
    const query = parseBody(moderatedReportsQuerySchema, c.req.query(), "reports");
    const handler = await reportHandler(c);
    const { spaceIds } = handler;
    if (spaceIds && query.spaceId && !spaceIds.includes(query.spaceId.toLowerCase())) {
      throw Errors.forbidden("reports/forbidden", "Moderator access required for this space");
    }
    const { data, total } = await listModeratedReports({ ...handler, projectId: c.var.projectId, query, limit, offset });
    return c.json(await enrichSpaceReputation(c, paginate(data, total, page, limit)));
  })
  // The bytes of a reported chat message's file, for whoever /moderated shows the report to. A deleted or removed
  // message's file is at an address nobody may learn, so it goes through here: never a redirect, never an address.
  // It is a stranger's upload, so the browser is told to save it and to run nothing in it.
  .get("/:id/files/:fileId", requireAuth, async (c) => {
    const { body, size, mimeType } = await openReportedFile({
      ...(await reportHandler(c)), projectId: c.var.projectId, reportId: c.req.param("id"), fileId: c.req.param("fileId"), gone: c.req.raw.signal,
    }).catch((err: unknown) => {
      if (err instanceof ApiError && (err.status === 429 || err.status === 503)) c.header("Retry-After", "10");
      throw err;
    });
    logger.info("a reported message's file was opened for review");
    const head = c.req.raw.method === "HEAD";
    if (head) await body.cancel();
    return c.body((head ? null : body) as typeof body, 200, {
      "Content-Type": safeContentType(mimeType),
      ...(size === null ? {} : { "Content-Length": String(size) }),
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
  })
  // Resolved reports, one row per report — same role scope as the pending queue. Most-recently-resolved
  // first. The admin app's list; /moderated served this before it followed the SDK.
  .get("/resolved", requireAuth, async (c) => {
    const { page, limit, offset } = readPagination(c);
    const { where, empty } = await scopeReports(c, and(eq(reports.projectId, c.var.projectId), isNotNull(reports.resolvedAt)));
    if (empty) return c.json(paginate([], 0, page, limit));
    const [{ n } = { n: 0 }] = await getDb().select({ n: count() }).from(reports).where(where);
    const rows = await getDb().select().from(reports).where(where)
      .orderBy(desc(reports.resolvedAt)).limit(limit).offset(offset);
    const { authorByReport, reporterByReport } = await loadReportParticipants(c.var.projectId, rows);
    const data = rows.map((r) => shapeReport(r, { author: authorByReport.get(r.id), reporter: reporterByReport.get(r.id) }));
    return c.json(await enrichSpaceReputation(c, paginate(data, n, page, limit)));
  })
  // Project-admin-gated (operator ‖ owner ‖ admin): action a report by id, regardless of space. The
  // space-scoped flow (PATCH /spaces/:id/.../moderation + /spaces/:id/reports/...) needs a spaceId, so
  // PROJECT-LEVEL reports (no space) can't be resolved there. A project admin has the project-wide
  // god-view, so they moderate the target + resolve the report here in one call. action: removed |
  // approved | dismiss (dismiss resolves without touching the content). Mirrors the space moderation fields.
  .patch("/:id/resolve", requireAuth, async (c) => {
    requireProjectAdmin(c);
    const body = (await c.req.json().catch(() => ({}))) as { action?: string; reason?: string };
    if (body.action !== "removed" && body.action !== "approved" && body.action !== "dismiss") {
      throw Errors.badRequest("reports/invalid-action", "action must be removed, approved, or dismiss", "action");
    }
    const action = body.action as "removed" | "approved" | "dismiss"; // validated above
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason : undefined;

    const [report] = await getDb().select().from(reports)
      .where(and(eq(reports.projectId, c.var.projectId), eq(reports.id, c.req.param("id")), notAboutOwnMessage(c.var.auth!.userId))).limit(1);
    if (!report) throw Errors.notFound("reports/not-found", "Report not found");

    if (action !== "dismiss") {
      const mod = {
        moderationStatus: action, moderationReason: reason, moderatedAt: new Date(),
        moderatedById: c.var.auth!.userId, moderatedByType: "user" as const,
      };
      if (report.targetType === "entity") {
        await getDb().update(entities).set(mod).where(and(eq(entities.projectId, c.var.projectId), eq(entities.id, report.targetId)));
      } else if (report.targetType === "comment") {
        await getDb().update(comments).set(mod).where(and(eq(comments.projectId, c.var.projectId), eq(comments.id, report.targetId)));
      }
    }
    if (report.targetType === "message") {
      // `approved` keeps the message, which is a dismissal: it never restores a removed one, because the SDK
      // has no event for that and open chats would not show it again.
      await resolveMessageReport(c.var.projectId, report, c.var.auth!.userId, action === "removed", reason ?? null);
    } else await getDb().update(reports).set({ resolvedAt: new Date(), resolvedById: c.var.auth!.userId, resolution: action === "dismiss" ? "dismissed" : "actioned" })
      .where(and(eq(reports.projectId, c.var.projectId), eq(reports.id, report.id)));
    logger.info({ projectId: c.var.projectId, reportId: report.id, actorId: c.var.auth!.userId, action, targetType: report.targetType, targetId: report.targetId }, "report: resolved by project admin");
    return c.json({ success: true });
  });
