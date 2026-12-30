import { beforeEach, describe, it, expect, vi } from "vitest";
import type { ModeratedReport, Report } from "@agora-server/contract";
import { ApiError, api, apiBlob } from "./api.js";
import { actOnReport, openReportedFile, openReportedPicture, reportedMessage } from "./moderation.js";

vi.mock("./api.js", async (original) => ({ ...(await original<typeof import("./api.js")>()), api: vi.fn(), apiBlob: vi.fn() }));

const snap = (content: string) => ({ content, gif: null, takenAt: "2026-01-01T00:00:00.000Z" });
const state = { edited: false, deleted: false, removed: false, gone: false, content: "first", gif: null };
const item = (over: Partial<ModeratedReport> = {}) => ({
  target: { content: "first", moderationStatus: null }, targetState: state, snapshot: snap("first"),
  userReports: [{ id: "r1", snapshot: snap("first") }, { id: "r2", snapshot: snap("second") }], ...over,
}) as unknown as ModeratedReport;

describe("reportedMessage", () => {
  it("shows the words the opened report was about", () => {
    expect(reportedMessage(item(), "r1")).toMatchObject({ content: "first", notes: [] });
    expect(reportedMessage(item(), "r2")!.content).toBe("second");
  });
  it("keeps the reported words and says what changed", () => {
    const m = reportedMessage(item({ targetState: { ...state, content: "nice", edited: true, deleted: true, removed: true } }), "r1")!;
    expect(m.content).toBe("first");
    expect(m.notes).toEqual(["Edited. It now reads: nice", "Deleted by its author.", "Already removed by a moderator."]);
  });
  it("still shows them when the message is gone", () => {
    const m = reportedMessage(item({ target: null, targetState: { ...state, gone: true, content: null } }), "r1")!;
    expect(m.content).toBe("first");
    expect(m.notes).toHaveLength(1);
  });
});

describe("a reported message's files", () => {
  const file = { id: "f1", type: "image", mimeType: "image/webp", size: 3, width: 1, height: 1 };
  const blobOf = (type: string) => vi.mocked(apiBlob).mockResolvedValueOnce(new Blob(["abc"], { type }));

  it("come from the report's own list, never from an address on the message", () => {
    const m = reportedMessage(item({ files: [file], target: { content: "first", files: [{ originalPath: "https://bucket.test/x" }] } }), "r2")!;
    expect(m).toMatchObject({ reportedFiles: [file], reportId: "r2" });
    expect(JSON.stringify(m)).not.toContain("bucket.test");
  });
  it("are read through the report, and only a plain picture keeps its type", async () => {
    blobOf("image/webp");
    expect((await openReportedFile("r1", file)).type).toBe("image/webp");
    expect(vi.mocked(apiBlob).mock.calls).toEqual([["/reports/r1/files/f1", { signal: undefined }]]);
    for (const [listed, served] of [["text/html", "text/html"], ["image/svg+xml", "image/svg+xml"], ["image/webp", "text/html"], [null, "image/png"]] as const) {
      blobOf(served);
      expect((await openReportedFile("r1", { ...file, mimeType: listed })).type).toBe("application/octet-stream");
    }
  });
  it("that are pictures are read one after the other, past one that failed or is no longer wanted", async () => {
    vi.mocked(apiBlob).mockReset();
    let fail = (_: Error) => {};
    vi.mocked(apiBlob).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const first = openReportedPicture("r1", file);
    const closed = new AbortController();
    const second = openReportedPicture("r1", { ...file, id: "f2" }, closed.signal);
    const third = openReportedPicture("r1", { ...file, id: "f3" });
    const outcomes = Promise.allSettled([first, second, third]);
    await new Promise((r) => setTimeout(r));
    expect(vi.mocked(apiBlob)).toHaveBeenCalledTimes(1);
    // A file being saved waits for no picture, and no picture for it.
    blobOf("text/plain");
    await openReportedFile("r1", { ...file, id: "saved" });
    closed.abort();
    blobOf("image/webp");
    fail(new Error("429"));
    expect((await outcomes).map((o) => o.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(vi.mocked(apiBlob).mock.calls.map(([path]) => path)).toEqual(["/reports/r1/files/f1", "/reports/r1/files/saved", "/reports/r1/files/f3"]);
  });
});

describe("actOnReport on a space's chat report", () => {
  const report = { id: "r1", spaceId: "s1", targetType: "message", targetId: "m1" } as Report;
  const calls = () => vi.mocked(api).mock.calls.map(([path, o]) => [path, o?.body]);
  beforeEach(() => { vi.mocked(api).mockReset(); });

  it("goes through the space, once", async () => {
    vi.mocked(api).mockResolvedValue({});
    await actOnReport(report, "removed", "rude");
    expect(calls()).toEqual([["/spaces/s1/chat/reports/r1", { actions: ["remove-message"], reason: "rude" }]]);
  });
  it.each(["removed", "dismiss"] as const)("falls back to the report itself when the space is deleted (%s)", async (action) => {
    vi.mocked(api).mockRejectedValueOnce(new ApiError(404, "spaces/not-found", "Space not found")).mockResolvedValue({});
    await actOnReport(report, action, "rude");
    expect(calls()[1]).toEqual(["/reports/r1/resolve", { action, reason: "rude" }]);
  });
  it.each([[404, "chat/message-not-found"], [404, "reports/not-found"], [403, "spaces/insufficient-role"]])("passes on any other refusal (%s %s)", async (status, code) => {
    vi.mocked(api).mockRejectedValue(new ApiError(status, code, "no"));
    await expect(actOnReport(report, "removed")).rejects.toMatchObject({ code });
    expect(calls()).toHaveLength(1);
  });
});
