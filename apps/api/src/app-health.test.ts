// /health reports the release the process was built from (`build`) beside the fixed contract version.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

describe("GET /health", () => {
  it("reports this package's version as `build` and keeps `version` as the contract version", async () => {
    const res = await createApp().request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.build).toBe(pkg.version);
    expect(body.build).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.version).toBe("v7");
    expect(body.service).toBe("agora");
  });
});
