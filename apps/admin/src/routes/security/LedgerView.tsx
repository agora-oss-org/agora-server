// Search over the signal ledger: individual sign-in and account events, or hourly request counts. The
// filters live in the address bar so a flag can link straight to its rows.
import { useState, type FormEvent } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { ScrollText } from "lucide-react";
import {
  SECURITY_EVENT_TYPES, SECURITY_ROUTE_CLASSES, type SecurityActivity, type SecurityEvent,
} from "@agora-server/contract";
import {
  EVENT_TYPE_LABEL, LEDGER_FILTER_LABEL, eventTypeLabel, fromLocalInput, isAccessDenied, ledgerAccepts,
  ledgerErrorMessage, ledgerPath, ledgerStateFrom, toLocalInput, type LedgerFilters, type LedgerView as View,
} from "../../lib/security";
import { useLedgerActivity, useLedgerEvents } from "../../lib/security-api";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Input } from "../../components/ui/Input";
import { LoadingPanel } from "../../components/ui/Spinner";
import { Table, TBody, THead, Th, Td, Tr } from "../../components/ui/Table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/Tabs";
import { Field, NotAvailable, Pager, Select } from "./parts";

export function LedgerView() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const note = (location.state as { note?: string } | null)?.note;
  const state = ledgerStateFrom(params);
  const { view, filters, page } = state;

  // The flag's note about the search only applies to the search it came with, so only paging keeps it.
  const go = (next: { view: View; filters: LedgerFilters }, nextPage = 1) =>
    setParams(new URLSearchParams(ledgerPath(next, nextPage).split("?")[1]), {
      state: next.filters === filters && next.view === view ? location.state : null,
    });

  const events = useLedgerEvents(filters, page, view === "events");
  const activity = useLedgerActivity(filters, page, view === "activity");
  const query = view === "events" ? events : activity;

  if (isAccessDenied(query.error)) return <NotAvailable />;

  return (
    <Tabs
      value={view}
      onValueChange={(v) => {
        const next = v as View;
        go({ view: next, filters: Object.fromEntries(Object.entries(filters).filter(([k]) => ledgerAccepts(next, k))) });
      }}
    >
      <TabsList aria-label="Ledger listing">
        <TabsTrigger value="events">Events</TabsTrigger>
        <TabsTrigger value="activity">Activity</TabsTrigger>
      </TabsList>

      <TabsContent value={view} className="mt-4 space-y-3 focus:outline-none">
        {note ? <p className="text-sm text-warning">{note}</p> : null}
        {/* Remounts when the address bar changes, so the fields show what is being searched. */}
        <FilterForm
          key={JSON.stringify([view, filters])}
          view={view}
          filters={filters}
          onSearch={(next) => go({ view, filters: next })}
        />
        {query.isError ? (
          <p role="alert" className="rounded-lg border border-danger/40 px-4 py-3 text-sm text-danger">
            {ledgerErrorMessage(query.error)}
          </p>
        ) : query.isLoading ? (
          <LoadingPanel />
        ) : !query.data?.data.length ? (
          <EmptyState
            icon={ScrollText}
            title="Nothing recorded"
            description={
              Object.keys(filters).length > 0 ? "Nothing matches these filters." : "There is nothing in the ledger yet."
            }
          />
        ) : view === "events" ? (
          <EventsTable rows={events.data?.data ?? []} />
        ) : (
          <ActivityTable rows={activity.data?.data ?? []} />
        )}
        {query.isError ? null : <Pager meta={query.data?.pagination} onPage={(p) => go({ view, filters }, p)} />}
      </TabsContent>
    </Tabs>
  );
}

const TEXT_FILTERS = ["profileId", "ip", "ipRange", "identifier"] as const;
const PLACEHOLDER: Record<(typeof TEXT_FILTERS)[number], string> = {
  profileId: "Full account id",
  ip: "203.0.113.9",
  ipRange: "203.0.113.0/24",
  identifier: "name@example.com",
};

function FilterForm({ view, filters, onSearch }: {
  view: View;
  filters: LedgerFilters;
  onSearch: (filters: LedgerFilters) => void;
}) {
  const [draft, setDraft] = useState<LedgerFilters>(() => ({
    ...filters,
    since: toLocalInput(filters.since),
    until: toLocalInput(filters.until),
  }));
  const set = (key: string, value: string) => setDraft((d) => ({ ...d, [key]: value }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next: LedgerFilters = {};
    for (const [key, raw] of Object.entries(draft)) {
      const value = key === "since" || key === "until" ? fromLocalInput(raw, filters[key]) : raw.trim();
      if (value && ledgerAccepts(view, key)) next[key] = value;
    }
    onSearch(next);
  };

  const select = (key: string, anything: string, options: [string, string][]) => (
    <Field label={LEDGER_FILTER_LABEL[key]!}>
      <Select value={draft[key] ?? ""} onChange={(e) => set(key, e.target.value)}>
        <option value="">{anything}</option>
        {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </Field>
  );

  return (
    <form onSubmit={submit} className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {view === "events" ? (
        <>
          {select("type", "Any event", SECURITY_EVENT_TYPES.map((t) => [t, EVENT_TYPE_LABEL[t]]))}
          {select("outcome", "Any outcome", [["success", "Succeeded"], ["failure", "Failed"]])}
        </>
      ) : (
        select("routeClass", "Any area", SECURITY_ROUTE_CLASSES.map((r) => [r, r]))
      )}
      {TEXT_FILTERS.filter((k) => ledgerAccepts(view, k)).map((key) => (
        <Field key={key} label={LEDGER_FILTER_LABEL[key]!}>
          <Input value={draft[key] ?? ""} onChange={(e) => set(key, e.target.value)} placeholder={PLACEHOLDER[key]} />
        </Field>
      ))}
      {(["since", "until"] as const).map((key) => (
        <Field key={key} label={LEDGER_FILTER_LABEL[key]!}>
          <Input type="datetime-local" step={1} value={draft[key] ?? ""} onChange={(e) => set(key, e.target.value)} />
        </Field>
      ))}
      <div className="flex gap-2">
        <Button type="submit">Search</Button>
        <Button type="button" variant="ghost" onClick={() => onSearch({})}>Clear</Button>
      </div>
    </form>
  );
}

const Mono = ({ value }: { value: string | null }) =>
  value ? <span className="break-all font-mono text-xs">{value}</span> : <span className="text-faint">—</span>;

function EventsTable({ rows }: { rows: SecurityEvent[] }) {
  return (
    <Table>
      <THead>
        <Tr className="hover:bg-transparent">
          <Th>Time</Th>
          <Th>Event</Th>
          <Th>Outcome</Th>
          <Th>Account</Th>
          <Th>Address</Th>
          <Th>Email</Th>
          <Th>Browser</Th>
        </Tr>
      </THead>
      <TBody>
        {rows.map((r) => (
          <Tr key={r.id}>
            <Td className="whitespace-nowrap text-muted">{new Date(r.occurredAt).toLocaleString()}</Td>
            <Td>{eventTypeLabel(r.type)}</Td>
            <Td>
              <Badge variant={r.outcome === "success" ? "muted" : "danger"}>
                {r.outcome === "success" ? "Succeeded" : "Failed"}
              </Badge>
            </Td>
            <Td><Mono value={r.profileId} /></Td>
            <Td><Mono value={r.ip} /></Td>
            <Td className="break-all">{r.identifier ?? <span className="text-faint">—</span>}</Td>
            {/* Client-supplied text: shown as text, cut short. */}
            <Td className="max-w-[12rem] truncate text-muted">
              <span title={r.userAgent ?? undefined}>{r.userAgent ?? "—"}</span>
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function ActivityTable({ rows }: { rows: SecurityActivity[] }) {
  return (
    <Table>
      <THead>
        <Tr className="hover:bg-transparent">
          <Th>Hour starting</Th>
          <Th>Account</Th>
          <Th>Address</Th>
          <Th>Area</Th>
          <Th>Kind</Th>
          <Th>Requests</Th>
          <Th>Refused</Th>
          <Th>Not found</Th>
          <Th>Slowed down</Th>
          <Th>Errors</Th>
        </Tr>
      </THead>
      <TBody>
        {rows.map((r) => (
          <Tr key={[r.hour, r.profileId, r.ip, r.routeClass, r.isWrite].join("|")}>
            <Td className="whitespace-nowrap text-muted">{new Date(r.hour).toLocaleString()}</Td>
            <Td><Mono value={r.profileId} /></Td>
            <Td><Mono value={r.ip} /></Td>
            <Td>{r.routeClass}</Td>
            <Td>{r.isWrite ? "Write" : "Read"}</Td>
            <Td>{r.requests}</Td>
            <Td>{r.denied}</Td>
            <Td>{r.notFound}</Td>
            <Td>{r.rateLimited}</Td>
            <Td>{r.errors}</Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
