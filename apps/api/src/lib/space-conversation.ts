// A space's one conversation: get-or-create, space-member gated.
//
// Served at two paths by the same function: GET /spaces/:id/conversation (what the SDK's
// useFetchSpaceConversation calls) and GET /chat/spaces/:spaceId/conversation (older clients).
//
// One persistent group chat is bound to a space (a community channel). The caller must be the space
// owner or an ACTIVE space member; on fetch they're auto-joined to the conversation so EVERY space
// member can read/post (not just whoever created it first). Posting is gated by the conversation's
// postingPermission, seeded from the space (admins-only spaces ⇒ admins-only chat).
import type { Context } from "hono";
import { and, count, eq, isNull } from "drizzle-orm";
import type { Variables } from "../http/context.js";
import { Errors } from "../http/errors.js";
import { getDb } from "../db/index.js";
import { conversations, conversationMembers, spaces, spaceMembers } from "../db/schema/index.js";
import { shapeConversation, shapeConversationMember } from "./shape.js";
import { assertSpaceVisible } from "./space-visibility.js";
import { enrichSpaceReputation } from "./space-reputation-enrich.js";
import { logger } from "./logger.js";

type Ctx = Context<{ Variables: Variables }>;
type SpaceRow = typeof spaces.$inferSelect;
type ConversationRow = typeof conversations.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The caller's effective role in the space (owner ⇒ admin), or null without an ACTIVE membership. */
async function activeSpaceRole(space: SpaceRow, userId: string): Promise<"admin" | "moderator" | "member" | null> {
  if (space.userId === userId) return "admin";
  const [m] = await getDb().select({ role: spaceMembers.role, status: spaceMembers.status }).from(spaceMembers)
    .where(and(eq(spaceMembers.projectId, space.projectId), eq(spaceMembers.spaceId, space.id), eq(spaceMembers.userId, userId))).limit(1);
  return m?.status === "active" ? m.role : null;
}

async function findSpaceConversation(space: SpaceRow): Promise<ConversationRow | undefined> {
  const [row] = await getDb().select().from(conversations)
    .where(and(eq(conversations.projectId, space.projectId), eq(conversations.spaceId, space.id), eq(conversations.type, "space"))).limit(1);
  return row;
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
      postingPermission: space.postingPermission === "admins" ? "admins" : "members",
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

  const spaceRole = await activeSpaceRole(space, uid);
  if (!spaceRole) throw Errors.forbidden("chat/space-not-member", "Join the space to access its chat");

  const { convo, created } = await getOrCreateSpaceConversation(space, uid);

  // Auto-join the caller (re)activating their membership; don't clobber an existing role.
  const [me] = await getDb().insert(conversationMembers)
    .values({ projectId, conversationId: convo.id, userId: uid, role: spaceRole === "admin" ? "admin" : "member" })
    .onConflictDoUpdate({ target: [conversationMembers.conversationId, conversationMembers.userId], set: { isActive: true, leftAt: null } })
    .returning();
  const [{ n } = { n: 0 }] = await getDb().select({ n: count() }).from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, convo.id), eq(conversationMembers.isActive, true)));

  const body = shapeConversation(convo, { currentMember: shapeConversationMember(me!), memberCount: n });
  return c.json(await enrichSpaceReputation(c, body), created ? 201 : 200);
}
