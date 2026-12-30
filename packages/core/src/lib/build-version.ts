// The release a service was built from, for /health. Read once at boot from the service's own
// package.json — the file one level above the calling module (src/app.ts in dev, dist/app.js in the
// image, where `pnpm deploy` puts package.json beside dist/).
import { readFileSync } from "node:fs";

/**
 * The `version` of the package.json one directory above `moduleUrl` (pass `import.meta.url`).
 * Never throws: an unreadable or malformed file yields "unknown", so a packaging quirk can't stop
 * a service booting or fail its health check.
 */
export function readBuildVersion(moduleUrl: string): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", moduleUrl), "utf8"));
    const version = (pkg as { version?: unknown } | null)?.version;
    return typeof version === "string" && version.length > 0 ? version : "unknown";
  } catch {
    return "unknown";
  }
}
