import { describe, expect, it } from "vitest";
import { safeContentType } from "./reports.js";

describe("safeContentType", () => {
  it("keeps the type of an ordinary file", () => {
    expect(["image/webp", "video/mp4", "application/pdf", "text/plain; charset=utf-8", "Application/ZIP", "application/vnd.ms-excel"].map(safeContentType))
      .toEqual(["image/webp", "video/mp4", "application/pdf", "text/plain", "application/zip", "application/vnd.ms-excel"]);
  });
  it("gives plain bytes for what a browser could run, and for what is no type", () => {
    for (const t of [null, "", "text/html", "TEXT/HTML;x", "application/xhtml+xml", "image/svg+xml", "text/xml", "text/xsl", "application/xslt+xml", "text/javascript", "application/ecmascript",
      "multipart/x-mixed-replace", "message/rfc822", "image", "image/", "image/a b", "image/png\r\nX-A: b", "x/y"]) {
      expect(safeContentType(t)).toBe("application/octet-stream");
    }
  });
});
