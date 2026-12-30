// A detection rule: (config, time) → rows that crossed a threshold. The checker turns them into flags.
import type { FlagSubjectType, ResolvedSecurityConfig, SecurityRuleKey } from "@agora-server/contract";

export type Subject = { subjectType: FlagSubjectType; subjectValue: string };

export type RuleMatch = Subject & {
  /** The rule's headline number. */
  count: number;
  /** Built by `buildEvidence`: allowlisted keys only. */
  evidence: Record<string, unknown>;
};

export type RuleContext = {
  projectId: string;
  /** The end of the window. Rules never read the database clock. */
  now: Date;
  config: ResolvedSecurityConfig;
  /** At most this many matches, largest count first. */
  limit: number;
};

export type Rule = {
  key: SecurityRuleKey;
  source: "ledger";
  /** Runs even when the rule is disabled: pick rules with `runnableRules`. Errors propagate. */
  run(ctx: RuleContext): Promise<RuleMatch[]>;
};
