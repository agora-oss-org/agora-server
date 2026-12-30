// Security detection settings: the rules that raise flags, and the alert webhook. GET/PATCH
// /settings/security + POST /admin/security/alerts/test. Project admins read; a project owner changes.
// The alert address, secret and token are write-only and are dropped from the page once saved.
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Save, Send } from "lucide-react";
import type { SecurityConfigView } from "@agora-server/contract";
import { Card } from "../../components/ui/Card";
import { Button } from "../../components/ui/Button";
import { LoadingPanel } from "../../components/ui/Spinner";
import { UnsavedBanner } from "../../components/ui/UnsavedBanner";
import { useToast } from "../../components/ui/Toast";
import { useAuth } from "../../auth/AuthContext";
import { track } from "../../lib/analytics";
import { isAccessDenied } from "../../lib/security";
import {
  buildPatch, canEditSecurity, draftFrom, hasUnsavedChanges, saveFailure, testResultMessage, validateDraft,
  type SaveFailure, type SecurityDraft,
} from "../../lib/security-settings";
import { getSecurityConfig, testSecurityAlert, updateSecurityConfig } from "../../lib/settings";
import { RulesSection } from "./security/RulesSection";
import { SignupsSection } from "./security/SignupsSection";
import { AlertsSection } from "./security/AlertsSection";
import { ErrorText } from "./security/fields";

const QUERY_KEY = ["settings", "security"];

export function SecurityPanel() {
  const auth = useAuth();
  // Read afresh each time the panel opens: the form holds its own copy while it is open.
  const { data, isLoading, error } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => getSecurityConfig(signal),
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  if (isLoading) return <LoadingPanel label="Loading security settings…" />;
  // A failed re-read keeps the form: only having nothing to show replaces it.
  if (!data) {
    return (
      <Card className="p-5">
        <p className="text-sm text-danger">
          {isAccessDenied(error)
            ? "Security settings aren’t available to this login."
            : `Couldn’t load security settings: ${(error as Error | null)?.message ?? "unknown error"}`}
        </p>
      </Card>
    );
  }
  return <SecurityForm initial={data} canEdit={canEditSecurity(auth, auth.user)} />;
}

function SecurityForm({ initial, canEdit }: { initial: SecurityConfigView; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const form = useRef<HTMLFormElement>(null);
  const [loaded, setLoaded] = useState(initial);
  const [draft, setDraft] = useState(() => draftFrom(initial));
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [blockedSaves, setBlockedSaves] = useState(0);
  const [domainChecked, setDomainChecked] = useState(false);
  // Set when something was refused; the effect below moves focus once the fields are enabled again.
  const focusInvalid = useRef(false);

  const test = useMutation({ mutationFn: testSecurityAlert, gcTime: 0 });

  // No mutation variables: the patch can carry a secret, and TanStack would keep it.
  const save = useMutation({
    mutationFn: () => updateSecurityConfig(buildPatch(loaded, draft)),
    gcTime: 0,
    onSuccess: (view) => {
      track("admin-settings-save", { panel: "security" });
      setLoaded(view);
      setDraft(draftFrom(view));
      setBlockedSaves(0);
      // Drops the finished mutation, whose closure holds the draft that was sent.
      save.reset();
      qc.setQueryData(QUERY_KEY, view);
      void qc.invalidateQueries({ queryKey: ["security", "status"] });
      toast({ title: "Security settings saved", variant: "success" });
    },
    onError: (e) => {
      const refused = saveFailure(e);
      setFailure(refused);
      if (refused.field) focusInvalid.current = true;
      if (refused.denied) {
        // The form locks: show what is stored, and keep nothing that was typed.
        setDraft(draftFrom(loaded));
        save.reset();
      }
    },
  });

  const editable = canEdit && !failure?.denied;
  const dirty = editable && hasUnsavedChanges(loaded, draft);
  const invalid = dirty ? validateDraft(loaded, draft) : {};
  const errors = failure?.field ? { ...invalid, [failure.field]: failure.message } : invalid;
  const problems = Object.keys(invalid).length;

  const change = (next: SecurityDraft) => {
    setDraft(next);
    setFailure(null);
    test.reset();
  };

  useEffect(() => {
    if (!focusInvalid.current || save.isPending) return;
    focusInvalid.current = false;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)')?.focus();
  });

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!dirty || save.isPending) return;
    if (problems) {
      focusInvalid.current = true;
      setDomainChecked(true);
      return setBlockedSaves((n) => n + 1);
    }
    setFailure(null);
    test.reset();
    save.mutate();
  }

  const testResult = test.data ?? test.error;
  const message = testResult ? testResultMessage(testResult) : null;

  return (
    <form ref={form} onSubmit={onSubmit} noValidate className="space-y-5">
      {dirty && <UnsavedBanner />}
      {!editable && (
        <p role="status" className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm text-muted">
          {failure?.denied ? failure.message : "View only. Only a project owner can change these settings."}
        </p>
      )}
      <fieldset disabled={!editable || save.isPending} className="min-w-0 space-y-5">
        <RulesSection draft={draft} errors={errors} onChange={change} />
        <SignupsSection
          draft={draft}
          errors={errors}
          domainChecked={domainChecked}
          onDomainChecked={setDomainChecked}
          onChange={change}
        />
        <AlertsSection loaded={loaded} draft={draft} errors={errors} onChange={change} />
      </fieldset>

      {editable && (
        <div className="space-y-2">
          <div role="alert" className="flex flex-col items-end gap-1">
            <ErrorText error={failure?.message} />
            <ErrorText error={blockedSaves > 0 && problems ? "Fix the marked fields, then save." : undefined} />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3">
            {dirty && <span className="text-xs text-faint">Save first: the test uses the saved settings.</span>}
            <Button
              type="button"
              variant="outline"
              disabled={dirty || save.isPending || test.isPending}
              onClick={() => test.mutate()}
            >
              <Send />
              {test.isPending ? "Sending…" : "Send test alert"}
            </Button>
            <Button type="button" variant="ghost" disabled={!dirty || save.isPending} onClick={() => change(draftFrom(loaded))}>
              Discard
            </Button>
            <Button type="submit" disabled={!dirty || save.isPending}>
              <Save />
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
          </div>
          <div role="status" className="flex justify-end">
            {message?.ok ? (
              <p className="flex items-center gap-1.5 text-xs text-fg">
                <CircleCheck className="size-3.5" aria-hidden /> {message.text}
              </p>
            ) : (
              <ErrorText error={message?.text} />
            )}
          </div>
        </div>
      )}
    </form>
  );
}
