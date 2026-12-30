// Whether detection is working, at the top of the Security tab.
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { SecurityDetectorStatus } from "@agora-server/contract";
import { detectorBanner } from "../../lib/security";
import { useNow } from "./useNow";
import { Card } from "../../components/ui/Card";
import { cn } from "../../lib/cn";

export function DetectorBanner({ status, failed }: { status: SecurityDetectorStatus | undefined; failed: boolean }) {
  const now = useNow();
  if (!status) {
    return failed ? (
      <Card className="p-4 text-sm text-warning" role="alert">
        Couldn't check detection status.
      </Card>
    ) : null;
  }
  const { healthy, headline, announcement, warnings, inactiveRules } = detectorBanner(status, now, failed);
  const Icon = healthy ? CheckCircle2 : AlertTriangle;

  return (
    <Card className={cn("space-y-2 p-4 text-sm", healthy ? "" : "border-warning/50")}>
      <p className="flex items-center gap-2 font-medium text-fg">
        <Icon aria-hidden className={cn("size-4 shrink-0", healthy ? "text-success" : "text-warning")} />
        {headline}
      </p>
      {/* The live region: the headline's minute count stays outside it, or it would be read every minute. */}
      <div role="status">
        <p className="sr-only">{announcement}</p>
        {warnings.length > 0 ? (
          <ul className="list-disc space-y-1 pl-10 text-warning">
            {warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        ) : null}
      </div>
      {inactiveRules.length > 0 ? (
        <div className="pl-6 text-muted">
          <p>Rules not running:</p>
          <ul className="list-disc pl-4">
            {inactiveRules.map((r) => <li key={r.title}>{r.title} — {r.reason}</li>)}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}
