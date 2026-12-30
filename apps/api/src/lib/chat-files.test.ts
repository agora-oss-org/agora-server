import { describe, expect, it } from "vitest";
import { newFileKey, objectKey, originalKey, relocatedImage } from "./chat-files.js";

const P = "11111111-1111-1111-1111-111111111111";
const plain = { publicUrl: (k: string) => `https://media.test/${k}` }; // as lib/storage/s3.ts
const encoding = { publicUrl: (k: string) => encodeURI(`https://x.test/public/agora/${k}`) }; // as supabase-js

describe("newFileKey", () => {
  it("is 256 random bits under a fixed folder, new every time, with nothing else in it", () => {
    const keys = Array.from({ length: 50 }, newFileKey);
    for (const k of keys) expect(k).toMatch(/^withheld\/[0-9a-f]{64}$/);
    expect(new Set(keys).size).toBe(50);
  });
});

describe("originalKey", () => {
  const key = `${P}/files/f.pdf`;
  it("is taken from the full address, whatever its base", () => {
    expect(originalKey({ projectId: P, originalPath: `https://old.test/media/${key}` }, plain)).toBe(key);
    expect(originalKey({ projectId: P, originalPath: encoding.publicUrl(key) }, encoding)).toBe(key);
  });
  it("undoes the store's percent-encoding, and only that", () => {
    const odd = `${P}/files/f.my file é`;
    expect(originalKey({ projectId: P, originalPath: encoding.publicUrl(odd) }, encoding)).toBe(odd);
    expect(originalKey({ projectId: P, originalPath: plain.publicUrl(odd) }, plain)).toBe(odd);
    for (const raw of [`${P}/files/f.a%20b`, `${P}/files/f.100%`]) {
      for (const store of [plain, encoding]) expect(originalKey({ projectId: P, originalPath: store.publicUrl(raw) }, store)).toBe(raw);
    }
  });
  it("is null when the address is not one of the project's", () => {
    expect(originalKey({ projectId: P, originalPath: "https://media.test/elsewhere.pdf" }, plain)).toBeNull();
  });
});

describe("objectKey", () => {
  const id = "3a23cf81-aae8-400d-8526-dc0b425839e6";
  const as = (stored: string | null) => ({ storedKey: () => stored });
  it("is what the store made of the recorded key, or the key itself", () => {
    expect(objectKey({ id }, `${P}/files/${id}.txt?y`, as(`${P}/files/${id}.txt`))).toBe(`${P}/files/${id}.txt`);
    expect(objectKey({ id }, `${P}/files/${id}.txt?y`, {})).toBe(`${P}/files/${id}.txt?y`);
    expect(objectKey({ id }, "any/key", as("any/key"))).toBe("any/key");
  });
  it("is null when it would be another file's object, or can't be told", () => {
    const key = `${P}/images/${id}/../other/original.webp`;
    for (const stored of [`${P}/images/other/original.webp`, "secret", null]) expect(objectKey({ id }, key, as(stored))).toBeNull();
    expect(objectKey({ id }, "no/id?x", as("no/id"))).toBeNull();
  });
});

describe("relocatedImage", () => {
  it("points every moved variant at its new key and address, and keeps the rest", () => {
    const image = { format: "webp", variants: { small: { path: "a", publicPath: "https://media.test/a", width: 1 }, odd: {} } };
    expect(relocatedImage(image, { a: "n" }, plain.publicUrl)).toEqual({
      format: "webp", variants: { small: { path: "n", publicPath: "https://media.test/n", width: 1 }, odd: {} },
    });
    for (const none of [null, { format: "webp" }]) expect(relocatedImage(none, {}, plain.publicUrl)).toEqual(none);
  });
});
