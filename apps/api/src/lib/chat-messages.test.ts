import { describe, it, expect } from "vitest";
import { forEveryone, isReactionEmoji, messageCursors } from "./chat-messages.js";

describe("forEveryone", () => {
  const message = () => ({
    id: "m", content: "hi", user: { id: "u", reputation: 3 }, userReactions: ["🔥"],
    quotedMessage: { id: "q", content: "quoted", moderationStatus: null, userReactions: ["👍"] },
    parentMessage: { id: "p", content: "secret", moderationStatus: "removed", userReactions: [] },
  });

  it("carries nobody's userReactions, nested ones included", () => {
    const out = forEveryone(message()) as any;
    expect(out.userReactions).toEqual([]);
    expect(out.quotedMessage).toMatchObject({ content: "quoted", userReactions: [] });
  });
  it("drops a moderator-removed quote or parent", () => {
    expect(forEveryone(message()).parentMessage).toBeNull();
    const removedQuote = { ...message(), quotedMessage: { id: "q", content: "secret", moderationStatus: "removed" } };
    expect(JSON.stringify(forEveryone(removedQuote))).not.toContain("secret");
  });
  it("is a deep copy: neither side sees later changes to the other", () => {
    const original = message();
    const out = forEveryone(original) as any;
    (original.user as any).spaceReputation = 9;
    expect(out.user).not.toHaveProperty("spaceReputation");
    expect(original.userReactions).toEqual(["🔥"]);
    expect(original.quotedMessage.userReactions).toEqual(["👍"]);
  });
  it("leaves a message with no quote or parent alone", () => {
    expect(forEveryone({ id: "m", userReactions: [], quotedMessage: null, parentMessage: null }))
      .toEqual({ id: "m", userReactions: [], quotedMessage: null, parentMessage: null });
  });
});

describe("messageCursors", () => {
  const a = { createdAt: "2026-01-01T00:00:00.000Z" };
  const b = { createdAt: "2026-01-02T00:00:00.000Z" };
  const c = { createdAt: "2026-01-03T00:00:00.000Z" };
  it("finds oldest and newest whichever way the page is sorted", () => {
    const expected = { oldestCreatedAt: a.createdAt, newestCreatedAt: c.createdAt };
    expect(messageCursors([a, b, c])).toEqual(expected);
    expect(messageCursors([c, b, a])).toEqual(expected);
  });
  it("is the same value twice for one message, and null for none", () => {
    expect(messageCursors([b])).toEqual({ oldestCreatedAt: b.createdAt, newestCreatedAt: b.createdAt });
    expect(messageCursors([])).toEqual({ oldestCreatedAt: null, newestCreatedAt: null });
  });
});

describe("isReactionEmoji", () => {
  it.each(["🔥", "❤️", "👨‍👩‍👧", "🏳️‍🌈", "👍🏽", "1️⃣", "🇫🇷", "👩🏽‍❤️‍💋‍👨🏽", "a" + "\u0301".repeat(9), "a", "'", "{", '"', "\\", ","])("accepts %s", (s) => {
    expect(isReactionEmoji(s)).toBe(true);
  });
  it.each(["", " ", "🔥🔥", "ok", "\u0000", "\u200d", "\u0301", "🔥 ", "\ud83d", "a" + "\u0301".repeat(10)])("refuses %j", (s) => {
    expect(isReactionEmoji(s)).toBe(false);
  });
});
