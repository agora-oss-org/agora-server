// Every detection rule, in one list. A rule over another data source implements the same shape.
import type { ResolvedSecurityConfig } from "@agora-server/contract";
import { EVENT_RULES } from "./event-rules.js";
import type { Rule } from "./types.js";

export const RULES: readonly Rule[] = [...EVENT_RULES];

/** The rules this project has switched on. */
export const runnableRules = (config: ResolvedSecurityConfig): Rule[] =>
  RULES.filter((rule) => config.rules[rule.key].enabled);
