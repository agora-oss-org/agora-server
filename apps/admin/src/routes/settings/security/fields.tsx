// Labelled controls for the Security settings panel: help and errors are tied to their input.
import { useId, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Label } from "../../../components/ui/Input";

export const selectClass =
  "h-10 w-full rounded-lg border border-border bg-bg px-3 text-sm text-fg outline-none transition-colors " +
  "hover:border-border-strong focus:border-primary focus:ring-2 focus:ring-primary/30 " +
  "disabled:cursor-not-allowed disabled:opacity-50";

export interface ControlProps {
  id: string;
  "aria-describedby": string | undefined;
  "aria-invalid": boolean | undefined;
}

export function Field({
  label, help, error, children,
}: {
  label: string;
  help?: ReactNode;
  error?: string;
  children: (control: ControlProps) => ReactNode;
}) {
  const id = useId();
  const describedBy = [help ? `${id}-help` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ");
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children({ id, "aria-describedby": describedBy || undefined, "aria-invalid": error ? true : undefined })}
      {help ? <p id={`${id}-help`} className="text-xs text-faint">{help}</p> : null}
      <ErrorText id={`${id}-error`} error={error} />
    </div>
  );
}

export function ErrorText({ id, error }: { id?: string; error?: string }) {
  if (!error) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-xs text-danger">
      <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>{error}</span>
    </p>
  );
}

export function Checkbox({
  label, help, checked, onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="size-4 accent-primary focus-visible:ring-2 focus-visible:ring-primary/60"
          checked={checked}
          aria-describedby={help ? id : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
      </label>
      {help ? <p id={id} className="text-xs text-faint">{help}</p> : null}
    </div>
  );
}
