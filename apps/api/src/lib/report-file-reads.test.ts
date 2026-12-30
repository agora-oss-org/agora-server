import { afterEach, describe, expect, it, vi } from "vitest";
import { boundedBody, MAX_READS, MAX_READS_PER_PERSON, takeRead } from "./report-file-reads.js";

const bytes = (n: number) => new Uint8Array([n]) as Uint8Array<ArrayBuffer>;
/** A store's answer that never ends, and whether its connection was given up. */
function endless() {
  const cancel = vi.fn();
  let n = 0;
  return { cancel, stream: new ReadableStream<Uint8Array<ArrayBuffer>>({ pull: (c) => c.enqueue(bytes(n++ % 256)), cancel }) };
}

afterEach(() => vi.useRealTimers());

describe("boundedBody", () => {
  it("passes a whole file on, and ends once", async () => {
    vi.useFakeTimers();
    const onEnd = vi.fn();
    const body = boundedBody(new Response("the file").body as ReadableStream<Uint8Array<ArrayBuffer>>, 1000, onEnd);
    expect(await new Response(body).text()).toBe("the file");
    vi.advanceTimersByTime(5000);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("gives the store's connection up at the deadline when nobody reads", async () => {
    vi.useFakeTimers();
    const [onEnd, { stream, cancel }] = [vi.fn(), endless()];
    const body = boundedBody(stream, 1000, onEnd);
    vi.advanceTimersByTime(999);
    expect(cancel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
    await expect(body.getReader().read()).rejects.toThrow("not read in time");
  });

  it("holds a slow reader to the same deadline: reading a little doesn't extend it", async () => {
    vi.useFakeTimers();
    const [onEnd, { stream, cancel }] = [vi.fn(), endless()];
    const reader = boundedBody(stream, 1000, onEnd).getReader();
    for (let i = 0; i < 9; i += 1) { expect((await reader.read()).done).toBe(false); vi.advanceTimersByTime(100); }
    expect(cancel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(reader.read()).rejects.toThrow("not read in time");
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("ends a read the store has stopped answering", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const pending = boundedBody(new ReadableStream({ cancel }), 1000, () => {}).getReader().read();
    const outcome = expect(pending).rejects.toThrow("not read in time");
    await vi.advanceTimersByTimeAsync(1000);
    await outcome;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("gives the connection up when the reader leaves", async () => {
    const [onEnd, { stream, cancel }] = [vi.fn(), endless()];
    await boundedBody(stream, 1000, onEnd).cancel();
    expect([cancel, onEnd].map((f) => f.mock.calls.length)).toEqual([1, 1]);
  });

  it("gives the connection up when whoever asked has gone, before or after the body is handed on", async () => {
    for (const before of [true, false]) {
      const [onEnd, { stream, cancel }, left] = [vi.fn(), endless(), new AbortController()];
      if (before) left.abort();
      const body = boundedBody(stream, 60_000, onEnd, left.signal);
      if (!before) { expect(cancel).not.toHaveBeenCalled(); left.abort(); }
      expect([cancel, onEnd].map((f) => f.mock.calls.length)).toEqual([1, 1]);
      await expect(body.getReader().read()).rejects.toThrow("has gone");
    }
  });

  it("does not pass on what a storage error says", async () => {
    const onEnd = vi.fn();
    const failing = new ReadableStream<Uint8Array<ArrayBuffer>>({ pull() { throw new Error("denied: https://media.test/withheld/abc"); } });
    await expect(boundedBody(failing, 1000, onEnd).getReader().read()).rejects.toThrow(/^reading the file from storage failed$/);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

describe("takeRead", () => {
  const take = (user: string) => { const r = takeRead(user); if (typeof r === "string") throw new Error(r); return r; };

  it("limits one person, and gives a place back once", () => {
    const mine = Array.from({ length: MAX_READS_PER_PERSON }, () => take("a"));
    expect(takeRead("a")).toBe("person");
    const other = take("b");
    mine[0]!(); mine[0]!();
    mine.push(take("a"));
    expect(takeRead("a")).toBe("person");
    for (const release of [...mine, other]) release();
  });

  it("limits everyone together, below the 50 connections uploads and moves need", () => {
    expect(MAX_READS).toBeLessThan(25);
    const all = Array.from({ length: MAX_READS }, (_, i) => take(`u${i}`));
    expect(takeRead("late")).toBe("process");
    all.pop()!();
    all.push(take("late"));
    for (const release of all) release();
  });
});
