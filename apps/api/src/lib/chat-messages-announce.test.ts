// Announcing an edited or hidden message when the database can't say who may show it: the change is stored already, so
// the open chat is still told, no inbox is, and the request goes on. An edit's words go out only when the message was
// read again and is not hidden.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { emit, log, getDb, recipients } = vi.hoisted(() => ({
  emit: vi.fn(), getDb: vi.fn(), recipients: vi.fn(),
  log: { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock("../realtime/socket.js", () => ({ emitMessageChanged: emit }));
vi.mock("./logger.js", () => ({ logger: log }));
vi.mock("../db/index.js", () => ({ getDb }));
vi.mock("./conversation-access.js", () => ({ conversationRecipientIds: recipients, inLiveConversation: vi.fn() }));

import { announceMessageEdited, announceMessageHidden, type ChatMessageRow } from "./chat-messages.js";

const msg = { id: "msg-1", projectId: "proj-1", conversationId: "convo-1", parentMessageId: null };
const ids = { messageId: "msg-1", conversationId: "convo-1" };
const failure = () => new Error("failed query, params: msg-1, convo-1");
const nothingNewer = () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) });

beforeEach(() => {
  vi.resetAllMocks();
  getDb.mockImplementation(nothingNewer);
  recipients.mockResolvedValue(["user-1"]);
});

it("tells the inboxes when both lookups answer", async () => {
  await announceMessageHidden(msg);
  expect(emit.mock.calls).toEqual([["convo-1", "proj-1", ["user-1"], "message:removed", ids]]);
  expect(log.error).not.toHaveBeenCalled();
});

describe.each([
  ["how recent the message is", () => getDb.mockImplementation(() => { throw failure(); })],
  ["who has access", () => recipients.mockRejectedValue(failure())],
])("when it can't be read %s", (_label, fail) => {
  it("still tells the conversation's room, no inbox, and logs no id", async () => {
    fail();
    const at = new Date();
    await announceMessageHidden(msg, at);
    await announceMessageHidden(msg);
    expect(emit.mock.calls).toEqual([
      ["convo-1", "proj-1", [], "message:deleted", { ...ids, userDeletedAt: at }],
      ["convo-1", "proj-1", [], "message:removed", ids],
    ]);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([log.error.mock.calls, log.debug.mock.calls])).not.toMatch(/msg-1|proj-1|convo-1/);
  });
});

describe("announceMessageEdited", () => {
  const at = new Date();
  const uuid = "00000000-0000-4000-8000-000000000001"; // findMessage takes nothing else
  const row = {
    ...msg, id: uuid, content: "words", gif: null, mentions: [], metadata: {}, editedAt: at, userDeletedAt: null, moderationStatus: null,
  } as unknown as ChatMessageRow;
  const payload = { messageId: uuid, conversationId: "convo-1", content: "words", gif: null, mentions: [], metadata: {}, editedAt: at };
  /** What each query answers, in order: how recent the message is, then the message as it is now. */
  const answers = (...queue: (unknown[] | Error)[]) => getDb.mockImplementation(() => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => {
    const next = queue.shift()!;
    if (next instanceof Error) throw next;
    return next;
  } }) }) }) }));

  it("tells the room and the inboxes what the message says now", async () => {
    answers([], [{ ...row, content: "edited again" }]);
    await announceMessageEdited(row);
    expect(emit.mock.calls).toEqual([["convo-1", "proj-1", ["user-1"], "message:updated", { ...payload, content: "edited again" }]]);
  });

  const HIDDEN: [string, unknown[]][] = [
    ["deleted", [{ ...row, userDeletedAt: at }]],
    ["removed", [{ ...row, moderationStatus: "removed" }]],
    ["gone with its conversation", []],
  ];
  // How each lookup for the inboxes can fail; the answers it leaves for the queries before the message is read again.
  const FAILURES: [string, () => (unknown[] | Error)[]][] = [
    ["how recent the message is", () => [failure()]],
    ["who has access", () => { recipients.mockRejectedValue(failure()); return [[]]; }],
  ];
  const noIdsOrWords = () => expect(JSON.stringify([log.error.mock.calls, log.debug.mock.calls])).not.toMatch(/msg-1|proj-1|convo-1|"words|0000/);

  it.each(HIDDEN)("tells nobody when the message was %s meanwhile", async (_label, now) => {
    answers([], now);
    await announceMessageEdited(row);
    expect(emit).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  describe.each(FAILURES)("when it can't be read %s", (_label, fail) => {
    it("tells the room what the message says now, and no inbox", async () => {
      answers(...fail(), [{ ...row, content: "edited again" }]);
      await announceMessageEdited(row);
      expect(emit.mock.calls).toEqual([["convo-1", "proj-1", [], "message:updated", { ...payload, content: "edited again" }]]);
      expect(log.error).toHaveBeenCalledTimes(1);
      noIdsOrWords();
    });

    it.each(HIDDEN)("still tells nobody when the message was %s meanwhile", async (_hidden, now) => {
      answers(...fail(), now);
      await announceMessageEdited(row);
      expect(emit).not.toHaveBeenCalled();
    });

    it("tells nobody when the message can't be read again either", async () => {
      answers(...fail(), failure());
      await announceMessageEdited(row);
      expect(emit).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledTimes(2);
      noIdsOrWords();
    });
  });

  it("tells nobody, and does not throw, when only the message can't be read again", async () => {
    answers([], failure());
    await announceMessageEdited(row);
    expect(emit).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    noIdsOrWords();
  });
});
