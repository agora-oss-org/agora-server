// A space's one conversation: get-or-create, space-member gated.
//
// Served at two paths by the same function: GET /spaces/:id/conversation (what the SDK's
// useFetchSpaceConversation calls) and GET /chat/spaces/:spaceId/conversation (older clients).
//
// One persistent group chat is bound to a space (a community channel). The caller must be the space
// owner or an ACTIVE space member; on fetch they're auto-joined to the conversation so EVERY space
// member can read/post (not just whoever created it first). Who may post is the space's own posting rule,
// read when someone posts (lib/space-access.ts); the conversation's `postingPermission` shows that rule.
import type { Context } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import type { Variables } from "../http/context.js";
import { Errors } from "../http/errors.js";
import { getDb } from "../db/index.js";
import { conversations, conversationMembers, spaces, spaceMembers } from "../db/schema/index.js";
import { shapeConversation, shapeConversationMember } from "./shape.js";
import { assertSpaceVisible } from "./space-visibility.js";
import { enrichSpaceReputation } from "./space-reputation-enrich.js";
import { chatPostingPermission, countConversationMembers, isConversationLive, withPostingRule } from "./conversation-access.js";
import { announceMemberJoined } from "./conversation-membership.js";
import { emitToConversation } from "../realtime/socket.js";
import { logger } from "./logger.js";

type Ctx = Context<{ Variables: Variables }>;
type SpaceRow = typeof spaces.$inferSelect;
type ConversationRow = typeof conversations.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Someone's effective role in a live space (owner ⇒ admin), or null when they are not in it. */
export async function activeSpaceRole(projectId: string, spaceId: string | null, userId: string): Promise<"admin" | "moderator" | "member" | null> {
  if (!spaceId) return null;
  const [space] = await getDb().select({ ownerId: spaces.userId }).from(spaces)
    .where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId), isNull(spaces.deletedAt))).limit(1);
  if (!space) return null;
  if (space.ownerId === userId) return "admin";
  const [m] = await getDb().select({ role: spaceMembers.role, status: spaceMembers.status }).from(spaceMembers)
    .where(and(eq(spaceMembers.projectId, projectId), eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId))).limit(1);
  return m?.status === "active" ? m.role : null;
}

/** The space's chat. A deleted one is not it: opening the chat then starts a new one. */
async function findSpaceConversation(space: SpaceRow): Promise<ConversationRow | undefined> {
  const [row] = await getDb().select().from(conversations)
    .where(and(eq(conversations.projectId, space.projectId), eq(conversations.spaceId, space.id), eq(conversations.type, "space"), isNull(conversations.deletedAt))).limit(1);
  return row;
}

/** Tell the open chat that the space's posting rule changed, so composers follow without a reload. The rule
 *  itself is already in force. Never throws: the space is saved, and a reload shows the same thing. */
export async function announcePostingRule(before: SpaceRow, after: SpaceRow): Promise<void> {
  const postingPermission = chatPostingPermission(after.postingPermission);
  if (postingPermission === chatPostingPermission(before.postingPermission)) return;
  try {
    const convo = await findSpaceConversation(after);
    if (convo) emitToConversation(convo.id, "conversation:updated", { id: convo.id, postingPermission });
  } catch (err) {
    logger.error("chat: announcing a space's posting rule failed");
    logger.debug({ err, spaceId: after.id }, "chat: announcing a space's posting rule failed");
  }
}

/** Two people can open the chat first at once: `conversations_space_unique` lets one insert through,
 *  and the other waits for it, inserts nothing, and reads the winner's row. That row can be gone again
 *  if the winning conversation was deleted in between, so the whole step gets one retry (the SDK's
 *  hook does not retry by itself). Exported for its test. */
export async function getOrCreateSpaceConversation(space: SpaceRow, userId: string): Promise<{ convo: ConversationRow; created: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await findSpaceConversation(space);
    if (existing) return { convo: existing, created: false };

    const [inserted] = await getDb().insert(conversations).values({
      projectId: space.projectId, type: "space", spaceId: space.id, createdById: userId,
      postingPermission: chatPostingPermission(space.postingPermission), // the initial value; reads use the space's
    }).onConflictDoNothing().returning();
    if (inserted) {
      logger.debug({ projectId: space.projectId, conversationId: inserted.id, spaceId: space.id, userId }, "chat: space conversation created");
      return { convo: inserted, created: true };
    }

    const winner = await findSpaceConversation(space);
    if (winner) return { convo: winner, created: false };
  }
  throw Errors.conflict("chat/space-conversation-changed", "The space's chat just changed, try again");
}

/** Add the person or make their row active again, and announce it only then: every open of the chat comes
 *  through here. Two statements that each say whether THEY changed anything, so two devices opening at
 *  once announce one join. The stored role follows the space's; access reads the space itself. */
async function joinSpaceConversation(projectId: string, conversationId: string, userId: string, role: "admin" | "member") {
  const mine = and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId));
  let [joined] = await getDb().insert(conversationMembers).values({ projectId, conversationId, userId, role })
    .onConflictDoNothing().returning();
  if (!joined) {
    [joined] = await getDb().update(conversationMembers).set({ role, isActive: true, leftAt: null })
      .where(and(mine, eq(conversationMembers.isActive, false))).returning();
  }
  const [row] = joined ? [joined] : await getDb().update(conversationMembers).set({ role }).where(mine).returning();
  // Deleted in between: a retry opens the space's new chat.
  if (!row || !(await isConversationLive(projectId, conversationId))) {
    throw Errors.conflict("chat/space-conversation-changed", "The space's chat just changed, try again");
  }
  if (joined) await announceMemberJoined(joined);
  return row;
}

/** Answer the space's conversation for the caller, creating it and joining them as needed. Mount
 *  behind `requireAuth`. Missing, deleted and hidden private spaces are the same 404. */
export async function respondWithSpaceConversation(c: Ctx, spaceId: string) {
  const projectId = c.var.projectId;
  const uid = c.var.auth!.userId;

  const [space] = UUID_RE.test(spaceId)
    ? await getDb().select().from(spaces)
        .where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId), isNull(spaces.deletedAt))).limit(1)
    : [];
  if (!space) throw Errors.notFound("spaces/not-found", "Space not found");
  await assertSpaceVisible(c, space);

  const spaceRole = await activeSpaceRole(projectId, space.id, uid);
  if (!spaceRole) throw Errors.forbidden("chat/space-not-member", "Join the space to access its chat");

  const { convo, created } = await getOrCreateSpaceConversation(space, uid);

  const me = await joinSpaceConversation(projectId, convo.id, uid, spaceRole === "admin" ? "admin" : "member");
  const memberCount = await countConversationMembers(convo.id);

  const body = shapeConversation(withPostingRule(convo, space.postingPermission), { currentMember: shapeConversationMember(me, undefined, uid), memberCount });
  return c.json(await enrichSpaceReputation(c, body), created ? 201 : 200);
}
