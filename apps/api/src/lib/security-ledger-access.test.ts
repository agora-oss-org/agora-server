import { describe, it, expect } from "vitest";
import { requireLedgerReader } from "./security-ledger-access.js";
import type { AuthContext } from "../http/context.js";
import { ApiError } from "../http/errors.js";

// Minimal fake Hono context — only c.var.auth is read.
const ctx = (o: Partial<AuthContext>) => ({
  var: {
    auth: {
      userId: "u", projectId: null, role: "visitor", isOperator: false, isProjectOwner: false,
      isProjectAdmin: false, isSteward: false, settingsReadonly: false, ...o,
    },
  },
}) as unknown as Parameters<typeof requireLedgerReader>[0];

function denial(o: Partial<AuthContext>): ApiError {
  try {
    requireLedgerReader(ctx(o));
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected requireLedgerReader to throw");
}

describe("requireLedgerReader", () => {
  it.each([
    ["admin", { isProjectAdmin: true }],
    ["owner", { isProjectOwner: true }],
    ["operator", { isOperator: true }],
  ])("passes for a project %s", (_name, auth) => {
    expect(() => requireLedgerReader(ctx(auth))).not.toThrow();
  });

  it.each([
    ["member", {}],
    ["steward", { isSteward: true }],
    // `role` is the global profile role, not a project grant.
    ["global-role admin without a project grant", { role: "admin" as const }],
    ["settings-read-only member", { settingsReadonly: true }],
  ])("denies a %s as a non-admin", (_name, auth) => {
    expect(denial(auth)).toMatchObject({ status: 403, code: "roles/admin-only" });
  });

  it.each([
    ["owner", { isProjectOwner: true }],
    ["admin", { isProjectAdmin: true }],
    ["operator", { isOperator: true }],
  ])("denies a settings-read-only %s", (_name, auth) => {
    expect(denial({ ...auth, settingsReadonly: true })).toMatchObject({ status: 403, code: "security/ledger-denied" });
  });
});
