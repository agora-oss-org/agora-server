// One flag: its evidence in plain words, the way into the ledger, a note, and Dismiss. This version only
// informs: there is deliberately nothing here that acts against an address or an account.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Search } from "lucide-react";
import { SECURITY_FLAG_NOTE_MAX, type SecurityDetectorStatus, type SecurityFlag } from "@agora-server/contract";
import {
  FLAG_STATUS_LABEL, SEVERITY_BADGE, SEVERITY_LABEL, SUBJECT_LABEL, canSaveNote, describeEvidence, flagIsActive,
  isAccessDenied, ledgerLinkFor, ledgerPath,
} from "../../lib/security";
import { useFlagActions, useSecurityFlag } from "../../lib/security-api";
import { ApiError } from "../../lib/api";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../components/ui/Dialog";
import { LoadingPanel } from "../../components/ui/Spinner";
import { useToast } from "../../components/ui/Toast";
import { NotAvailable } from "./parts";
import { useNow } from "./useNow";

export function FlagDetail({ id, status, onClose, onReturnFocus }: {
  id: string | null;
  status: SecurityDetectorStatus | undefined;
  onClose: () => void;
  onReturnFocus: () => void;
}) {
  const query = useSecurityFlag(id);
  return (
    <Dialog open={!!id} onOpenChange={(o) => !o && onClose()}>
      {/* There is no Dialog trigger, so Radix has nowhere of its own to return focus to. */}
      <DialogContent
        className="flex max-h-[88vh] flex-col sm:max-w-2xl"
        onCloseAutoFocus={(e) => { e.preventDefault(); onReturnFocus(); }}
      >
        {query.data && !isAccessDenied(query.error) ? (
          <FlagBody key={query.data.id} flag={query.data} status={status} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Flag</DialogTitle>
              <DialogDescription>
                {query.isError ? query.error.message : "Loading the flag."}
              </DialogDescription>
            </DialogHeader>
            <div className="p-6">
              {isAccessDenied(query.error) ? <NotAvailable /> : query.isError ? null : <LoadingPanel />}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const time = (iso: string) => new Date(iso).toLocaleString();

function FlagBody({ flag, status }: { flag: SecurityFlag; status: SecurityDetectorStatus | undefined }) {
  const toast = useToast();
  const { dismiss, saveNote } = useFlagActions(flag.id);
  // Null until typed in, so a note saved by someone else shows up on refresh.
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const note = draft ?? flag.note ?? "";
  const busy = dismiss.isPending || saveNote.isPending;
  const now = useNow();

  // A button that is disabled or replaced loses the keyboard: say where it goes next.
  const title = useRef<HTMLSpanElement>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<"note" | "dismiss" | "cancel" | null>(null);
  useEffect(() => {
    if (busy || !focusNext.current) return;
    const target = { note: noteBox, dismiss: dismissButton, cancel: cancelButton }[focusNext.current].current;
    // No Dismiss button once the flag isn't open: the title then, which names it.
    (target ?? title.current)?.focus();
    focusNext.current = null;
  });

  const { facts, samples } = describeEvidence(flag);
  const link = ledgerLinkFor(flag);

  // Fixed titles and the server's own message: neither names who the flag is about.
  const fail = (title: string) => (e: unknown) => {
    const taken = e instanceof ApiError && e.status === 409;
    toast({
      title: taken ? "This flag is no longer open" : title,
      description: taken ? "Someone else got there first. The flag has been refreshed." : (e as Error).message,
      variant: "danger",
    });
    setConfirming(false);
  };

  return (
    <>
      <DialogHeader className="shrink-0">
        <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
          <span ref={title} tabIndex={-1} className="rounded focus-visible:ring-2 focus-visible:ring-primary/60">
            {flag.ruleTitle}
          </span>
          <Badge variant={SEVERITY_BADGE[flag.severity]}>{SEVERITY_LABEL[flag.severity]} severity</Badge>
          <Badge variant="muted">{FLAG_STATUS_LABEL[flag.status]}</Badge>
          {flagIsActive(flag, status, now) ? <Badge variant="warning">Still active</Badge> : null}
        </DialogTitle>
        <DialogDescription className="break-all">
          {SUBJECT_LABEL[flag.subjectType]}: <span className="font-mono">{flag.subjectValue}</span>
        </DialogDescription>
      </DialogHeader>

      <DialogBody className="min-h-0 flex-1 overflow-y-auto">
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-sm">
          {[
            ...facts,
            { label: "First seen", value: time(flag.firstSeenAt) },
            { label: "Last seen", value: time(flag.lastSeenAt) },
            { label: "Alert sent", value: flag.alerted ? "Yes" : "No" },
            ...(flag.dismissedAt ? [{ label: "Dismissed", value: time(flag.dismissedAt) }] : []),
            ...(flag.suppressUntil ? [{ label: "Hidden until", value: time(flag.suppressUntil) }] : []),
          ].map((f) => (
            <div key={f.label} className="contents">
              <dt className="text-muted">{f.label}</dt>
              <dd className="text-right text-fg">{f.value}</dd>
            </div>
          ))}
        </dl>

        {samples.map((s) => (
          <div key={s.label} className="space-y-1">
            <h3 className="text-sm font-medium text-fg">{s.label}</h3>
            <ul className="max-h-32 overflow-y-auto rounded-lg border border-border bg-bg p-2 font-mono text-xs text-muted">
              {s.values.map((v, i) => <li key={i} className="break-all">{v}</li>)}
            </ul>
          </div>
        ))}

        <details className="text-xs text-faint">
          <summary className="cursor-pointer">Raw evidence</summary>
          <pre className="mt-2 overflow-x-auto rounded-lg border border-border bg-bg p-2">
            {JSON.stringify(flag.evidence, null, 2)}
          </pre>
        </details>

        <Button asChild variant="outline" size="sm">
          <Link to={ledgerPath(link)} state={{ note: link.note }}>
            <Search aria-hidden /> View in ledger
          </Link>
        </Button>

        <div className="space-y-2 border-t border-border pt-4">
          <label className="block space-y-1 text-sm font-medium text-fg">
            Note
            <textarea
              ref={noteBox}
              value={note}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              maxLength={SECURITY_FLAG_NOTE_MAX}
              placeholder="What did you find? Other admins can read this."
              className="w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm font-normal text-fg placeholder:text-faint focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !canSaveNote(note, flag.note)}
              onClick={() => { focusNext.current = "note"; saveNote.mutate(note.trim(), {
                onSuccess: () => { setDraft(null); toast({ title: "Note saved", variant: "success" }); },
                onError: fail("Couldn't save the note"),
              }); }}
            >
              Save note
            </Button>
            {flag.note ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => { focusNext.current = "note"; saveNote.mutate(null, {
                  onSuccess: () => { setDraft(null); toast({ title: "Note cleared", variant: "success" }); },
                  onError: fail("Couldn't clear the note"),
                }); }}
              >
                Clear note
              </Button>
            ) : null}
          </div>
        </div>

        {flag.status === "open" ? (
          <div className="space-y-2 border-t border-border pt-4">
            {confirming ? (
              <>
                <p className="text-sm text-muted">
                  Dismissing hides this for 24 hours — if it happens again after that, a new flag is raised. Anything
                  in the note box is saved with it.
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => { focusNext.current = "dismiss"; dismiss.mutate(note, {
                      onSuccess: () => {
                        setDraft(null);
                        setConfirming(false);
                        toast({ title: "Flag dismissed", variant: "success" });
                      },
                      onError: fail("Couldn't dismiss the flag"),
                    }); }}
                  >
                    Confirm dismiss
                  </Button>
                  <Button
                    ref={cancelButton}
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => { focusNext.current = "dismiss"; setConfirming(false); }}
                  >
                    Cancel
                  </Button>
                </div>
              </>
            ) : (
              <Button
                ref={dismissButton}
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => { focusNext.current = "cancel"; setConfirming(true); }}
              >
                Dismiss
              </Button>
            )}
          </div>
        ) : null}
      </DialogBody>
    </>
  );
}
