import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { burstLog } from "./burst-log.js";
import { logger } from "./logger.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("logs the first at once, counts the rest of the interval in one line, then starts over", () => {
  const error = vi.spyOn(logger, "error").mockImplementation(() => {});
  const lines = () => error.mock.calls.map((args) => args[0]);
  const failed = burstLog("it failed", 30_000);
  for (let i = 0; i < 1000; i++) failed();
  expect(lines()).toEqual(["it failed"]);
  vi.advanceTimersByTime(30_000);
  expect(lines()).toEqual(["it failed", "it failed (999 more in the last 30 s)"]);
  failed();
  vi.advanceTimersByTime(60_000);
  expect(lines().slice(2)).toEqual(["it failed"]); // alone in its interval: no count
});
