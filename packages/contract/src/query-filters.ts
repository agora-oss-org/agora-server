// Query-string pieces shared by the security list endpoints. Internal: not exported from the package.
import { z } from "zod";

/** ISO 8601 UTC. The year 0000 passes zod but Postgres refuses it. */
export const timeFilter = z.string().datetime()
  .refine((v) => !v.startsWith("0000"), "Invalid datetime")
  .transform((v) => new Date(v).toISOString());

/** Read by readPagination, which clamps them; listed so the strict schemas let them through. */
export const pageParams = { page: z.string().optional(), limit: z.string().optional() };
