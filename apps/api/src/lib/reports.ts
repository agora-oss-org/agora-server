// Reports: who sees which, filing one on a chat message, the SDK's moderated-reports list, and handling
// a chat report.
//
// Two rules hold everywhere here:
//  - A report on a message in a space's chat belongs to that space's moderators. One on a direct or group
//    message has no space and belongs to project admins.
//  - The person whose message was reported never sees the report, even when they moderate the space (or the
//    project): it names the reporter. To them it does not exist, in lists and by id.
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { handleChatReportSchema, ModeratedReport, moderatedReportsQuerySchema } from "@agora-server/contract";
import { Errors } from "../http/errors.js";
import { getDb } from "../db/index.js";
import { chatMessages, conversations, reports, spaceMembers, spaces } from "../db/schema/index.js";
import { emitToConversation } from "../realtime/socket.js";
import { findConversationAccess } from "./conversation-access.js";
import { endSpaceMembership, type Tx } from "./conversation-membership.js";
import { hydrateMessages, type MessageViewer, type ShapedMessage } from "./chat-messages.js";
import { shouldHide } from "./moderation-visibility.js";
import { loadReportParticipants, shapeReport, shapeSpace } from "./shape.js";
import { assertMayBan, writeBan } from "./space-bans.js";
import type { BanActor } from "./space-member-transitions.js";

export type ReportRow = typeof reports.$inferSelect;
type MessageRow = typeof chatMessages.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── who sees what ───────────────────────────────────────────────────────────

/** The live spaces a user moderates: those they own, and those where they are an ACTIVE admin/moderator. */
export async function moderatedSpaceIds(projectId: string, userId: string): Promise<string[]> {
  const [owned, member] = await Promise.all([
    getDb().select({ id: spaces.id }).from(spaces)
      .where(and(eq(spaces.projectId, projectId), eq(spaces.userId, userId), isNull(spaces.deletedAt))),
    getDb().select({ id: spaceMembers.spaceId }).from(spaceMembers)
      .innerJoin(spaces, and(eq(spaces.id, spaceMembers.spaceId), isNull(spaces.deletedAt)))
      .where(and(
        eq(spaceMembers.projectId, projectId), eq(spaceMembers.userId, userId),
        eq(spaceMembers.status, "active"), inArray(spaceMembers.role, ["admin", "moderator"]),
      )),
  ]);
  return [...new Set([...owned.map((r) => r.id), ...member.map((r) => r.id)])];
}

/** WHERE condition on `reports`: leave out those about the viewer's own chat messages. */
export const notAboutOwnMessage = (viewerId: string): SQL => sql`not (${reports.targetType} = 'message' and exists (
  select 1 from chat_messages own where own.id = ${reports.targetId} and own.user_id = ${viewerId}::uuid))`;

// ─── filing ──────────────────────────────────────────────────────────────────

/**
 * Report a chat message. The reporter must be able to see it now: in its conversation, and the message
 * neither deleted nor removed by a moderator. With `conversationId` (the older route) the message must
 * also be in that conversation.
 *
 * Someone who already has an OPEN report on the message gets that one back, `created: false`. Once it is
 * resolved it is closed, and reporting the message again files a new one (as upstream does).
 */
export async function fileMessageReport(o: {
  projectId: string; reporter: MessageViewer; messageId: string; conversationId?: string; reason: string; details?: string;
}): Promise<{ report: ReportRow; created: boolean }> {
  const notFound = () => Errors.notFound("chat/message-not-found", "Message not found");
  if (!UUID_RE.test(o.messageId)) throw notFound();
  const [target] = await getDb().select({ conversationId: chatMessages.conversationId, type: conversations.type, spaceId: conversations.spaceId })
    .from(chatMessages).innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(
      eq(chatMessages.projectId, o.projectId), eq(chatMessages.id, o.messageId),
      ...(o.conversationId ? [eq(chatMessages.conversationId, o.conversationId)] : []),
    )).limit(1);
  if (!target) throw notFound();
  if (!(await findConversationAccess(o.projectId, target.conversationId, o.reporter.userId))) {
    throw Errors.forbidden("chat/not-a-member", "Not a member of this conversation");
  }
  // Only a space's own chat. A group can be created with any `spaceId`, and that must not hand its
  // messages to the space's moderators.
  const spaceId = target.type === "space" ? target.spaceId : null;

  return getDb().transaction(async (tx) => {
    // The lock makes a double tap run one after the other, so the second finds the first's report.
    const [msg] = await tx.select().from(chatMessages)
      .where(and(eq(chatMessages.projectId, o.projectId), eq(chatMessages.id, o.messageId))).limit(1).for("no key update");
    if (!msg || msg.userDeletedAt || shouldHide(o.reporter.policy, msg.moderationStatus)) throw notFound();
    if (msg.userId === o.reporter.userId) throw Errors.badRequest("reports/self-report", "You cannot report your own message");

    const [open] = await tx.select().from(reports).where(and(
      eq(reports.projectId, o.projectId), eq(reports.targetType, "message"), eq(reports.targetId, msg.id),
      eq(reports.reporterId, o.reporter.userId), isNull(reports.resolvedAt),
    )).orderBy(asc(reports.createdAt)).limit(1);
    if (open) {
      if (open.spaceId === spaceId) return { report: open, created: false };
      // Filed before reports on a space's chat carried the space: now its moderators get it.
      const [moved] = await tx.update(reports).set({ spaceId }).where(eq(reports.id, open.id)).returning();
      return { report: moved!, created: false };
    }
    const [row] = await tx.insert(reports).values({
      projectId: o.projectId, reporterId: o.reporter.userId, targetType: "message", targetId: msg.id,
      reason: o.reason, details: o.details, spaceId,
    }).returning();
    return { report: row!, created: true };
  });
}

// ─── the SDK's list ──────────────────────────────────────────────────────────

/** `reports` condition for one of the SDK's statuses. Nothing sets on-hold or escalated here. */
function statusSql(status: NonNullable<z.infer<typeof moderatedReportsQuerySchema>["status"]>): SQL {
  if (status === "pending") return isNull(reports.resolvedAt);
  if (status === "dismissed") return and(isNotNull(reports.resolvedAt), eq(reports.resolution, "dismissed"))!;
  if (status === "actioned") return and(isNotNull(reports.resolvedAt), sql`${reports.resolution} is distinct from 'dismissed'`)!;
  return sql`false`;
}

/** The reported messages by report id, in full even when deleted by their author. This is the ONLY read
 *  that serves a deleted message's content. The message must be in the chat of the report's own space. */
async function loadReportedMessages(projectId: string, rows: ReportRow[], viewer: MessageViewer): Promise<Map<string, ShapedMessage>> {
  const ids = [...new Set(rows.filter((r) => r.targetType === "message" && r.spaceId).map((r) => r.targetId))];
  if (ids.length === 0) return new Map();
  const found = await getDb().select({ m: chatMessages, spaceId: conversations.spaceId }).from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(eq(chatMessages.projectId, projectId), eq(conversations.type, "space"), inArray(chatMessages.id, ids)));
  const shaped = await hydrateMessages(projectId, found.map((f) => f.m), viewer, { review: true });
  const byId = new Map(found.map((f, i) => [f.m.id, { spaceId: f.spaceId, message: shaped[i]! }]));
  const out = new Map<string, ShapedMessage>();
  for (const r of rows) {
    const hit = r.targetType === "message" ? byId.get(r.targetId) : undefined;
    if (hit && hit.spaceId === r.spaceId) out.set(r.id, hit.message);
  }
  return out;
}

/**
 * One page of what the SDK's useFetchModeratedReports reads. An item is one target with everyone who
 * reported it: the reports open together, or handled together (they share `resolved_at`).
 * `spaceIds` null means every space (a project admin). Reports on direct and group messages are not
 * here: they have no space.
 */
export async function listModeratedReports(o: {
  projectId: string; viewer: MessageViewer; spaceIds: string[] | null;
  query: z.infer<typeof moderatedReportsQuerySchema>; limit: number; offset: number;
}): Promise<{ data: ModeratedReport[]; total: number }> {
  const { query } = o;
  if (o.spaceIds?.length === 0) return { data: [], total: 0 };
  const where = and(
    eq(reports.projectId, o.projectId),
    o.spaceIds ? inArray(reports.spaceId, o.spaceIds) : undefined,
    query.spaceId ? eq(reports.spaceId, query.spaceId) : undefined,
    query.targetType ? eq(reports.targetType, query.targetType) : undefined,
    query.status ? statusSql(query.status) : undefined,
    sql`not (${reports.targetType} = 'message' and ${reports.spaceId} is null)`,
    notAboutOwnMessage(o.viewer.userId),
  );
  const key = [reports.spaceId, reports.targetType, reports.targetId, reports.resolvedAt] as const;
  const groups = getDb().select({ one: sql`1`.as("one") }).from(reports).where(where).groupBy(...key).as("groups");
  const [{ n } = { n: 0 }] = await getDb().select({ n: count() }).from(groups);
  const opened = sql`min(${reports.createdAt})`;
  const page = await getDb().select({ ids: sql<string>`string_agg(${reports.id}::text, ',' order by ${reports.createdAt}, ${reports.id})` })
    .from(reports).where(where).groupBy(...key)
    .orderBy(query.sortBy === "old" ? asc(opened) : desc(opened), sql`min(${reports.id}::text)`)
    .limit(o.limit).offset(o.offset);
  const idGroups = page.map((g) => g.ids.split(","));
  if (idGroups.length === 0) return { data: [], total: n };

  const rows = await getDb().select().from(reports).where(and(eq(reports.projectId, o.projectId), inArray(reports.id, idGroups.flat())));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items = idGroups.map((ids) => ids.map((id) => byId.get(id)).filter((r): r is ReportRow => !!r)).filter((g) => g.length > 0);
  const firsts = items.map((g) => g[0]!);
  const spaceIds = [...new Set(firsts.map((r) => r.spaceId).filter((id): id is string => !!id))];
  const [participants, messages, spaceRows] = await Promise.all([
    loadReportParticipants(o.projectId, firsts),
    loadReportedMessages(o.projectId, firsts, o.viewer),
    spaceIds.length ? getDb().select().from(spaces).where(and(eq(spaces.projectId, o.projectId), inArray(spaces.id, spaceIds))) : [],
  ]);
  const spaceById = new Map(spaceRows.map((s) => [s.id, s]));

  const data = items.map((group): ModeratedReport => {
    const first = group[0]!;
    const space = first.spaceId ? spaceById.get(first.spaceId) : undefined;
    const base = shapeReport(first, { author: participants.authorByReport.get(first.id), reporter: participants.reporterByReport.get(first.id) });
    return {
      ...base,
      reporterCount: new Set(group.map((r) => r.reporterId ?? r.id)).size,
      userReports: group.map((r) => ({
        id: r.id, userId: r.reporterId, reason: r.reason, details: r.details, createdAt: r.createdAt.toISOString(),
      })),
      status: !first.resolvedAt ? "pending" : first.resolution === "dismissed" ? "dismissed" : "actioned",
      actionTaken: first.actionTaken,
      target: messages.get(first.id) ?? null,
      space: space ? shapeSpace(space) : null,
      updatedAt: (first.resolvedAt ?? group[group.length - 1]!.createdAt).toISOString(),
      deletedAt: null,
    };
  });
  return { data, total: n };
}

// ─── handling ────────────────────────────────────────────────────────────────

/** Mark a message removed. False when it already was: the first removal's record is kept. The caller
 *  sends `message:removed` after its commit. */
export async function removeMessage(tx: Tx, projectId: string, messageId: string, actorId: string, reason: string | null): Promise<boolean> {
  const rows = await tx.update(chatMessages).set({
    moderationStatus: "removed", moderationReason: reason, moderatedAt: new Date(), moderatedById: actorId, moderatedByType: "user",
  }).where(and(
    eq(chatMessages.projectId, projectId), eq(chatMessages.id, messageId), sql`${chatMessages.moderationStatus} is distinct from 'removed'`,
  )).returning({ id: chatMessages.id });
  return rows.length > 0;
}

export const announceMessageRemoved = (msg: Pick<MessageRow, "id" | "conversationId">): void =>
  emitToConversation(msg.conversationId, "message:removed", { messageId: msg.id, conversationId: msg.conversationId });

/**
 * A space moderator acts on a report of a message in the space's chat. The caller has checked that they
 * moderate the space. The message and the person to ban come from the report, never from the request.
 *
 * All or nothing: a refused ban leaves the message and the report as they were. Everything reported about
 * the message and still open is resolved with it; a report already resolved can be handled again.
 */
export async function handleChatReport(o: {
  projectId: string; space: { id: string; userId: string | null }; actor: { userId: string; role: BanActor };
  reportId: string; body: z.infer<typeof handleChatReportSchema>;
}): Promise<void> {
  const { projectId, space, actor, body } = o;
  if (body.actingUserId && body.actingUserId.toLowerCase() !== actor.userId) {
    throw Errors.forbidden("reports/acting-user-mismatch", "actingUserId must be the signed-in user");
  }
  const notFound = () => Errors.notFound("reports/not-found", "Report not found");
  if (!UUID_RE.test(o.reportId)) throw notFound();
  const [report] = await getDb().select().from(reports).where(and(
    eq(reports.projectId, projectId), eq(reports.spaceId, space.id), eq(reports.targetType, "message"),
    eq(reports.id, o.reportId), notAboutOwnMessage(actor.userId),
  )).limit(1);
  if (!report) throw notFound();
  if (body.messageId && body.messageId.toLowerCase() !== report.targetId) {
    throw Errors.badRequest("reports/target-mismatch", "messageId is not the message this report is about", "messageId");
  }

  const remove = body.actions.includes("remove-message");
  const ban = body.actions.includes("ban-user");
  const [found] = await getDb().select({ m: chatMessages }).from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(
      eq(chatMessages.projectId, projectId), eq(chatMessages.id, report.targetId),
      eq(conversations.type, "space"), eq(conversations.spaceId, space.id),
    )).limit(1);
  const msg = found?.m;
  if (!msg && (remove || ban)) throw Errors.notFound("chat/message-not-found", "Message not found");
  const authorId = msg?.userId ?? null;
  if (body.userId && msg && body.userId.toLowerCase() !== authorId) {
    throw Errors.badRequest("reports/user-not-author", "userId is not the author of the reported message", "userId");
  }
  if (ban && !authorId) throw Errors.badRequest("reports/no-author", "The reported message has no author to ban");
  if (ban) await assertMayBan(projectId, space, actor, authorId!);

  const write = async (tx: Tx): Promise<boolean> => {
    if (ban) await writeBan(tx, projectId, space.id, authorId!);
    const removed = remove && (await removeMessage(tx, projectId, msg!.id, actor.userId, body.reason?.trim() || null));
    // Which of the message's reports: those open together, or handled together with this one before.
    const together = report.resolvedAt
      ? sql`${reports.resolvedAt} = (select r.resolved_at from reports r where r.id = ${report.id}::uuid)`
      : isNull(reports.resolvedAt);
    const resolved = await tx.update(reports).set({
      resolvedAt: new Date(), resolvedById: actor.userId,
      resolution: remove || ban ? "actioned" : "dismissed", actionTaken: body.summary?.trim() || null,
    }).where(and(
      eq(reports.projectId, projectId), eq(reports.spaceId, space.id),
      eq(reports.targetType, "message"), eq(reports.targetId, report.targetId), together,
    )).returning({ id: reports.id });
    // Another moderator handled it since it was read: undo rather than report success for nothing.
    if (resolved.length === 0) throw Errors.conflict("reports/already-handled", "Someone else has just handled this report");
    return removed;
  };
  const removed = ban
    ? await endSpaceMembership(projectId, space.id, authorId!, write)
    : await getDb().transaction(write);
  if (removed) announceMessageRemoved(msg!);
}
