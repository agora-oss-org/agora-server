// Every detection rule, in one list. A rule over another data source implements the same shape.
import type { ResolvedSecurityConfig, SecurityRuleKey } from "@agora-server/contract";
import { ACTIVITY_RULES, dormantCoverage } from "./activity-rules.js";
import { EVENT_RULES } from "./event-rules.js";
import type { Rule } from "./types.js";

export const RULES: readonly Rule[] = [...EVENT_RULES, ...ACTIVITY_RULES];

/** The rules this project has switched on. */
export const runnableRules = (config: ResolvedSecurityConfig): Rule[] =>
  RULES.filter((rule) => config.rules[rule.key].enabled);

export type RuleAvailability = {
  rule: SecurityRuleKey;
  /** `unavailable`: switched on, but it can't judge anything yet or with this deployment's settings. */
  state: "on" | "off" | "unavailable";
  reason?: "disabled" | "ledger-too-young" | "retention-too-short";
};

/** Whether each rule is running for the project, and if not, why. */
export function ruleAvailability(
  projectId: string, config: ResolvedSecurityConfig, now: Date,
): Promise<RuleAvailability[]> {
  return Promise.all(RULES.map(async ({ key: rule }): Promise<RuleAvailability> => {
    if (!config.rules[rule].enabled) return { rule, state: "off", reason: "disabled" };
    if (rule !== "dormant_burst") return { rule, state: "on" };
    const { reason } = await dormantCoverage(projectId, config.rules.dormant_burst, now);
    return reason ? { rule, state: "unavailable", reason } : { rule, state: "on" };
  }));
}
