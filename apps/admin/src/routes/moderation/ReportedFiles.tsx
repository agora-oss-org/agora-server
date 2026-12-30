// The files of a reported chat message. They have no address (a deleted message's file is somewhere nobody is told),
// so each is read through the API with the moderator's session: a picture is drawn, anything else can be saved.
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Paperclip } from "lucide-react";
import type { ReportedFile } from "@agora-server/contract";
import { Button } from "../../components/ui/Button";
import { isDrawable, openReportedFile, openReportedPicture } from "../../lib/moderation";

const sizeLabel = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const label = (f: ReportedFile) =>
  [f.mimeType ?? f.type, sizeLabel(f.size), f.width && f.height ? `${f.width} × ${f.height}` : null].filter(Boolean).join(" · ");

export function ReportedFiles({ reportId, files }: { reportId: string; files: ReportedFile[] }) {
  return (
    <div className="space-y-2">
      {files.map((f) => (isDrawable(f) ? <Picture key={f.id} reportId={reportId} file={f} /> : <Download key={f.id} reportId={reportId} file={f} />))}
    </div>
  );
}

function Picture({ reportId, file }: { reportId: string; file: ReportedFile }) {
  // Kept no longer than the dialog is open.
  const query = useQuery({ queryKey: ["reported-file", reportId, file.id], queryFn: ({ signal }) => openReportedPicture(reportId, file, signal), retry: false, gcTime: 0, staleTime: Infinity });
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!query.data) return;
    const url = URL.createObjectURL(query.data);
    setSrc(url);
    return () => { URL.revokeObjectURL(url); setSrc(null); };
  }, [query.data]);

  if (query.isError) return <p className="text-sm text-muted">Couldn't load a picture ({label(file)}).</p>;
  if (!src) return <p className="text-sm text-muted">Loading a picture…</p>;
  return <img src={src} alt={`Reported picture, ${label(file)}`} className="max-h-80 w-auto max-w-full rounded-lg border border-border" />;
}

function Download({ reportId, file }: { reportId: string; file: ReportedFile }) {
  const save = useMutation({
    mutationFn: () => openReportedFile(reportId, file),
    onSuccess: (blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `reported-file-${file.id}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },
  });
  return (
    <div className="flex items-center gap-2 text-sm text-muted">
      <Paperclip className="size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{label(file)}</span>
      <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => save.mutate()}>
        {save.isPending ? "Saving…" : "Save"}
      </Button>
      {save.isError ? <span className="text-warning">Couldn't load it.</span> : null}
    </div>
  );
}
