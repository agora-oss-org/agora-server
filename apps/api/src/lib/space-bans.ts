// Banning someone from a space: who may, and the write. Shared by the member route
// (PATCH /spaces/:id/members/:memberId/ban) and by handling a chat report, so both apply one ladder.
import { and, eq } from "drizzle-orm";
import { Errors } from "../http/errors.js";
import { getDb } from "../db/index.js";
import { profiles, spaceMembers } from "../db/schema/index.js";
import type { Tx } from "./conversation-membership.js";
import { banRefusal, type BanActor } from "./space-member-transitions.js";

/** Throws unless `actor` may ban `targetId` (a lower-case user id) from the space. Writes nothing. */
export async function assertMayBan(
  projectId: string, space: { id: string; userId: string | null }, actor: { userId: string; role: BanActor }, targetId: string,
): Promise<void> {
  const [target] = await getDb().select().from(spaceMembers)
    .where(and(eq(spaceMembers.projectId, projectId), eq(spaceMembers.spaceId, space.id), eq(spaceMembers.userId, targetId))).limit(1);
  const refusal = banRefusal({
    actor: actor.role, isSelf: targetId === actor.userId, targetIsSpaceOwner: space.userId === targetId, target: target ?? null,
  });
  if (refusal) throw refusal;
  // The target must be an account in THIS project — never write a row for a foreign/unknown id.
  const [profile] = await getDb().select({ id: profiles.id }).from(profiles)
    .where(and(eq(profiles.projectId, projectId), eq(profiles.id, targetId))).limit(1);
  if (!profile) throw Errors.notFound("spaces/member-not-found", "Member not found");
}

/** The ban itself. Run it as (part of) endSpaceMembership's `write`, which ends their chat access too. */
export async function writeBan(tx: Tx, projectId: string, spaceId: string, targetId: string): Promise<typeof spaceMembers.$inferSelect> {
  const [m] = await tx.insert(spaceMembers)
    .values({ projectId, spaceId, userId: targetId, role: "member", status: "banned" })
    .onConflictDoUpdate({ target: [spaceMembers.spaceId, spaceMembers.userId], set: { status: "banned", role: "member" } })
    .returning();
  return m!;
}
