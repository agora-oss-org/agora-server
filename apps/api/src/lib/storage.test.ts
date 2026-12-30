import { afterEach, describe, expect, it, vi } from "vitest";
import { inferFileType, assertUploadSize, storedExtension, uploadBytes } from "./storage.js";
import { setStorageForTest } from "./storage/index.js";

describe("inferFileType", () => {
  it("returns 'other' for a missing mime type", () => {
    expect(inferFileType(undefined)).toBe("other");
    expect(inferFileType("")).toBe("other");
  });

  it("classifies any image/* mime as 'image'", () => {
    expect(inferFileType("image/png")).toBe("image");
    expect(inferFileType("image/jpeg")).toBe("image");
    expect(inferFileType("image/webp")).toBe("image");
    expect(inferFileType("image/svg+xml")).toBe("image");
  });

  it("classifies any video/* mime as 'video'", () => {
    expect(inferFileType("video/mp4")).toBe("video");
    expect(inferFileType("video/quicktime")).toBe("video");
  });

  it("classifies pdf, text/*, and document-ish mimes as 'document'", () => {
    expect(inferFileType("application/pdf")).toBe("document");
    expect(inferFileType("text/plain")).toBe("document");
    expect(inferFileType("text/csv")).toBe("document");
    expect(inferFileType("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(
      "document",
    );
    expect(inferFileType("application/msword-document")).toBe("document");
  });

  it("falls back to 'other' for unrecognized mimes", () => {
    expect(inferFileType("application/zip")).toBe("other");
    expect(inferFileType("application/octet-stream")).toBe("other");
    expect(inferFileType("audio/mpeg")).toBe("other");
  });

  it("is case-sensitive on the mime prefix (matches the implementation's literal checks)", () => {
    // The shaper compares lowercase prefixes; uppercase input is treated as unknown.
    expect(inferFileType("IMAGE/PNG")).toBe("other");
  });
});

describe("assertUploadSize", () => {
  // Default cap is 25 MiB (MAX_UPLOAD_BYTES) when unset.
  it("allows files at or under the cap", () => {
    expect(() => assertUploadSize({ size: 1024 })).not.toThrow();
    expect(() => assertUploadSize({ size: 26_214_400 })).not.toThrow(); // exactly 25 MiB
  });
  it("rejects oversized files with 413 storage/file-too-large", () => {
    expect(() => assertUploadSize({ size: 26_214_401 })).toThrowError(
      expect.objectContaining({ status: 413, code: "storage/file-too-large" }),
    );
  });
});

describe("storedExtension", () => {
  it("keeps a known extension, in lower case", () => {
    expect(["a.pdf", "Holiday.v2.JPG", ".txt"].map(storedExtension)).toEqual([".pdf", ".jpg", ".txt"]);
  });
  it("gives none for anything else", () => {
    for (const name of ["", "txt", "a.", "notes v1.2 #3", "x.txt?y", "x.txt#", "x.t%20xt", "x./../../y", "x.exe", "x.txt/", "x.constructor", "x.é"]) {
      expect(storedExtension(name)).toBe("");
    }
  });
});

describe("uploadBytes", () => {
  afterEach(() => setStorageForTest(null));
  it("stores under a key every store reads as it is, and refuses any other", async () => {
    const put = vi.fn(async (key: string) => key);
    setStorageForTest({ put, publicUrl: (k) => k, move: async () => true, get: async () => null, remove: async () => {} });
    for (const key of ["p/files/3a-1", "p/files/3a-1.txt", "p/a/b_c/3a/v1.webp"]) expect(await uploadBytes(key, new Uint8Array(), "text/plain")).toBe(key);
    for (const key of ["", "f", "/p/f", "p/f.txt?y", "p/f #3", "p/../f", "p/./f", "p//f", "p/f.a.b", "p/f%20", "p/é", "p/f.txt\n"]) {
      await expect(uploadBytes(key, new Uint8Array(), "text/plain")).rejects.toThrow(/^refusing an unsafe storage key$/);
    }
    expect(put).toHaveBeenCalledTimes(3);
  });
});
