// announceMessageHidden when the database can't say who may show the message: the message is hidden already, so
// the open chat is still told, no inbox is, and the request goes on.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { emit, log, getDb, recipients } = vi.hoisted(() => ({
  emit: vi.fn(), getDb: vi.fn(), recipients: vi.fn(),
  log: { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock("../realtime/socket.js", () => ({ emitMessageHidden: emit }));
vi.mock("./logger.js", () => ({ logger: log }));
vi.mock("../db/index.js", () => ({ getDb }));
vi.mock("./conversation-access.js", () => ({ conversationRecipientIds: recipients, inLiveConversation: vi.fn() }));

import { announceMessageHidden } from "./chat-messages.js";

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
