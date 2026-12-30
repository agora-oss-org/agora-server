import { describe, it, expect } from "vitest";
import type { ModeratedReport } from "@agora-server/contract";
import { reportedMessage } from "./moderation.js";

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
    expect(m.notes).toEqual(["Edited. It now reads: nice", "Deleted by its author since.", "Already removed by a moderator."]);
  });
  it("still shows them when the message is gone", () => {
    const m = reportedMessage(item({ target: null, targetState: { ...state, gone: true, content: null } }), "r1")!;
    expect(m.content).toBe("first");
    expect(m.notes).toHaveLength(1);
  });
});
