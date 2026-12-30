// announceMessageHidden when the database can't say who shows the message: the message is hidden already, so
// the open chat is still told, no inbox is, and the request goes on.
import { beforeEach, describe, expect, it, vi } from "vitest";

const emit = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => ({ error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("../realtime/socket.js", () => ({ emitMessageHidden: emit }));
vi.mock("./logger.js", () => ({ logger: log }));
vi.mock("../db/index.js", () => ({ getDb: () => { throw new Error("failed query, params: msg-1"); } }));

import { announceMessageHidden } from "./chat-messages.js";

const msg = { id: "msg-1", projectId: "proj-1", conversationId: "convo-1", parentMessageId: null };
const ids = { messageId: "msg-1", conversationId: "convo-1" };

describe("announceMessageHidden, when the lookup fails", () => {
  beforeEach(() => vi.clearAllMocks());

  it("still tells the conversation's room, and no inbox", async () => {
    const at = new Date();
    await announceMessageHidden(msg, at);
    await announceMessageHidden(msg);
    expect(emit.mock.calls).toEqual([
      ["convo-1", "proj-1", [], "message:deleted", { ...ids, userDeletedAt: at }],
      ["convo-1", "proj-1", [], "message:removed", ids],
    ]);
  });

  it("logs that it failed without an id", async () => {
    await announceMessageHidden(msg);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([log.error.mock.calls, log.debug.mock.calls])).not.toMatch(/msg-1|proj-1|convo-1/);
  });
});
