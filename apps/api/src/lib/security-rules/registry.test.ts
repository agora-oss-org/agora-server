import { describe, it, expect } from "vitest";
import { SECURITY_RULES } from "@agora-server/contract";
import { resolveSecurityConfig } from "../security-config.js";
import { RULES, runnableRules } from "./registry.js";

const keys = (rules: readonly { key: string }[]) => rules.map((r) => r.key);

describe("rule registry", () => {
  it("holds the eight event rules, each once and each a known key", () => {
    expect(keys(RULES).sort()).toEqual([
      "login_guessing_pair", "login_guessing_source", "login_guessing_target", "reset_new_network",
      "signup_flood_domain", "signup_flood_ip", "takeover_hint", "token_replay",
    ]);
    for (const key of keys(RULES)) expect(SECURITY_RULES).toContain(key);
  });

  it("runs every rule by default and leaves out only the disabled ones", () => {
    expect(runnableRules(resolveSecurityConfig({}))).toEqual([...RULES]);
    const config = resolveSecurityConfig({ rules: { token_replay: { enabled: false } } });
    expect(keys(runnableRules(config))).toEqual(keys(RULES).filter((k) => k !== "token_replay"));
  });
});
