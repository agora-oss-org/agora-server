// Reports: who sees which, filing one on a chat message, the SDK's moderated-reports list, and handling
// a chat report.
//
// Two rules hold everywhere here:
//  - A report on a message in a space's chat belongs to that space's moderators. One on a direct or group
//    message has no space and belongs to project admins.
//  - The person whose message was reported never sees the report, even when they moderate the space (or the
//    project): it names the reporter. To them it does not exist, in lists and by id. The report itself says
//    who wrote the message, so deleting the message does not change that.
//
// A report keeps the message's words as they were when it was filed. They are served by
// listModeratedReports alone, like a deleted message's content. Its files are listed there without an address, and
// openReportedFile gives their bytes under the same rule (readableBy).
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import {
  safeGif, type handleChatReportSchema, type ModeratedReport, type moderatedReportsQuerySchema, type ReportedFile, type ReportSnapshot, type ReportTargetState,
} from "@agora-server/contract";
import { Errors } from "../http/errors.js";
import { getDb } from "../db/index.js";
import { chatMessages, conversationMembers, conversations, files, reports, spaceMembers, spaces } from "../db/schema/index.js";
import { emitToConversation } from "../realtime/socket.js";
import { openMessageFile, relocateHiddenFilesAsync } from "./chat-files.js";
import { boundedBody, READ_MS, takeRead } from "./report-file-reads.js";
import type { StoredObject } from "./storage/index.js";
import { findConversationAccess, inLiveConversation, isConversationLive } from "./conversation-access.js";
import { endSpaceMembership, type Tx } from "./conversation-membership.js";
import { hydrateMessages, type MessageViewer, type ShapedMessage } from "./chat-messages.js";
import { shouldHide } from "./moderation-visibility.js";
import { loadReportParticipants, shapeReport, shapeSpace } from "./shape.js";
import { logger } from "./logger.js";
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

/** WHERE condition on `reports`: leave out those about the viewer's own chat messages. Reads the author
 *  stored at filing, never the live message, which its author can delete. */
export const notAboutOwnMessage = (viewerId: string): SQL =>
  sql`(${reports.targetType} <> 'message' or ${reports.targetUserId} is distinct from ${viewerId}::uuid)`;

/** Who gets a report with the reported words and files, and nobody else does. `spaceIds` are the spaces the viewer
 *  moderates, null for a project admin, who has every space. `mayOpenFiles` is false for a settings-read-only login
 *  (the shared demo one, whose password can be public): it reads the words and gets no file, nor the address of one. */
export interface ReportHandler { viewer: MessageViewer; spaceIds: string[] | null; mayOpenFiles: boolean }

/** WHERE condition on `reports`: those this person may read with the words and the files. Handled ones too. A
 *  direct or group message's report has no space, so it is nobody's here. */
const readableBy = (projectId: string, { viewer, spaceIds }: ReportHandler): SQL => and(
  eq(reports.projectId, projectId),
  spaceIds ? inArray(reports.spaceId, spaceIds) : undefined,
  sql`not (${reports.targetType} = 'message' and ${reports.spaceId} is null)`,
  notAboutOwnMessage(viewer.userId),
)!;

// ─── filing ──────────────────────────────────────────────────────────────────

/**
 * Whether the reporter had joined the chat by the time the message's author deleted it. Someone who came
 * later never had it to read, and has nothing to report.
 *
 * Their conversation_members row must be older than the delete. It survives leaving, so a space's chat asks
 * more: owning the space, or an active space_members row whose `joined_at` is older too. Leaving deletes that
 * row, and approval and unban restart it (routes/spaces.ts), so it covers only the current stay: someone who
 * left or was banned and came back after the delete is refused, even if they had read the message before.
 * A group has no such second record: someone removed from it and added back passes, also for a message
 * posted and deleted while they were out.
 */
async function wasInChatBeforeDelete(tx: Tx, messageId: string, userId: string): Promise<boolean> {
  const [row] = await tx.select({ id: conversationMembers.id }).from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .innerJoin(conversationMembers, and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.userId, userId)))
    .where(and(
      eq(chatMessages.id, messageId),
      sql`${conversationMembers.createdAt} <= ${chatMessages.userDeletedAt}`,
      sql`(${conversations.type} <> 'space' or exists (
        select 1 from spaces s where s.id = ${conversations.spaceId} and (s.user_id = ${conversationMembers.userId} or exists (
          select 1 from space_members sm where sm.space_id = s.id and sm.user_id = ${conversationMembers.userId}
            and sm.status = 'active' and sm.joined_at <= ${chatMessages.userDeletedAt}))))`,
    )).limit(1);
  return !!row;
}

/**
 * Report a chat message. The reporter must have access to its conversation now, and the message must not be
 * removed by a moderator. One its author has deleted can still be reported, or posting, being read and
 * deleting would escape every report, but only by someone who was there before the delete
 * (wasInChatBeforeDelete). When the whole conversation is deleted nobody can: its messages are not found, and
 * the reports filed before stay with whoever handles them. The snapshot takes the stored words; the reporter
 * is never answered them. With `conversationId` (the older route) the message must also be in that conversation.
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
      eq(chatMessages.projectId, o.projectId), eq(chatMessages.id, o.messageId), isNull(conversations.deletedAt),
      ...(o.conversationId ? [eq(chatMessages.conversationId, o.conversationId)] : []),
    )).limit(1);
  if (!target) throw notFound();
  if (!(await findConversationAccess(o.projectId, target.conversationId, o.reporter.userId))) {
    if (!(await isConversationLive(o.projectId, target.conversationId))) throw notFound(); // deleted meanwhile
    throw Errors.forbidden("chat/not-a-member", "Not a member of this conversation");
  }
  // Only a space's own chat. A group can be created with any `spaceId`, and that must not hand its
  // messages to the space's moderators.
  const spaceId = target.type === "space" ? target.spaceId : null;

  return getDb().transaction(async (tx) => {
    // The lock makes a double tap run one after the other, so the second finds the first's report.
    const [msg] = await tx.select().from(chatMessages)
      .where(and(eq(chatMessages.projectId, o.projectId), eq(chatMessages.id, o.messageId), inLiveConversation())).limit(1).for("no key update");
    if (!msg || shouldHide(o.reporter.policy, msg.moderationStatus)) throw notFound();
    if (msg.userDeletedAt && !(await wasInChatBeforeDelete(tx, msg.id, o.reporter.userId))) throw notFound();
    if (msg.userId === o.reporter.userId) throw Errors.badRequest("reports/self-report", "You cannot report your own message");

    const [open] = await tx.select().from(reports).where(and(
      eq(reports.projectId, o.projectId), eq(reports.targetType, "message"), eq(reports.targetId, msg.id),
      eq(reports.reporterId, o.reporter.userId), isNull(reports.resolvedAt),
    )).orderBy(asc(reports.createdAt)).limit(1);
    if (open) {
      // The first report's words stay: the message may have been edited since.
      if (open.spaceId === spaceId && open.targetUserId === msg.userId) return { report: open, created: false };
      // Filed before reports on a space's chat carried the space: now its moderators get it.
      const [moved] = await tx.update(reports).set({ spaceId, targetUserId: msg.userId }).where(eq(reports.id, open.id)).returning();
      return { report: moved!, created: false };
    }
    const [row] = await tx.insert(reports).values({
      projectId: o.projectId, reporterId: o.reporter.userId, targetType: "message", targetId: msg.id,
      reason: o.reason, details: o.details, spaceId,
      targetUserId: msg.userId, snapshotContent: msg.content, snapshotGif: msg.gif, snapshotAt: new Date(),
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

const snapshotOf = (r: ReportRow): ReportSnapshot | null =>
  r.snapshotAt ? { content: r.snapshotContent, gif: safeGif(r.snapshotGif), takenAt: r.snapshotAt.toISOString() } : null;

/** A shaped message, its quote and its parent, without their files. */
function withoutFiles(message: ShapedMessage): ShapedMessage {
  const { files: _files, ...rest } = message;
  for (const link of ["quotedMessage", "parentMessage"]) if (rest[link]) rest[link] = withoutFiles(rest[link] as ShapedMessage);
  return rest;
}

interface ReportedMessage { target: ShapedMessage | null; state: ReportTargetState; files: ReportedFile[] }

/** By report id, the reported messages: as first reported, and what became of them. With the snapshots, the
 *  ONLY read that serves a deleted message's content. Its files come as ReportedFile, without an address: where a
 *  hidden message's file is now, nobody may learn (lib/chat-files.ts). `target` of a message still in the chat has its
 *  `files` with the address its members have, as everywhere else. The
 *  message must be in the chat of the report's own space, a deleted chat included; one that isn't, or no
 *  longer exists, is `gone`. */
async function loadReportedMessages(projectId: string, rows: ReportRow[], { viewer, mayOpenFiles }: ReportHandler): Promise<Map<string, ReportedMessage>> {
  const ofMessages = rows.filter((r) => r.targetType === "message" && r.spaceId);
  if (ofMessages.length === 0) return new Map();
  const found = await getDb().select({ m: chatMessages, spaceId: conversations.spaceId }).from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(eq(chatMessages.projectId, projectId), eq(conversations.type, "space"), inArray(chatMessages.id, ofMessages.map((r) => r.targetId))));
  const [shaped, filesByMessage] = await Promise.all([
    hydrateMessages(projectId, found.map((f) => f.m), viewer, { review: true }),
    mayOpenFiles ? loadReportedFiles(projectId, found.map((f) => f.m.id)) : new Map<string, ReportedFile[]>(),
  ]);
  const byId = new Map(found.map((f, i) => [f.m.id, { spaceId: f.spaceId, row: f.m, message: mayOpenFiles ? shaped[i]! : withoutFiles(shaped[i]!) }]));
  return new Map(ofMessages.map((r): [string, ReportedMessage] => {
    const hit = byId.get(r.targetId);
    if (!hit || hit.spaceId !== r.spaceId) {
      return [r.id, { target: null, state: { edited: false, deleted: false, removed: false, gone: true, content: null, gif: null }, files: [] }];
    }
    const { row, message } = hit;
    const snapshot = snapshotOf(r);
    return [r.id, {
      target: snapshot ? { ...message, content: snapshot.content, gif: snapshot.gif } : message,
      state: {
        edited: !!snapshot && !!row.editedAt && (row.editedAt.toISOString() > snapshot.takenAt || row.content !== snapshot.content),
        deleted: !!row.userDeletedAt, removed: row.moderationStatus === "removed", gone: false,
        content: message.content as string | null, gif: message.gif,
      },
      files: filesByMessage.get(row.id) ?? [],
    }];
  }));
}

/** By message id. Built field by field: `original_path`, `image.variants` and `relocation` hold addresses. */
async function loadReportedFiles(projectId: string, messageIds: string[]): Promise<Map<string, ReportedFile[]>> {
  const map = new Map<string, ReportedFile[]>();
  if (messageIds.length === 0) return map;
  const pixels = (side: "originalWidth" | "originalHeight") =>
    sql<number | null>`case when jsonb_typeof(${files.image}->${side}::text) = 'number' then (${files.image}->>${side}::text)::float8 end`;
  const rows = await getDb().select({
    messageId: files.chatMessageId, id: files.id, type: files.type, mimeType: files.originalMimeType, size: files.originalSize,
    width: pixels("originalWidth"), height: pixels("originalHeight"),
  }).from(files).where(and(eq(files.projectId, projectId), inArray(files.chatMessageId, messageIds)))
    .orderBy(asc(files.position), asc(files.createdAt), asc(files.id));
  for (const { messageId, ...file } of rows) map.set(messageId!, [...(map.get(messageId!) ?? []), file]);
  return map;
}

/**
 * One file of a reported message, for someone who may read the report: its bytes, moved or not. The file must belong
 * to the message of this very report, in the chat of the report's own space (a deleted chat or space included). One
 * answer for every refusal, so it says nothing about which ids exist. Only a few are read at once, and none for ever
 * (lib/report-file-reads.ts); the caller must read or cancel `body`. `gone` aborts when whoever asked has left.
 */
export async function openReportedFile(o: ReportHandler & { projectId: string; reportId: string; fileId: string; gone?: AbortSignal }): Promise<StoredObject & { mimeType: string | null }> {
  const notFound = () => Errors.notFound("reports/file-not-found", "File not found");
  if (!UUID_RE.test(o.reportId) || !UUID_RE.test(o.fileId) || !o.mayOpenFiles || o.spaceIds?.length === 0) throw notFound();
  const [row] = await getDb().select({ id: files.id, mimeType: files.originalMimeType }).from(reports)
    .innerJoin(chatMessages, and(eq(chatMessages.id, reports.targetId), eq(chatMessages.projectId, reports.projectId)))
    .innerJoin(conversations, and(eq(conversations.id, chatMessages.conversationId), eq(conversations.type, "space"), eq(conversations.spaceId, reports.spaceId)))
    .innerJoin(files, and(eq(files.chatMessageId, chatMessages.id), eq(files.projectId, reports.projectId)))
    .where(and(readableBy(o.projectId, o), eq(reports.id, o.reportId), eq(reports.targetType, "message"), eq(files.id, o.fileId))).limit(1);
  if (!row) throw notFound();
  const release = takeRead(o.viewer.userId);
  if (release === "person") throw Errors.tooManyRequests("reports/too-many-files-open", "Too many files are being read, wait for one to finish");
  if (release === "process") throw Errors.unavailable("reports/file-unavailable", "The file can't be read right now");
  let found: StoredObject | null = null;
  try {
    found = await openMessageFile(row.id, o.gone);
  } catch (err) {
    // Nobody gets this answer. It isn't a 5xx, so that people closing a dialog don't look like a failing server.
    if (o.gone?.aborted) throw Errors.badRequest("reports/file-request-aborted", "The request was given up");
    // Not the error itself: a storage error can name the address.
    logger.error("reading a reported message's file from storage failed");
    logger.debug({ name: (err as Error | undefined)?.name }, "reading a reported message's file from storage failed");
    throw Errors.unavailable("reports/file-unavailable", "The file can't be read right now");
  } finally {
    if (!found) release();
  }
  if (!found) throw notFound();
  return { body: boundedBody(found.body, READ_MS, release, o.gone), size: found.size, mimeType: row.mimeType };
}

/** The Content-Type to serve a stranger's upload under: the one it was stored with, unless a browser could run it. Pure. */
export function safeContentType(mimeType: string | null): string {
  const bare = (mimeType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!/^(image|video|audio|text|application|font)\/[a-z0-9][a-z0-9.+-]{0,99}$/.test(bare)) return "application/octet-stream";
  return /html|xml|xsl|svg|script|flash/.test(bare.split("/")[1]!) ? "application/octet-stream" : bare;
}

/**
 * One page of what the SDK's useFetchModeratedReports reads. An item is one target with everyone who
 * reported it: the reports open together, or handled together (they share `resolved_at`).
 * Whose reports: see readableBy. Reports on direct and group messages are not
 * here: they have no space.
 */
export async function listModeratedReports(o: ReportHandler & {
  projectId: string;
  query: z.infer<typeof moderatedReportsQuerySchema>; limit: number; offset: number;
}): Promise<{ data: ModeratedReport[]; total: number }> {
  const { query } = o;
  if (o.spaceIds?.length === 0) return { data: [], total: 0 };
  const where = and(
    readableBy(o.projectId, o),
    query.spaceId ? eq(reports.spaceId, query.spaceId) : undefined,
    query.targetType ? eq(reports.targetType, query.targetType) : undefined,
    query.targetId ? eq(reports.targetId, query.targetId) : undefined,
    query.status ? statusSql(query.status) : undefined,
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
    loadReportedMessages(o.projectId, firsts, o),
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
        id: r.id, userId: r.reporterId, reason: r.reason, details: r.details, createdAt: r.createdAt.toISOString(), snapshot: snapshotOf(r),
      })),
      status: !first.resolvedAt ? "pending" : first.resolution === "dismissed" ? "dismissed" : "actioned",
      actionTaken: first.actionTaken,
      target: messages.get(first.id)?.target ?? null,
      targetState: messages.get(first.id)?.state ?? null,
      files: messages.get(first.id)?.files ?? [],
      snapshot: snapshotOf(first),
      space: space ? shapeSpace(space) : null,
      updatedAt: (first.resolvedAt ?? group[group.length - 1]!.createdAt).toISOString(),
      deletedAt: null,
    };
  });
  return { data, total: n };
}

// ─── handling ────────────────────────────────────────────────────────────────

/** Mark a message removed. False when it already was: the first removal's record is kept. The caller
 *  calls announceMessageRemoved after its commit. */
async function removeMessage(tx: Tx, projectId: string, messageId: string, actorId: string, reason: string | null): Promise<boolean> {
  const rows = await tx.update(chatMessages).set({
    moderationStatus: "removed", moderationReason: reason, moderatedAt: new Date(), moderatedById: actorId, moderatedByType: "user",
  }).where(and(
    eq(chatMessages.projectId, projectId), eq(chatMessages.id, messageId), sql`${chatMessages.moderationStatus} is distinct from 'removed'`,
  )).returning({ id: chatMessages.id });
  return rows.length > 0;
}

/** After the commit: tell the room, and move the message's files (lib/chat-files.ts). */
function announceMessageRemoved(msg: Pick<MessageRow, "id" | "projectId" | "conversationId">): void {
  emitToConversation(msg.conversationId, "message:removed", { messageId: msg.id, conversationId: msg.conversationId });
  relocateHiddenFilesAsync({ projectId: msg.projectId, messageId: msg.id });
}

/**
 * A space moderator acts on a report of a message in the space's chat. The caller has checked that they
 * moderate the space. The message and the person to ban come from the report, never from the request.
 *
 * All or nothing: a refused ban leaves the message and the report as they were. Everything reported about
 * the message and still open is resolved with it. A report already resolved can be handled again, except
 * that an actioned one can't be dismissed: a stale screen would replace the record of who acted and why.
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

  const alreadyHandled = () => Errors.conflict("reports/already-handled", "Someone else has already handled this report");
  if (body.actions.includes("dismiss") && report.resolvedAt && report.resolution !== "dismissed") throw alreadyHandled();

  const remove = body.actions.includes("remove-message");
  // Also in a chat that has been deleted since: its messages are kept to be reviewed.
  const ban = body.actions.includes("ban-user");
  const [found] = await getDb().select({ m: chatMessages }).from(chatMessages)
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(
      eq(chatMessages.projectId, projectId), eq(chatMessages.id, report.targetId),
      eq(conversations.type, "space"), eq(conversations.spaceId, space.id),
    )).limit(1);
  const msg = found?.m;
  if (!msg && remove) throw Errors.notFound("chat/message-not-found", "Message not found");
  const authorId = report.targetUserId; // still known when the message is gone, so they can still be banned
  if (body.userId && authorId && body.userId.toLowerCase() !== authorId) {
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
      // Dismissing never replaces an action, not even one taken since the check above.
      remove || ban ? undefined : or(isNull(reports.resolvedAt), eq(reports.resolution, "dismissed")),
    )).returning({ id: reports.id });
    // Another moderator handled it since it was read: undo rather than report success for nothing.
    if (resolved.length === 0) throw alreadyHandled();
    return removed;
  };
  const removed = ban
    ? await endSpaceMembership(projectId, space.id, authorId!, write)
    : await getDb().transaction(write);
  if (removed) announceMessageRemoved(msg!);
}

/**
 * A project admin resolves a report of a chat message, in any conversation. `remove` false leaves the
 * message alone and dismisses. Every open report of the message closes with it. A message that is gone
 * can't be removed, so its report stays open until it is dismissed, as on the space route.
 */
export async function resolveMessageReport(projectId: string, report: ReportRow, actorId: string, remove: boolean, reason: string | null): Promise<void> {
  const [msg] = await getDb().select({ id: chatMessages.id, projectId: chatMessages.projectId, conversationId: chatMessages.conversationId }).from(chatMessages)
    .where(and(eq(chatMessages.projectId, projectId), eq(chatMessages.id, report.targetId))).limit(1);
  if (!msg && remove) throw Errors.notFound("chat/message-not-found", "Message not found");
  const removed = await getDb().transaction(async (tx) => {
    const done = remove && (await removeMessage(tx, projectId, msg!.id, actorId, reason));
    const resolved = await tx.update(reports).set({ resolvedAt: new Date(), resolvedById: actorId, resolution: remove ? "actioned" : "dismissed" }).where(and(
      eq(reports.projectId, projectId), eq(reports.targetType, "message"), eq(reports.targetId, report.targetId),
      or(isNull(reports.resolvedAt), eq(reports.id, report.id)),
      remove ? undefined : or(isNull(reports.resolvedAt), eq(reports.resolution, "dismissed")),
    )).returning({ id: reports.id });
    if (resolved.length === 0) throw Errors.conflict("reports/already-handled", "Someone else has already handled this report");
    return done;
  });
  if (removed) announceMessageRemoved(msg!);
}
