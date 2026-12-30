import { sql } from "drizzle-orm";
import { FLAG_SEVERITIES, type FlagSeverity } from "@agora-server/contract";

/** SQL for a severity's rank, lowest first. Null for a null severity. */
export const severityRank = (severity: ReturnType<typeof sql>) =>
  sql`array_position(array[${sql.join(FLAG_SEVERITIES.map((s) => sql`${s}::text`), sql`, `)}], ${severity})`;

/** The most severe of `severities`, which must not be empty. */
export function highestSeverity(severities: readonly FlagSeverity[]): FlagSeverity {
  return severities.reduce((a, b) => (FLAG_SEVERITIES.indexOf(b) > FLAG_SEVERITIES.indexOf(a) ? b : a));
}
