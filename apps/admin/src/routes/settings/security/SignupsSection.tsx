// What counts as a sign-up, and the mail domains the domain-flood rule skips.
import { X } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input } from "../../../components/ui/Input";
import { addMailDomain, type SecurityDraft } from "../../../lib/security-settings";
import { Checkbox, ErrorText, Field } from "./fields";

export function SignupsSection({
  draft, errors, domainChecked, onDomainChecked, onChange,
}: {
  draft: SecurityDraft;
  errors: Record<string, string>;
  /** Whether to say what's wrong with the typed domain yet: not while it is being typed. */
  domainChecked: boolean;
  onDomainChecked: (checked: boolean) => void;
  onChange: (next: SecurityDraft) => void;
}) {
  const add = () => {
    const next = addMailDomain(draft);
    onDomainChecked(next === draft);
    if (next !== draft) onChange(next);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sign-ups</CardTitle>
        <CardDescription>How the sign-up flood rules count.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Checkbox
          label="Count new accounts created through an external sign-in as sign-ups"
          help="Turn this off if your own backend signs everyone in from one address: the accounts it creates would all count against that address."
          checked={draft.countExternalSignups}
          onChange={(countExternalSignups) => onChange({ ...draft, countExternalSignups })}
        />
        <Field
          label="Mail domains to ignore"
          help="Your own additions to the list. The big public providers, such as gmail.com and outlook.com, are already ignored."
          error={(domainChecked ? errors.newDomain : undefined) ?? errors.publicMailDomains}
        >
          {(control) => (
            <div className="flex items-center gap-2">
              <Input
                {...control}
                type="text"
                autoComplete="off"
                placeholder="example.com"
                value={draft.newDomain}
                onChange={(e) => {
                  onDomainChecked(false);
                  onChange({ ...draft, newDomain: e.target.value });
                }}
                onBlur={() => onDomainChecked(draft.newDomain.trim() !== "")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    add();
                  }
                }}
              />
              <Button type="button" variant="outline" disabled={!draft.newDomain.trim()} onClick={add}>Add</Button>
            </div>
          )}
        </Field>
        {draft.publicMailDomains.length === 0 ? (
          <p className="text-xs text-faint">No additions.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {draft.publicMailDomains.map((domain) => (
              <li key={domain} className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-fg">
                {domain}
                <button
                  type="button"
                  aria-label={`Remove ${domain}`}
                  className="rounded text-muted hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                  onClick={() => onChange({ ...draft, publicMailDomains: draft.publicMailDomains.filter((d) => d !== domain) })}
                >
                  <X className="size-3" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <ErrorText error={errors.countExternalSignups} />
      </CardContent>
    </Card>
  );
}
