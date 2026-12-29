import { describe, it, expect } from "vitest";
import { gifSchema, isGiphyUrl, safeGif } from "./gif.js";
import { createCommentSchema, updateCommentSchema, sendMessageSchema, editMessageSchema } from "./schemas.js";

const GOOD = {
  id: "abc123",
  url: "https://giphy.com/gifs/cat-abc123",
  gifUrl: "https://media2.giphy.com/media/abc123/200w.gif?cid=x&rid=200w.gif",
  gifPreviewUrl: "https://media2.giphy.com/media/abc123/giphy-preview.gif",
  altText: "",
  aspectRatio: "1.5",
};

describe("isGiphyUrl", () => {
  it.each([
    "https://giphy.com/gifs/x",
    "https://media.giphy.com/media/x/giphy.gif",
    "https://media4.giphy.com/media/x/200w.gif?cid=1",
    "https://i.giphy.com/x.gif",
    "https://MEDIA1.GIPHY.COM/media/x/200w.gif",
  ])("accepts %s", (u) => expect(isGiphyUrl(u)).toBe(true));

  it.each([
    ["plain http", "http://media.giphy.com/media/x/giphy.gif"],
    ["another host", "https://evil.example/x.gif"],
    ["giphy as a subdomain label of another host", "https://giphy.com.evil.example/x.gif"],
    ["suffix lookalike", "https://notgiphy.com/x.gif"],
    ["hyphen lookalike", "https://media-giphy.com/x.gif"],
    ["userinfo trick", "https://giphy.com@evil.example/x.gif"],
    ["credentials on a giphy host", "https://user:pw@media.giphy.com/x.gif"],
    ["explicit port", "https://media.giphy.com:8443/x.gif"],
    ["trailing-dot host", "https://giphy.com./x.gif"],
    ["javascript scheme", "javascript:alert(1)//giphy.com"],
    ["data scheme", "data:image/gif;base64,AAAA"],
    ["protocol-relative", "//media.giphy.com/x.gif"],
    ["not a url", "giphy.com/x.gif"],
    ["empty", ""],
    ["over-long", "https://media.giphy.com/" + "a".repeat(2100)],
  ])("rejects %s", (_n, u) => expect(isGiphyUrl(u)).toBe(false));

  it("rejects non-strings", () => {
    expect(isGiphyUrl(undefined)).toBe(false);
    expect(isGiphyUrl({ href: "https://giphy.com" })).toBe(false);
  });
});

describe("gifSchema", () => {
  it("accepts what the SDK's GIPHY picker sends", () => {
    expect(gifSchema.parse(GOOD)).toEqual(GOOD);
  });

  it("rejects a non-GIPHY address in ANY of the three address fields", () => {
    for (const k of ["url", "gifUrl", "gifPreviewUrl"] as const) {
      const r = gifSchema.safeParse({ ...GOOD, [k]: "https://evil.example/track.gif" });
      expect(r.success, k).toBe(false);
    }
  });

  it("requires every address field", () => {
    for (const k of ["url", "gifUrl", "gifPreviewUrl"] as const) {
      const { [k]: _drop, ...rest } = GOOD;
      expect(gifSchema.safeParse(rest).success, k).toBe(false);
    }
  });

  it("drops unknown keys, so no extra address can ride along", () => {
    const out = gifSchema.parse({ ...GOOD, mp4Url: "https://evil.example/x.mp4", images: { a: "https://evil.example" } });
    expect(out).toEqual(GOOD);
  });

  it("stores the normalised address, so every client parses the same host", () => {
    const out = gifSchema.parse({ ...GOOD, gifUrl: "https://giphy.com\\@evil.example/x.gif" });
    expect(out.gifUrl).toBe("https://giphy.com/@evil.example/x.gif");
    expect(out.gifUrl).not.toContain("\\");
  });

  it("defaults altText and rejects a non-numeric aspectRatio", () => {
    const { altText: _a, ...noAlt } = GOOD;
    expect(gifSchema.parse(noAlt).altText).toBe("");
    expect(gifSchema.safeParse({ ...GOOD, aspectRatio: "1.5;evil" }).success).toBe(false);
    expect(gifSchema.safeParse({ ...GOOD, aspectRatio: "Infinity" }).success).toBe(false);
  });

  it("rejects non-objects", () => {
    for (const v of ["https://giphy.com/x", 1, [], true]) expect(gifSchema.safeParse(v).success).toBe(false);
  });
});

describe("safeGif (read side — rows stored before the check existed)", () => {
  it("passes a valid gif through and blanks anything else", () => {
    expect(safeGif(GOOD)).toEqual(GOOD);
    expect(safeGif({ ...GOOD, gifUrl: "https://evil.example/x.gif" })).toBeNull();
    expect(safeGif({ url: "g" })).toBeNull();
    expect(safeGif(null)).toBeNull();
    expect(safeGif(undefined)).toBeNull();
  });
});

describe("every write schema that carries a gif enforces it", () => {
  const bad = { ...GOOD, gifUrl: "https://evil.example/x.gif" };
  const entityId = "11111111-1111-4111-8111-111111111111";

  it("createComment", () => {
    expect(createCommentSchema.safeParse({ entityId, gif: GOOD }).success).toBe(true);
    expect(createCommentSchema.safeParse({ entityId, gif: bad }).success).toBe(false);
    expect(createCommentSchema.safeParse({ entityId, content: "hi", gif: null }).success).toBe(true);
  });
  it("updateComment", () => {
    expect(updateCommentSchema.safeParse({ gif: GOOD }).success).toBe(true);
    expect(updateCommentSchema.safeParse({ gif: bad }).success).toBe(false);
    expect(updateCommentSchema.safeParse({ gif: null }).success).toBe(true); // clearing stays allowed
  });
  it("sendMessage", () => {
    expect(sendMessageSchema.safeParse({ gif: GOOD }).success).toBe(true);
    expect(sendMessageSchema.safeParse({ gif: bad }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ gif: "https://evil.example/x.gif" }).success).toBe(false);
  });
  it("editMessage", () => {
    expect(editMessageSchema.safeParse({ gif: GOOD }).success).toBe(true);
    expect(editMessageSchema.safeParse({ gif: bad }).success).toBe(false);
    expect(editMessageSchema.safeParse({ gif: null }).success).toBe(true);
  });
});
