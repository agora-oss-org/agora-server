import { describe, it, expect } from "vitest";
import { SECURITY_RULES } from "@agora-server/contract";
import { resolveSecurityConfig } from "../security-config.js";
import { RULES, runnableRules } from "./registry.js";

const keys = (rules: readonly { key: string }[]) => rules.map((r) => r.key);

describe("rule registry", () => {
  it("holds all ten rules, each once", () => {
    expect(keys(RULES).sort()).toEqual([...SECURITY_RULES].sort());
  });

  it("runs every rule by default and leaves out only the disabled ones", () => {
    expect(runnableRules(resolveSecurityConfig({}))).toEqual([...RULES]);
    const config = resolveSecurityConfig({ rules: { token_replay: { enabled: false } } });
    expect(keys(runnableRules(config))).toEqual(keys(RULES).filter((k) => k !== "token_replay"));
  });
});
