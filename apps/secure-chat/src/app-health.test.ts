// /health reports the release the process was built from (`build`), whether or not it is ready yet.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createSecureApp } from "./app.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

describe("GET /health", () => {
  it("reports this package's version as `build` (the suspension index is not hydrated in a unit run → 503)", async () => {
    const res = await createSecureApp().request("/health");
    expect([200, 503]).toContain(res.status);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.build).toBe(pkg.version);
    expect(body.build).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.service).toBe("agora-secure-chat");
    if (res.status === 200) expect(body.version).toBe("v7");
  });
});
