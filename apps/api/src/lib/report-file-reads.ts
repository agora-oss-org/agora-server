// Limits on reading a reported message's file from storage (openReportedFile in lib/reports.ts).
//
// The bytes go straight through to whoever asked, at their pace, and an object being read keeps its connection to the
// store. The S3 client has 50 for the whole process, uploads and moves included, so without a limit a few people who
// open files and don't read them would stop those too.

/** Reads open at once, in this process. Far below the S3 client's 50 connections. */
export const MAX_READS = 12;
export const MAX_READS_PER_PERSON = 3;
/** How long one whole file may take. 25 MB needs about 0.7 Mbit/s. */
export const READ_MS = 5 * 60_000;

const open = new Map<string, number>(); // by user id

/** Take a place for one read, and get the function that gives it back (safe to call twice). Otherwise whose limit it
 *  was. The person's own comes first, so that they are not told the server is busy. */
export function takeRead(userId: string): (() => void) | "person" | "process" {
  const mine = open.get(userId) ?? 0;
  if (mine >= MAX_READS_PER_PERSON) return "person";
  if ([...open.values()].reduce((a, b) => a + b, 0) >= MAX_READS) return "process";
  open.set(userId, mine + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = open.get(userId)! - 1;
    if (left > 0) open.set(userId, left); else open.delete(userId);
  };
}

/**
 * `source`, given up when it has not been read to its end within `ms`: the store's connection is closed even if nobody
 * is reading, or as soon as `signal` says that whoever asked has gone. `onEnd` runs once, however it ends. An error of the store is replaced, because the web server prints
 * what a body fails with, and a storage error can name the address.
 */
export function boundedBody(source: ReadableStream<Uint8Array<ArrayBuffer>>, ms: number, onEnd: () => void, signal?: AbortSignal): ReadableStream<Uint8Array<ArrayBuffer>> {
  const reader = source.getReader();
  let ended = false;
  const end = (): boolean => {
    if (ended) return false;
    ended = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", gone);
    onEnd();
    return true;
  };
  let out!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  const giveUp = (why: string) => {
    if (!end()) return;
    out.error(new Error(why));
    reader.cancel().catch(() => {});
  };
  const gone = () => giveUp("whoever asked for the file has gone");
  const timer = setTimeout(() => giveUp("the file was not read in time"), ms);
  timer.unref();
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) { out = controller; },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (!done) { controller.enqueue(value); return; }
        end();
        controller.close();
      } catch {
        if (end()) controller.error(new Error("reading the file from storage failed"));
      }
    },
    async cancel() { if (end()) await reader.cancel().catch(() => {}); },
  }, { highWaterMark: 0 });
  if (signal?.aborted) gone(); else signal?.addEventListener("abort", gone);
  return body;
}
