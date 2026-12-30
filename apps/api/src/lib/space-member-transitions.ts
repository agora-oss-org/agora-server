// Moderator actions on a space membership row, and the ONE status each may act on.
//
// Approve / decline answer a join request, so they apply only while the row is still `pending`;
// unban applies only to a `banned` row. Without this, a stale Decline (a moderator's screen showing
// a request someone else already approved) would flip an ACTIVE member to rejected, and Approve
// would quietly lift a ban. The handler puts the required status in the UPDATE's WHERE clause, so
// the check and the write are one atomic statement — two moderators racing cannot both win.
import { Errors } from "../http/errors.js";
import type { SpaceMemberStatus } from "./space-member-list.js";

export type MemberAction = "approve" | "decline" | "unban";

export const MEMBER_TRANSITIONS: Record<MemberAction, { from: SpaceMemberStatus; to: SpaceMemberStatus }> = {
  approve: { from: "pending", to: "active" },
  decline: { from: "pending", to: "rejected" },
  unban: { from: "banned", to: "active" },
};

/** The error for an action whose guarded UPDATE matched no row. `current` is the member's status
 *  now, or null when they have no membership row at all. */
export function memberTransitionError(action: MemberAction, current: SpaceMemberStatus | null) {
  if (current === null) return Errors.notFound("spaces/member-not-found", "Member not found");
  return action === "unban"
    ? Errors.conflict("spaces/member-not-banned", "Member is not banned")
    : Errors.conflict("spaces/request-not-pending", "Join request is no longer pending");
}

// ── ban ──────────────────────────────────────────────────────────────────────────────────────
// Who may ban whom. Authority is a strict ladder: you can only ban someone BELOW you, so a
// moderator cannot ban a fellow moderator or an admin, and an admin cannot ban a fellow admin.
//   owner (space owner, project admin/owner, operator) > admin > moderator > member / no row
// The space owner can never be banned, and nobody bans themselves. A target's role only counts
// while their row is ACTIVE — a pending or already-banned row carries no authority.
export type BanActor = "owner" | "admin" | "moderator";
export type SpaceRole = "admin" | "moderator" | "member";

const RANK = { owner: 3, admin: 2, moderator: 1, member: 0 } as const;

type RankCheck = {
  actor: BanActor;
  isSelf: boolean;
  targetIsSpaceOwner: boolean;
  target: { role: SpaceRole; status: SpaceMemberStatus } | null;
};

const outranks = (o: RankCheck) =>
  RANK[o.actor] > (o.target && o.target.status === "active" ? RANK[o.target.role] : 0);

/** null when the ban is allowed, else the ApiError to throw. */
export function banRefusal(o: RankCheck) {
  if (o.isSelf) return Errors.badRequest("spaces/cannot-ban-self", "You cannot ban yourself");
  if (o.targetIsSpaceOwner) return Errors.forbidden("spaces/cannot-ban-owner", "The space owner cannot be banned");
  if (!outranks(o)) return Errors.forbidden("spaces/insufficient-role", "Insufficient space role");
  return null;
}

/** Remove-member follows the same ladder as ban: you can only remove someone BELOW you, and the
 *  space owner can never be removed. The one difference: removing YOURSELF is allowed — it is the
 *  same as leaving (and, like leave, never deletes a banned row). null when allowed. */
export function removeRefusal(o: RankCheck) {
  if (o.targetIsSpaceOwner) return Errors.forbidden("spaces/cannot-remove-owner", "The space owner cannot be removed");
  if (o.isSelf) return null;
  if (!outranks(o)) return Errors.forbidden("spaces/insufficient-role", "Insufficient space role");
  return null;
}
