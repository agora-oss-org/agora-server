// Small pieces shared by the Security tab's views.
import type { SelectHTMLAttributes, ReactNode } from "react";
import { ChevronLeft, ChevronRight, ShieldOff } from "lucide-react";
import type { PaginationMeta } from "@agora-server/contract";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";

export function NotAvailable() {
  return (
    <EmptyState
      icon={ShieldOff}
      title="Not available for this login"
      description="Security flags and the sign-in ledger are for project admins with full access. Read-only logins can't open them."
    />
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs font-medium text-muted">
      {label}
      {children}
    </label>
  );
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className="h-10 rounded-lg border border-border bg-bg px-3 text-sm text-fg outline-none hover:border-border-strong focus:border-primary focus:ring-2 focus:ring-primary/30"
      {...props}
    />
  );
}

export function Pager({ meta, onPage }: { meta: PaginationMeta | undefined; onPage: (page: number) => void }) {
  if (!meta || (meta.totalPages <= 1 && meta.page <= 1)) return null;
  return (
    <div className="flex items-center justify-between text-sm text-muted">
      <span>Page {meta.page} of {meta.totalPages} · {meta.totalItems} total</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={meta.page <= 1} onClick={() => onPage(meta.page - 1)}>
          <ChevronLeft /> Prev
        </Button>
        <Button size="sm" variant="outline" disabled={!meta.hasMore} onClick={() => onPage(meta.page + 1)}>
          Next <ChevronRight />
        </Button>
      </div>
    </div>
  );
}
