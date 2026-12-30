import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { readBuildVersion } from "./build-version.js";

// Lay out <tmp>/package.json + <tmp>/dist/app.js the way a built service sits on disk.
function fixture(pkg: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "agora-build-version-"));
  mkdirSync(join(root, "dist"));
  if (pkg !== null) writeFileSync(join(root, "package.json"), pkg);
  return pathToFileURL(join(root, "dist", "app.js")).href;
}

describe("readBuildVersion", () => {
  it("returns the version of the package.json one level above the module", () => {
    expect(readBuildVersion(fixture(JSON.stringify({ name: "x", version: "1.2.3" })))).toBe("1.2.3");
  });

  it("returns 'unknown' instead of throwing when the file is missing", () => {
    expect(readBuildVersion(fixture(null))).toBe("unknown");
  });

  it("returns 'unknown' for unparseable JSON", () => {
    expect(readBuildVersion(fixture("{not json"))).toBe("unknown");
  });

  it.each([{}, { version: "" }, { version: 7 }, { version: null }])(
    "returns 'unknown' when version is absent or not a non-empty string (%j)",
    (pkg) => {
      expect(readBuildVersion(fixture(JSON.stringify(pkg)))).toBe("unknown");
    },
  );

  it("returns 'unknown' for a module URL it cannot resolve", () => {
    expect(readBuildVersion("not a url")).toBe("unknown");
  });
});
