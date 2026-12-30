// The alert webhook. The address, secret and token are write-only: the server says only whether each
// is set (and the address's host), so the inputs start empty and blank means "keep".
import { TriangleAlert } from "lucide-react";
import { ALERT_FORMATS, SECURITY_CONFIG_LIMITS, type AlertFormat, type SecurityConfigView } from "@agora-server/contract";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { Input } from "../../../components/ui/Input";
import { alertNeeds, withFormat, withUrlRemoval, type SecurityDraft } from "../../../lib/security-settings";
import { Field, selectClass } from "./fields";

const FORMAT: Record<AlertFormat, { label: string; expects: string }> = {
  generic: {
    label: "Generic signed webhook",
    expects: "Your own endpoint. Receives JSON signed with a secret you choose (x-signature and x-timestamp headers).",
  },
  slack: { label: "Slack", expects: "A Slack incoming-webhook address. The address is the only credential." },
  ntfy: { label: "ntfy", expects: "An ntfy topic address, with an access token if the topic is protected." },
};

export function AlertsSection({
  loaded, draft, errors, onChange,
}: {
  loaded: SecurityConfigView;
  draft: SecurityDraft;
  errors: Record<string, string>;
  onChange: (next: SecurityDraft) => void;
}) {
  const { alert } = loaded;
  const needs = alertNeeds(loaded, draft);
  const [minCooldown, maxCooldown] = SECURITY_CONFIG_LIMITS.alertCooldownMinutes;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Alerts</CardTitle>
        <CardDescription>
          High and medium flags send an alert, low ones do not, and each rule sends at most one per check. With
          no address set, nobody is told. Flags still appear in the Security tab.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Cooldown (minutes)"
            help="After an alert for a rule, the next one for that rule waits this long."
            error={errors.alertCooldownMinutes}
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={minCooldown}
                max={maxCooldown}
                step={1}
                value={draft.alertCooldownMinutes}
                onChange={(e) => onChange({ ...draft, alertCooldownMinutes: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="Format"
            help={`${FORMAT[draft.format].expects} Switching format removes the stored secret or token the new format doesn't use.`}
            error={errors["alert.format"]}
          >
            {(control) => (
              <select
                {...control}
                className={selectClass}
                value={draft.format}
                onChange={(e) => onChange(withFormat(draft, e.target.value as AlertFormat))}
              >
                {ALERT_FORMATS.map((f) => <option key={f} value={f}>{FORMAT[f].label}</option>)}
              </select>
            )}
          </Field>
        </div>

        <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-fg">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <p>
            Alerts include IP addresses and email addresses. They are sent to this address. For Slack or a
            public ntfy server, that is a third party.
          </p>
        </div>

        <Credential
          label="Alert address"
          status={alert.host !== null ? `Set — host: ${alert.host}` : "Not set"}
          help="Typing a new address replaces the stored one, and a stored secret or token is removed unless you enter it again. Private and internal addresses are refused unless the server's operator allows them."
          error={errors["alert.url"]}
          type="url"
          autoComplete="off"
          value={draft.url}
          onValue={(url) => onChange({ ...draft, url })}
          removable={alert.host !== null}
          removed={draft.removeUrl}
          removeLabel="Remove address"
          onRemoved={(removeUrl) => onChange(withUrlRemoval(draft, removeUrl))}
        />

        {draft.format === "generic" && (
          <Credential
            label="Signing secret"
            status={alert.secretSet ? "Set" : "Not set"}
            required={needs.secret}
            help={draft.removeUrl
              ? "The address is being removed, so a secret typed here is not saved."
              : needs.secret
              ? "Required: enter the secret for this address."
              : alert.secretSet
              ? "Leave blank to keep the current one."
              : "Needed once you enter an address."}
            error={errors["alert.secret"]}
            type="password"
            autoComplete="new-password"
            value={draft.secret}
            onValue={(secret) => onChange({ ...draft, secret })}
            removable={alert.secretSet}
            removed={draft.removeSecret}
            removeLabel="Remove secret"
            onRemoved={(removeSecret) => onChange({ ...draft, removeSecret, secret: "" })}
          />
        )}

        {draft.format === "ntfy" && (
          <Credential
            label="Access token (optional)"
            status={alert.tokenSet ? "Set" : "Not set"}
            help={draft.removeUrl
              ? "The address is being removed, so a token typed here is not saved."
              : needs.tokenDropped
              ? "The stored token is dropped when the address changes. Enter it again if the topic is protected."
              : alert.tokenSet
              ? "Only for a protected topic. Leave blank to keep the current one."
              : "Only for a protected topic."}
            error={errors["alert.token"]}
            type="password"
            autoComplete="new-password"
            value={draft.token}
            onValue={(token) => onChange({ ...draft, token })}
            removable={alert.tokenSet}
            removed={draft.removeToken}
            removeLabel="Remove token"
            onRemoved={(removeToken) => onChange({ ...draft, removeToken, token: "" })}
          />
        )}
      </CardContent>
    </Card>
  );
}

/** A write-only value: whether it is set, a box for a new one, and a way to clear it. The secret and token
 *  use autoComplete="new-password", which keeps saved logins from being filled in where "off" does not. */
function Credential({
  label, status, help, error, type, autoComplete, value, onValue, removable, removed, removeLabel, onRemoved,
  required = false,
}: {
  label: string;
  status: string;
  help: string;
  error?: string;
  type: "url" | "password";
  autoComplete: "off" | "new-password";
  value: string;
  onValue: (value: string) => void;
  removable: boolean;
  removed: boolean;
  removeLabel: string;
  onRemoved: (removed: boolean) => void;
  /** Removing it isn't enough: the box stays open for a replacement. */
  required?: boolean;
}) {
  const closed = removed && !required;
  return (
    <Field
      label={label}
      error={error}
      help={<><strong className="font-medium text-muted">{status}.</strong> {!removed
        ? help
        : required
          ? "A generic webhook needs a secret: enter a replacement, or remove the address."
          : "Will be removed when you save."}</>}
    >
      {(control) => (
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <Input
              {...control}
              type={type}
              autoComplete={autoComplete}
              spellCheck={false}
              disabled={closed}
              value={value}
              onChange={(e) => onValue(e.target.value)}
            />
          </div>
          {removable && (
            <Button type="button" variant="outline" onClick={() => onRemoved(!removed)}>
              {removed ? "Keep it" : removeLabel}
            </Button>
          )}
        </div>
      )}
    </Field>
  );
}
