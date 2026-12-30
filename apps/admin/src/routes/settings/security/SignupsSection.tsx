// What counts as a sign-up, and the mail domains the domain-flood rule skips.
import { X } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input } from "../../../components/ui/Input";
import { addMailDomain, type SecurityDraft } from "../../../lib/security-settings";
import { Checkbox, ErrorText, Field } from "./fields";

export function SignupsSection({
  draft, errors, onChange,
}: {
  draft: SecurityDraft;
  errors: Record<string, string>;
  onChange: (next: SecurityDraft) => void;
}) {
  const add = () => onChange(addMailDomain(draft));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sign-ups</CardTitle>
        <CardDescription>How the sign-up flood rules count.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Checkbox
          label="Count sign-ins through an external identity as sign-ups"
          help="Turn this off if your own backend signs everyone in from one address, or that address will look like a flood."
          checked={draft.countExternalSignups}
          onChange={(countExternalSignups) => onChange({ ...draft, countExternalSignups })}
        />
        <Field
          label="Mail domains to ignore"
          help="Your own additions to the list. The big public providers, such as gmail.com and outlook.com, are already ignored."
          error={errors.newDomain ?? errors.publicMailDomains}
        >
          {(control) => (
            <div className="flex items-center gap-2">
              <Input
                {...control}
                type="text"
                autoComplete="off"
                placeholder="example.com"
                value={draft.newDomain}
                onChange={(e) => onChange({ ...draft, newDomain: e.target.value })}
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
