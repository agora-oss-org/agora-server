// The ten detection rules: on/off, severity and thresholds, each with its own reset.
import { RotateCcw, TriangleAlert } from "lucide-react";
import { FLAG_SEVERITIES, RULE_TITLES, SECURITY_RULES, type FlagSeverity } from "@agora-server/contract";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input } from "../../../components/ui/Input";
import { SEVERITY_LABEL } from "../../../lib/security";
import { RULE_DESCRIPTIONS, fieldWarning, resetRule, ruleFields, type RuleDraft, type SecurityDraft } from "../../../lib/security-settings";
import { Checkbox, Field, selectClass } from "./fields";

export function RulesSection({
  draft, errors, onChange,
}: {
  draft: SecurityDraft;
  errors: Record<string, string>;
  onChange: (next: SecurityDraft) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Detection rules</CardTitle>
        <CardDescription>
          Each rule reads the signal ledger and raises a flag in the Security tab. High and medium flags also
          send an alert. Low never sends one.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {SECURITY_RULES.map((key) => {
          const rule = draft.rules[key];
          const set = (change: Partial<RuleDraft>) =>
            onChange({ ...draft, rules: { ...draft.rules, [key]: { ...rule, ...change } } });
          return (
            <fieldset key={key} className="space-y-3 rounded-lg border border-border p-4">
              <legend className="px-1 text-sm font-semibold text-fg">{RULE_TITLES[key]}</legend>
              <p className="text-xs text-muted">{RULE_DESCRIPTIONS[key]}</p>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Checkbox label="Rule on" checked={rule.enabled} onChange={(enabled) => set({ enabled })} />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Reset to default: ${RULE_TITLES[key]}`}
                  onClick={() => onChange(resetRule(draft, key))}
                >
                  <RotateCcw /> Reset to default
                </Button>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Severity">
                  {(control) => (
                    <select
                      {...control}
                      className={selectClass}
                      value={rule.severity}
                      onChange={(e) => set({ severity: e.target.value as FlagSeverity })}
                    >
                      {FLAG_SEVERITIES.map((s) => <option key={s} value={s}>{SEVERITY_LABEL[s]}</option>)}
                    </select>
                  )}
                </Field>
                {ruleFields(key).map((field) => {
                  const error = errors[`rules.${key}.${field.key}`];
                  const warning = error ? undefined : fieldWarning(field.key, rule.values[field.key] ?? "");
                  const help = warning ? (
                    <span className="flex items-start gap-1.5 text-warning">
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      {warning}
                    </span>
                  ) : field.help;
                  return (
                    <Field key={field.key} label={field.label} help={help} error={error}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          inputMode="decimal"
                          min={field.unit === "%" ? undefined : field.min}
                          max={field.max}
                          step={field.unit === "%" ? "any" : 1}
                          value={rule.values[field.key] ?? ""}
                          onChange={(e) => set({ values: { ...rule.values, [field.key]: e.target.value } })}
                        />
                      )}
                    </Field>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </CardContent>
    </Card>
  );
}
