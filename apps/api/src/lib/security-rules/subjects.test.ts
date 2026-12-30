import { describe, it, expect } from "vitest";
import { ipSubject } from "./subjects.js";

describe("ipSubject", () => {
  it("is the address itself", () => {
    expect(ipSubject("203.0.113.9")).toEqual({ subjectType: "ip", subjectValue: "203.0.113.9" });
  });
});
