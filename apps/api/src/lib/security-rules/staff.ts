// Who the activity rules leave alone. Only those: a compromised admin is worth an event rule's flag.
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../../db/index.js";
import { profiles, projectRoles } from "../../db/schema/index.js";
import { isOperator } from "../operators.js";
import { isSettingsReadonly } from "../settings-readonly.js";

/** Which of these accounts hold a role in the project or are operators. A settings-read-only account is
 *  never staff, whatever it holds: its login is public. */
export async function loadStaffIds(projectId: string, profileIds: string[]): Promise<Set<string>> {
  if (profileIds.length === 0) return new Set();
  // One row per role held; an account without one has a null role.
  const rows = await getDb()
    .select({ id: profiles.id, email: profiles.email, role: projectRoles.role })
    .from(profiles)
    .leftJoin(projectRoles, and(eq(projectRoles.projectId, projectId), eq(projectRoles.profileId, profiles.id)))
    .where(and(eq(profiles.projectId, projectId), inArray(profiles.id, profileIds)));
  return new Set(rows.filter((p) => (p.role !== null || isOperator(p)) && !isSettingsReadonly(p)).map((p) => p.id));
}
