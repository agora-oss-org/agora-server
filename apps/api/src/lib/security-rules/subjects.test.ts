import { describe, it, expect } from "vitest";
import { ipSubject, normalizeIpSubject } from "./subjects.js";

const ip = (subjectValue: string) => ({ subjectType: "ip", subjectValue });
const range = (subjectValue: string) => ({ subjectType: "ip_range", subjectValue });

describe("normalizeIpSubject", () => {
  it("passes a public IPv4 address through", () => {
    expect(normalizeIpSubject("203.0.113.9")).toEqual(ip("203.0.113.9"));
  });

  it("gives every address in one IPv6 /64 the same subject, and the next /64 another", () => {
    for (const address of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2::"]) {
      expect(normalizeIpSubject(address)).toEqual(range("2001:db8:1:2::/64"));
    }
    expect(normalizeIpSubject("2001:db8:1:3::1")).toEqual(range("2001:db8:1:3::/64"));
  });

  it.each([
    ["2001:db8::1", "2001:db8::/64"],
    ["2001:db8:0:1::1", "2001:db8:0:1::/64"],
    ["2001:0:0:1::1", "2001:0:0:1::/64"],
    ["0:0:0:1::1", "0:0:0:1::/64"],
  ])("writes the network of %s canonically", (address, network) => {
    expect(normalizeIpSubject(address)).toEqual(range(network));
  });

  it("treats an IPv4-mapped IPv6 address as the IPv4 address", () => {
    expect(normalizeIpSubject("::ffff:203.0.113.9")).toEqual(ip("203.0.113.9"));
    expect(normalizeIpSubject("::FFFF:cb00:7109")).toEqual(ip("203.0.113.9"));
    expect(normalizeIpSubject("::ffff:10.0.0.222")).toBeNull();
  });

  it.each([
    "10.0.0.222", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "169.254.1.1", "100.64.0.1",
    "100.127.255.255", "0.0.0.0", "0.1.2.3", "::1", "::", "fe80::1", "febf::1", "fc00::1", "fdff:1::1",
  ])("never makes %s a subject", (address) => {
    expect(normalizeIpSubject(address)).toBeNull();
  });

  it.each(["9.255.255.255", "11.0.0.0", "172.15.0.1", "172.32.0.1", "192.167.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1", "1.0.0.0"])(
    "keeps %s, just outside a skipped range", (address) => {
      expect(normalizeIpSubject(address)).toEqual(ip(address));
    });

  it.each(["", "unknown", "1.2.3", "fe80::1%eth0", "2001:db8::1%eth0", "2001:db8::/64"])("is null for %j, not an address", (value) => {
    expect(normalizeIpSubject(value)).toBeNull();
  });
});

describe("ipSubject", () => {
  it("names a network as a range and an address as itself", () => {
    expect(ipSubject("203.0.113.9")).toEqual(ip("203.0.113.9"));
    expect(ipSubject("2001:db8:1:2::/64")).toEqual(range("2001:db8:1:2::/64"));
  });
});
