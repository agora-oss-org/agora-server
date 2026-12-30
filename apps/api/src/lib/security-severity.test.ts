import { describe, expect, it } from "vitest";
import { highestSeverity } from "./security-severity.js";

describe("highestSeverity", () => {
  it("ranks low below medium below high, whatever the order", () => {
    expect(highestSeverity(["low"])).toBe("low");
    expect(highestSeverity(["medium", "low"])).toBe("medium");
    expect(highestSeverity(["low", "high", "medium"])).toBe("high");
  });
});
