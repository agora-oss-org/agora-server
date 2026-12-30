import { AsyncLocalStorage } from "node:async_hooks";
import { context, createContextKey, ROOT_CONTEXT, type Context } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isPrivateIp, tryParseLegacyIpv4, assertPublicUrl, safeFetchText, safePost, type LookupFn } from "./ssrf.js";

// SSRF guard (lib/ssrf.ts) for the link-preview fetcher. These pin the host/IP classification and the
// manual-redirect loop without touching the network (fetch + DNS are injected). The actual endpoint is
// also covered by test/integration/misc.test.ts.

describe("isPrivateIp", () => {
  it("flags private / loopback / link-local / CGNAT / reserved IPv4", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.169.254", "172.16.0.1", "100.64.0.1", "0.0.0.0", "255.255.255.255"]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });
  it("flags loopback / unspecified / ULA / link-local / mapped IPv6", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });
  it("passes genuine public addresses", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });
  it("returns false for non-IP strings", () => {
    expect(isPrivateIp("example.com")).toBe(false);
  });
});

describe("isPrivateIp on IPv6 that embeds IPv4", () => {
  it.each([
    ["NAT64", "64:ff9b::7f00:1"], ["NAT64, dotted", "64:ff9b::10.0.0.5"],
    ["6to4", "2002:7f00:1::"], ["6to4, with a host part", "2002:a9fe:a9fe::1234"],
    ["IPv4-compatible", "::7f00:1"], ["IPv4-compatible, dotted", "::192.168.0.1"],
  ])("%s: %s is private", (_form, ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each([
    ["NAT64", "64:ff9b::5db8:d822"], ["6to4", "2002:5db8:d822::1"], ["IPv4-compatible", "::5db8:d822"],
    ["beside the NAT64 prefix", "64:ff9c::7f00:1"], ["beside the 6to4 prefix", "2003:7f00:1::"],
  ])("%s: %s is not", (_form, ip) => expect(isPrivateIp(ip)).toBe(false));
});

describe("tryParseLegacyIpv4", () => {
  it("normalizes decimal / octal / hex / short forms to dotted-quad", () => {
    expect(tryParseLegacyIpv4("2130706433")).toBe("127.0.0.1"); // decimal
    expect(tryParseLegacyIpv4("0x7f.0.0.1")).toBe("127.0.0.1"); // hex first octet
    expect(tryParseLegacyIpv4("0177.0.0.1")).toBe("127.0.0.1"); // octal first octet
    expect(tryParseLegacyIpv4("127.1")).toBe("127.0.0.1");      // 2-part form
  });
  it("returns null for hostnames and normal literal IPs", () => {
    expect(tryParseLegacyIpv4("example.com")).toBeNull();
    expect(tryParseLegacyIpv4("127.0.0.1")).toBeNull(); // already a literal IP (handled elsewhere)
  });
});

describe("assertPublicUrl", () => {
  it("rejects internal hosts, encoded IPs, and non-http schemes with blocked-url", () => {
    for (const url of ["http://localhost/x", "http://127.0.0.1/x", "http://[::1]/x", "http://2130706433/", "http://0x7f.0.0.1/", "https://foo.local/", "ftp://example.com/", "file:///etc/passwd"]) {
      expect(() => assertPublicUrl(url), url).toThrowError(expect.objectContaining({ code: "utils/blocked-url" }));
    }
  });
  it("rejects a malformed URL with bad-url", () => {
    expect(() => assertPublicUrl("not a url")).toThrowError(expect.objectContaining({ code: "utils/bad-url" }));
  });
  it("accepts a public https URL", () => {
    expect(assertPublicUrl("https://example.com/path").hostname).toBe("example.com");
  });
});

// A fetch double: returns a canned Response-like object so the redirect loop is exercised offline.
const fakeRes = (init: { status: number; location?: string; body?: string }) =>
  ({
    status: init.status,
    headers: { get: (k: string) => (k.toLowerCase() === "location" ? init.location ?? null : null) },
    text: async () => init.body ?? "",
  }) as unknown as Response;

const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

describe("safeFetchText", () => {
  it("blocks a redirect to an internal host", async () => {
    const fetchImpl = (async () => fakeRes({ status: 302, location: "http://127.0.0.1/admin" })) as unknown as typeof fetch;
    await expect(safeFetchText("https://example.com", {}, { fetchImpl, lookupImpl: publicLookup }))
      .rejects.toMatchObject({ code: "utils/blocked-url" });
  });

  it("blocks a redirect whose host resolves to a private IP", async () => {
    const fetchImpl = (async () => fakeRes({ status: 200, body: "x" })) as unknown as typeof fetch;
    const privLookup: LookupFn = async () => [{ address: "10.0.0.5", family: 4 }];
    await expect(safeFetchText("https://sneaky.example", {}, { fetchImpl, lookupImpl: privLookup }))
      .rejects.toMatchObject({ code: "utils/blocked-url" });
  });

  it("gives up after maxRedirects", async () => {
    const fetchImpl = (async () => fakeRes({ status: 302, location: "https://example.com/next" })) as unknown as typeof fetch;
    await expect(safeFetchText("https://example.com", { maxRedirects: 2 }, { fetchImpl, lookupImpl: publicLookup }))
      .rejects.toMatchObject({ code: "utils/fetch-failed" });
  });

  it("follows a redirect to another public host and returns capped html", async () => {
    let hop = 0;
    const fetchImpl = (async () => (hop++ === 0
      ? fakeRes({ status: 301, location: "https://example.org/final" })
      : fakeRes({ status: 200, body: "<title>Hello</title>__padding__" }))) as unknown as typeof fetch;
    const res = await safeFetchText("https://example.com", { maxBytes: 7 }, { fetchImpl, lookupImpl: publicLookup });
    expect(res.url).toContain("example.org");
    expect(res.html).toBe("<title>"); // sliced to maxBytes
  });
});

describe("safePost", () => {
  const init = { headers: { "content-type": "text/plain" }, body: "hello" };
  const respond = (status: number, location?: string) =>
    vi.fn(async (_url: unknown, _init?: RequestInit) => fakeRes({ status, location }));
  const run = (url: string, fetchImpl: unknown, opts = {}, lookupImpl: LookupFn = publicLookup) =>
    safePost(url, init, { allowPrivate: false, ...opts }, { fetchImpl: fetchImpl as typeof fetch, lookupImpl });

  it("posts once, without following redirects, and returns only the status", async () => {
    const fetchImpl = respond(204);
    expect(await run("https://example.com/hook", fetchImpl)).toEqual({ status: 204 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ method: "POST", redirect: "manual", ...init });
  });

  it("returns a 3xx as it is", async () => {
    const fetchImpl = respond(302, "http://127.0.0.1/admin");
    expect(await run("https://example.com/hook", fetchImpl)).toEqual({ status: 302 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("cancels the response body instead of reading it", async () => {
    const cancel = vi.fn();
    await run("https://example.com/hook", async () => new Response(new ReadableStream({ cancel }), { status: 200 }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["http://127.0.0.1/x", "http://[::1]/x", "http://localhost/x", "http://2130706433/x", "http://169.254.169.254/x"])(
    "refuses the private address %s unless allowed", async (url) => {
      const fetchImpl = respond(200);
      await expect(run(url, fetchImpl)).rejects.toMatchObject({ kind: "refused" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await run(url, fetchImpl, { allowPrivate: true })).toEqual({ status: 200 });
    });

  it("refuses a name that resolves to a private address", async () => {
    const fetchImpl = respond(200);
    await expect(run("https://sneaky.example", fetchImpl, {}, async () => [{ address: "10.0.0.5", family: 4 }]))
      .rejects.toMatchObject({ kind: "refused" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["ftp://example.com/x", "file:///etc/passwd", "not a url"])("refuses %s even with private targets allowed", async (url) => {
    const fetchImpl = respond(200);
    await expect(run(url, fetchImpl, { allowPrivate: true })).rejects.toMatchObject({ kind: "refused" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("times out a request, or a lookup, that never answers", async () => {
    const hangingFetch = (_url: unknown, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    await expect(run("https://example.com", hangingFetch, { timeoutMs: 20 })).rejects.toMatchObject({ kind: "timeout" });
    await expect(run("https://example.com", respond(200), { timeoutMs: 20 }, () => new Promise(() => {})))
      .rejects.toMatchObject({ kind: "timeout" });
  });

  it("carries no network text in its error", async () => {
    const boom = async () => { throw new Error("connect ECONNREFUSED 203.0.113.10:8443"); };
    for (const attempt of [() => run("https://example.com", boom), () => run("https://example.com", respond(200), {}, boom)]) {
      const err = await attempt().catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: "network" });
      expect(err).not.toHaveProperty("cause");
      expect(String((err as Error).stack)).not.toContain("203.0.113.10");
    }
  });

  describe("tracing", () => {
    afterEach(() => context.disable());

    it("is suppressed for the request: a span would carry the whole URL", async () => {
      const store = new AsyncLocalStorage<Context>();
      context.setGlobalContextManager({
        active: () => store.getStore() ?? ROOT_CONTEXT,
        with: (ctx, fn, thisArg, ...args) => store.run(ctx, () => fn.apply(thisArg, args)),
        bind: (_ctx, target) => target,
        enable() { return this; },
        disable() { return this; },
      });
      const suppressed = () => context.active().getValue(createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING"));
      let during: unknown;
      await run("https://example.com/hook", async () => { during = suppressed(); return fakeRes({ status: 200 }); });
      expect(during).toBe(true);
      expect(suppressed()).toBeUndefined();
    });
  });
});
