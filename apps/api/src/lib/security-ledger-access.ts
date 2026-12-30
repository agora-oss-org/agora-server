// Read gate for the signal ledger (IPs, user agents, attempted sign-in emails). Every ledger-derived
// read must go through it.
import type { Context } from "hono";
import type { Variables } from "../http/context.js";
import { Errors } from "../http/errors.js";
import { requireProjectAdmin } from "./project-roles.js";

/** Project admins only, and never a settings-read-only principal: the shared public demo login is a
 *  project owner with a published password. Call after requireAuth. */
export function requireLedgerReader(c: Context<{ Variables: Variables }>): void {
  requireProjectAdmin(c);
  if (c.var.auth?.settingsReadonly) {
    throw Errors.forbidden("security/ledger-denied", "This account cannot read the security ledger");
  }
}
