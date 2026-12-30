import { describe, expect, it } from "vitest";
import { failedRulesMessage } from "./security-detector.js";

describe("failedRulesMessage", () => {
  it("is null when every rule succeeded", () => {
    expect(failedRulesMessage([])).toBeNull();
  });

  it("names the failed rules and nothing else", () => {
    expect(failedRulesMessage(["signup_flood_ip"])).toBe("1 rule failed: signup_flood_ip");
    expect(failedRulesMessage(["signup_flood_ip", "token_replay"])).toBe("2 rules failed: signup_flood_ip, token_replay");
  });
});
