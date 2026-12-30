// The env schema parses process.env once at import, so each case stubs the variable and re-imports.
import { describe, it, expect, vi, afterEach } from "vitest";

async function loadEnv(name: string, value: string | undefined) {
  vi.stubEnv(name, value);
  vi.resetModules();
  return (await import("./env.js")).env;
}

describe.each([
  ["SECURITY_EVENT_RETENTION_DAYS", 180],
  ["SECURITY_ACTIVITY_RETENTION_DAYS", 90],
] as const)("%s", (name, fallback) => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults when unset", async () => {
    expect((await loadEnv(name, undefined))[name]).toBe(fallback);
  });

  it("treats an empty string as unset", async () => {
    expect((await loadEnv(name, ""))[name]).toBe(fallback);
  });

  it("honours a valid override", async () => {
    expect((await loadEnv(name, "30"))[name]).toBe(30);
  });

  it.each(["0", "-1", "forever"])("rejects %s", async (value) => {
    await expect(loadEnv(name, value)).rejects.toThrow(name);
  });
});
