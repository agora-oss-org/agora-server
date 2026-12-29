// Who may list which membership statuses on GET /spaces/:id/members.
//
// A space's member list is readable by anyone who can see the space, but only ACTIVE members are
// part of that public-to-viewers roster. The other statuses are private moderation state: `pending`
// is the list of people who have asked to join (in a recovery community, that is itself sensitive),
// and `rejected` / `banned` record what moderators decided about someone. Those are for the space's
// owner, its active admins and moderators, and project admins / operators only.
import { Errors } from "../http/errors.js";

export const SPACE_MEMBER_STATUSES = ["pending", "active", "banned", "rejected"] as const;
export type SpaceMemberStatus = (typeof SPACE_MEMBER_STATUSES)[number];

const isStatus = (v: string): v is SpaceMemberStatus => (SPACE_MEMBER_STATUSES as readonly string[]).includes(v);

/**
 * Resolve the statuses a member-list request may read.
 *  - returns `null`  → no status condition (every status) — moderators with no filter
 *  - returns a list  → restrict the query to exactly these statuses
 *  - throws 400 `spaces/invalid-status` for a value that is not a membership status
 *  - throws 403 `spaces/insufficient-role` when a non-moderator asks for a private status
 *
 * A refused request is a 403 rather than an empty 200 on purpose: an empty list would read as
 * "nobody has asked to join", which is a false answer.
 */
export function resolveMemberListStatuses(opts: { canModerate: boolean; status?: string | null }): SpaceMemberStatus[] | null {
  const requested = opts.status ? opts.status : undefined;
  if (requested !== undefined && !isStatus(requested)) {
    throw Errors.badRequest("spaces/invalid-status", "Unknown membership status", "status");
  }
  if (opts.canModerate) return requested ? [requested] : null;
  if (requested !== undefined && requested !== "active") {
    throw Errors.forbidden("spaces/insufficient-role", "Insufficient space role");
  }
  return ["active"];
}
