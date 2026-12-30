// Security — what the detection rules flagged, the signal ledger behind it, and whether detection is
// running. For project admins with full access; it informs only, with no action against anyone.
import { useSearchParams } from "react-router-dom";
import { Flag, ScrollText } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { canSeeSecurity, isAccessDenied } from "../lib/security";
import { useRefreshFlagsOnNewRun, useSecurityStatus } from "../lib/security-api";
import { PageHeader } from "../components/ui/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/Tabs";
import { DetectorBanner } from "./security/DetectorBanner";
import { FlagsView } from "./security/FlagsView";
import { LedgerView } from "./security/LedgerView";
import { NotAvailable, TAB_PANEL } from "./security/parts";

const DESCRIPTION = "Suspicious sign-in and request patterns, and the records behind them.";

export function SecurityPage() {
  const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "ledger" ? "ledger" : "flags";
  const allowed = canSeeSecurity(auth, auth.user);
  const status = useSecurityStatus(allowed);
  useRefreshFlagsOnNewRun(status.data?.lastFinishedAt);

  if (!allowed || isAccessDenied(status.error)) {
    return (
      <>
        <PageHeader title="Security" description={DESCRIPTION} />
        <NotAvailable />
      </>
    );
  }

  return (
    <>
      <PageHeader title="Security" description={DESCRIPTION} />
      <DetectorBanner status={status.data} failed={status.isError} />

      {/* Changing tab drops the ledger's filters from the address bar. */}
      <Tabs value={tab} onValueChange={(v) => setParams(v === "ledger" ? { tab: "ledger" } : {})}>
        <TabsList aria-label="Security views">
          <TabsTrigger value="flags">
            <Flag className="size-4" /> Flags
          </TabsTrigger>
          <TabsTrigger value="ledger">
            <ScrollText className="size-4" /> Ledger
          </TabsTrigger>
        </TabsList>
        <TabsContent value="flags" className={TAB_PANEL}>
          <FlagsView status={status.data} />
        </TabsContent>
        <TabsContent value="ledger" className={TAB_PANEL}>
          <LedgerView />
        </TabsContent>
      </Tabs>
    </>
  );
}
