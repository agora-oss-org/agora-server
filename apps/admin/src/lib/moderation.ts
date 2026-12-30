// Moderation data access. Listing the queues uses the role-scoped /reports endpoints; taking action
// uses the space-scoped moderation + report-resolution endpoints (so a report must carry a spaceId).
import type { ModeratedReport, PaginatedResponse, Report, ReportedFile, Entity, Comment, ReportTargetType, User, UserSummary } from "@agora-server/contract";
import { ApiError, api, apiBlob } from "./api";
import { PUBLIC_APP_URL } from "../config";

/** Display label for a poster/flagger: @username → name → "—". */
export function displayName(u: UserSummary | null | undefined): string {
  if (!u) return "—";
  if (u.username) return `@${u.username}`;
  return u.name || "—";
}

export type ReportStatus = "pending" | "moderated";
export type ModerationDecision = "approved" | "removed";

export const reportsKey = (status: ReportStatus, page: number) => ["reports", status, page] as const;

export function listReports(status: ReportStatus, page: number) {
  // One row per report. /reports/moderated is the SDK's list: grouped by target, open ones included.
  return api<PaginatedResponse<Report>>(status === "moderated" ? "/reports/resolved" : "/reports/pending", { query: { page } });
}

/** Fetch a moderatable target's content by type + id (for the review panels). Only entity/comment
 *  are loadable today. Shape asymmetry: GET /entities/:id returns the entity bare, but GET
 *  /comments/:id wraps it as `{ comment }` (the SDK's useFetchComment contract) — unwrap the comment. */
export function getTargetContent(targetType: ReportTargetType, targetId: string): Promise<Entity | Comment | null> {
  if (targetType === "entity") return api<Entity>(`/entities/${targetId}`);
  if (targetType === "comment")
    return api<{ comment: Comment }>(`/comments/${targetId}`).then((r) => r.comment);
  return Promise.resolve(null); // message (and anything else) isn't loadable here
}

/** A reported chat message as the ReviewDialog shows it: the words that were reported. */
export interface ReportedMessage {
  content: string | null;
  gif?: unknown;
  reportedFiles?: ReportedFile[]; // without an address: see openReportedFile
  reportId?: string;
  user?: User | null;
  moderationStatus?: string | null;
  notes: string[]; // what became of it since
}
export type ReviewTarget = Entity | Comment | ReportedMessage;

/** What one report on a message shows: that reporter's snapshot, then what changed since. */
export function reportedMessage(item: ModeratedReport, reportId: string): ReportedMessage | null {
  const snapshot = item.userReports.find((r) => r.id === reportId)?.snapshot ?? item.snapshot;
  const target = item.target as Partial<ReportedMessage> | null;
  const state = item.targetState;
  if (!snapshot && !target) return null;
  const content = snapshot ? snapshot.content : (target?.content ?? null);
  const notes: string[] = [];
  if (state?.gone) notes.push("The message no longer exists. This is what was reported.");
  if (state && !state.gone && state.content !== content) notes.push(`Edited. It now reads: ${state.content || "(no text)"}`);
  if (state?.deleted) notes.push("Deleted by its author.");
  if (state?.removed) notes.push("Already removed by a moderator.");
  // `target.files` (a message still in the chat has it) is left out: every file goes through the API.
  return {
    user: target?.user, moderationStatus: target?.moderationStatus, content, gif: snapshot ? snapshot.gif : target?.gif, notes,
    reportedFiles: item.files ?? [], reportId,
  };
}

// The only types drawn in the page. Anything else is a download: a stranger's file must not open in the admin app.
const DRAWABLE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
export const isDrawable = (file: ReportedFile): boolean => DRAWABLE.has(file.mimeType ?? "");

/** The bytes of a reported message's file, through the API: a deleted message's file has no address to give. A file
 *  to save comes back as plain bytes, so that a browser never runs it, whatever it is. */
export async function openReportedFile(reportId: string, file: ReportedFile, signal?: AbortSignal): Promise<Blob> {
  const blob = await apiBlob(`/reports/${reportId}/files/${file.id}`, { signal });
  return isDrawable(file) && DRAWABLE.has(blob.type) ? blob : new Blob([blob], { type: "application/octet-stream" });
}

let lastPicture: Promise<void> = Promise.resolve();

/** openReportedFile() for the pictures of a dialog, which all load at once: one after the other, because the API reads
 *  only a few at a time for one person. A file being saved is not in this queue, so it holds up no picture. */
export async function openReportedPicture(reportId: string, file: ReportedFile, signal?: AbortSignal): Promise<Blob> {
  const before = lastPicture;
  let done = () => {};
  lastPicture = new Promise<void>((resolve) => { done = resolve; });
  await before;
  try {
    signal?.throwIfAborted();
    return await openReportedFile(reportId, file, signal);
  } finally { done(); }
}

/** Fetch the reported target (for the report ReviewDialog). A chat message's words come from the
 *  moderated-reports list, the only read that has them; it holds no direct or group messages. */
export async function getReportTarget(report: Report): Promise<ReviewTarget | null> {
  if (report.targetType !== "message") return getTargetContent(report.targetType, report.targetId);
  if (!report.spaceId) return null;
  const { data } = await api<PaginatedResponse<ModeratedReport>>("/reports/moderated", {
    query: { spaceId: report.spaceId, targetType: "message", targetId: report.targetId, limit: 100 },
  });
  const item = data.find((d) => d.userReports.some((r) => r.id === report.id));
  return item ? reportedMessage(item, report.id) : null;
}

/**
 * Deep link from a report to the reported content in the consumer/demo app (PUBLIC_APP_URL). The demo reads
 * `?entity=<id>[&comment=<id>]` off its URL. For a comment we need its parent `entityId`, which only
 * comes from the loaded target — so this returns null until the comment target is available.
 */
export function contentDeepLink(
  targetType: ReportTargetType,
  targetId: string,
  target: ReviewTarget | null,
): string | null {
  let entityId: string | undefined;
  let commentId: string | undefined;
  if (targetType === "entity") {
    entityId = targetId;
  } else if (targetType === "comment") {
    entityId = (target as Comment | null)?.entityId; // parent entity — needs the loaded comment
    commentId = targetId;
  }
  if (!entityId) return null;
  try {
    const url = new URL(PUBLIC_APP_URL);
    url.searchParams.set("entity", entityId);
    if (commentId) url.searchParams.set("comment", commentId);
    return url.toString();
  } catch {
    return null; // malformed PUBLIC_APP_URL
  }
}

/** Deep link from a report to the reported content in the consumer/demo app. */
export function reportDeepLink(report: Report, target: ReviewTarget | null): string | null {
  return contentDeepLink(report.targetType, report.targetId, target);
}

// ── space-scoped actions ──────────────────────────────────────────────────────
function moderateContent(spaceId: string, report: Report, status: ModerationDecision, reason?: string) {
  const kind = report.targetType === "comment" ? "comments" : "entities";
  return api(`/spaces/${spaceId}/${kind}/${report.targetId}/moderation`, {
    method: "PATCH",
    body: { status, ...(reason ? { reason } : {}) },
  });
}

function resolveReports(spaceId: string, report: Report) {
  const kind = report.targetType === "comment" ? "comment" : "entity";
  return api(`/spaces/${spaceId}/reports/${kind}/${report.targetId}`, { method: "PATCH" });
}

function resolveDirectly(report: Report, action: ModerationDecision | "dismiss", reason?: string) {
  return api(`/reports/${report.id}/resolve`, { method: "PATCH", body: { action, ...(reason ? { reason } : {}) } });
}

/**
 * Apply a moderation decision to a reported item and resolve the report in one go.
 * - "removed"/"approved" → moderate the content, then mark the report resolved.
 * - "dismiss"            → resolve the report without touching the content.
 * Space-scoped reports go through the space endpoints (role-checked). Project-level reports (no
 * space) use the operator-only /reports/:id/resolve endpoint (operators have the god-view).
 */
export async function actOnReport(report: Report, action: ModerationDecision | "dismiss", reason?: string) {
  if (report.spaceId && report.targetType === "message") {
    // One call does both. Keeping a message is dismissing its report: there is nothing to approve.
    try {
      await api(`/spaces/${report.spaceId}/chat/reports/${report.id}`, {
        method: "PATCH",
        body: action === "removed" ? { actions: ["remove-message"], ...(reason ? { reason } : {}) } : { actions: ["dismiss"], ...(reason ? { summary: reason } : {}) },
      });
      return;
    } catch (err) {
      // A deleted space has no routes, but its reports stay in the queue: a project admin closes them below.
      if (!(err instanceof ApiError && err.status === 404 && err.code === "spaces/not-found")) throw err;
    }
    await resolveDirectly(report, action, reason);
    return;
  }
  if (report.spaceId) {
    if (action !== "dismiss") await moderateContent(report.spaceId, report, action, reason);
    await resolveReports(report.spaceId, report);
    return;
  }
  await resolveDirectly(report, action, reason);
}
