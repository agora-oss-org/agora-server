// The list of flags: Open / Dismissed / All, filtered by severity and rule. A row opens FlagDetail.
import { useState } from "react";
import { BellRing, Flag } from "lucide-react";
import {
  FLAG_SEVERITIES, RULE_TITLES, SECURITY_RULES,
  type FlagSeverity, type SecurityDetectorStatus, type SecurityRuleKey,
} from "@agora-server/contract";
import {
  FLAG_STATUS_LABEL, SEVERITY_BADGE, SEVERITY_LABEL, SUBJECT_LABEL, flagFilters, flagIsActive, isAccessDenied,
  type FlagTab,
} from "../../lib/security";
import { useSecurityFlags } from "../../lib/security-api";
import { relativeTime } from "../../lib/time";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingPanel } from "../../components/ui/Spinner";
import { Table, TBody, THead, Th, Td, Tr } from "../../components/ui/Table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/Tabs";
import { FlagDetail } from "./FlagDetail";
import { Field, NotAvailable, Pager, Select } from "./parts";

const EMPTY: Record<FlagTab, string> = {
  open: "Nothing needs a look right now.",
  dismissed: "No flag has been dismissed.",
  all: "No flags have been raised.",
};

export function FlagsView({ status }: { status: SecurityDetectorStatus | undefined }) {
  const [tab, setTab] = useState<FlagTab>("open");
  const [severity, setSeverity] = useState<FlagSeverity | "">("");
  const [rule, setRule] = useState<SecurityRuleKey | "">("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const query = useSecurityFlags(flagFilters(tab, severity, rule, page));

  const flags = query.data?.data ?? [];
  const filtered = severity !== "" || rule !== "";

  let body;
  if (isAccessDenied(query.error)) body = <NotAvailable />;
  else if (query.isError) body = <EmptyState icon={Flag} title="Couldn't load flags" description={query.error.message} />;
  else if (query.isLoading) body = <LoadingPanel />;
  else if (flags.length === 0) {
    body = (
      <EmptyState icon={Flag} title="No flags here" description={filtered ? "No flags match these filters." : EMPTY[tab]} />
    );
  } else {
    body = (
      <Table>
        <THead>
          <Tr className="hover:bg-transparent">
            <Th>Severity</Th>
            <Th>Rule</Th>
            <Th>About</Th>
            <Th>Count</Th>
            <Th>First seen</Th>
            <Th>State</Th>
            <Th className="text-right">Action</Th>
          </Tr>
        </THead>
        <TBody>
          {flags.map((f) => (
            <Tr key={f.id}>
              <Td><Badge variant={SEVERITY_BADGE[f.severity]}>{SEVERITY_LABEL[f.severity]}</Badge></Td>
              <Td>{f.ruleTitle}</Td>
              <Td className="max-w-[18rem] break-all">
                <span className="block text-xs text-faint">{SUBJECT_LABEL[f.subjectType]}</span>
                <span className="font-mono text-xs">{f.subjectValue}</span>
              </Td>
              <Td>
                {f.count}
                {f.peakCount > f.count ? <span className="text-xs text-faint"> (peak {f.peakCount})</span> : null}
              </Td>
              <Td className="text-muted">
                <time dateTime={f.firstSeenAt} title={new Date(f.firstSeenAt).toLocaleString()}>
                  {relativeTime(f.firstSeenAt)}
                </time>
              </Td>
              <Td>
                <div className="flex flex-wrap gap-1">
                  {flagIsActive(f, status) ? <Badge variant="warning">Still active</Badge> : null}
                  {f.status !== "open" ? <Badge variant="muted">{FLAG_STATUS_LABEL[f.status]}</Badge> : null}
                  {f.alerted ? <Badge variant="outline"><BellRing aria-hidden /> Alerted</Badge> : null}
                </div>
              </Td>
              <Td className="text-right">
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Details of ${f.ruleTitle}, ${f.subjectValue}`}
                  onClick={() => setOpenId(f.id)}
                >
                  Details
                </Button>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    );
  }

  return (
    <Tabs value={tab} onValueChange={(v) => { setTab(v as FlagTab); setPage(1); }}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <TabsList aria-label="Flag status">
          <TabsTrigger value="open">Open</TabsTrigger>
          <TabsTrigger value="dismissed">Dismissed</TabsTrigger>
          <TabsTrigger value="all">All</TabsTrigger>
        </TabsList>
        <div className="flex flex-wrap gap-3">
          <Field label="Severity">
            <Select value={severity} onChange={(e) => { setSeverity(e.target.value as FlagSeverity | ""); setPage(1); }}>
              <option value="">Any severity</option>
              {FLAG_SEVERITIES.map((s) => <option key={s} value={s}>{SEVERITY_LABEL[s]}</option>)}
            </Select>
          </Field>
          <Field label="Rule">
            <Select value={rule} onChange={(e) => { setRule(e.target.value as SecurityRuleKey | ""); setPage(1); }}>
              <option value="">Any rule</option>
              {SECURITY_RULES.map((r) => <option key={r} value={r}>{RULE_TITLES[r]}</option>)}
            </Select>
          </Field>
        </div>
      </div>

      <TabsContent value={tab} className="mt-4 space-y-3 focus:outline-none">
        {body}
        <Pager meta={query.data?.pagination} onPage={setPage} />
      </TabsContent>

      <FlagDetail id={openId} status={status} onClose={() => setOpenId(null)} />
    </Tabs>
  );
}
