import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import * as awsS3 from "@aws-sdk/client-s3";
import { env } from "../env.js";
import { getStorage, resetStorageForTest } from "./index.js";
import { SupabaseStorageProvider } from "./supabase.js";
import { S3StorageProvider } from "./s3.js";

const supabaseMove = vi.hoisted(() => vi.fn());
const supabaseExists = vi.hoisted(() => vi.fn());
vi.mock("../supabase.js", () => ({ getSupabase: () => ({ storage: { from: (bucket: string) => ({ move: (...a: string[]) => supabaseMove(bucket, ...a), exists: (...a: string[]) => supabaseExists(bucket, ...a) }) } }) }));

// Mock the AWS SDK so the S3 path needs no network. Records sent commands; `__onSend` lets a test
// override send behavior (e.g. to simulate a bucket-already-exists race).
vi.mock("@aws-sdk/client-s3", () => {
  const __calls: { __type: string; input: unknown }[] = [];
  const __onSend = { fn: async (_cmd: unknown) => ({}) };
  class S3Client {
    constructor(public cfg: unknown) {}
    async send(cmd: { __type: string; input: unknown }, options?: unknown) {
      __calls.push(Object.assign(cmd, { options }));
      return __onSend.fn(cmd);
    }
  }
  class PutObjectCommand {
    __type = "PutObject";
    constructor(public input: unknown) {}
  }
  class CreateBucketCommand {
    __type = "CreateBucket";
    constructor(public input: unknown) {}
  }
  class PutBucketPolicyCommand {
    __type = "PutBucketPolicy";
    constructor(public input: unknown) {}
  }
  class CopyObjectCommand {
    __type = "CopyObject";
    constructor(public input: unknown) {}
  }
  class DeleteObjectCommand {
    __type = "DeleteObject";
    constructor(public input: unknown) {}
  }
  class DeleteObjectsCommand {
    __type = "DeleteObjects";
    constructor(public input: unknown) {}
  }
  class GetObjectCommand {
    __type = "GetObject";
    constructor(public input: unknown) {}
  }
  class HeadObjectCommand {
    __type = "HeadObject";
    constructor(public input: unknown) {}
  }
  return { S3Client, PutObjectCommand, CreateBucketCommand, PutBucketPolicyCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, __calls, __onSend };
});

const mock = awsS3 as unknown as {
  __calls: { __type: string; input: Record<string, unknown>; options?: { abortSignal?: AbortSignal } }[];
  __onSend: { fn: (cmd: { __type: string; input: unknown }) => Promise<unknown> };
};

// Snapshot the env keys these tests mutate so each case starts from the real (default) values.
const ENV_KEYS = [
  "STORAGE_PROVIDER",
  "S3_ENDPOINT",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_PUBLIC_URL",
  "S3_BUCKET",
] as const;
type EnvShape = Record<(typeof ENV_KEYS)[number], unknown>;
const snapshot: Partial<EnvShape> = {};

function setS3Env() {
  (env as unknown as EnvShape).STORAGE_PROVIDER = "s3";
  (env as unknown as EnvShape).S3_ENDPOINT = "http://minio:9000";
  (env as unknown as EnvShape).S3_ACCESS_KEY_ID = "key";
  (env as unknown as EnvShape).S3_SECRET_ACCESS_KEY = "secret";
  (env as unknown as EnvShape).S3_PUBLIC_URL = "https://media.example.com";
  (env as unknown as EnvShape).S3_BUCKET = "agora";
}

beforeEach(() => {
  for (const k of ENV_KEYS) snapshot[k] = (env as unknown as EnvShape)[k];
  mock.__calls.length = 0;
  mock.__onSend.fn = async () => ({});
  resetStorageForTest();
});

afterEach(() => {
  for (const k of ENV_KEYS) (env as unknown as EnvShape)[k] = snapshot[k];
  resetStorageForTest();
});

describe("getStorage provider selection", () => {
  it("defaults to the Supabase backend when STORAGE_PROVIDER is unset/supabase", () => {
    expect(getStorage()).toBeInstanceOf(SupabaseStorageProvider);
  });

  it("returns the S3 backend when STORAGE_PROVIDER=s3 and creds are present", () => {
    setS3Env();
    expect(getStorage()).toBeInstanceOf(S3StorageProvider);
  });

  it("memoizes the provider across calls", () => {
    expect(getStorage()).toBe(getStorage());
  });

  it("throws a clear error when s3 is selected but S3_* creds are missing", () => {
    (env as unknown as EnvShape).STORAGE_PROVIDER = "s3";
    (env as unknown as EnvShape).S3_ENDPOINT = undefined;
    (env as unknown as EnvShape).S3_ACCESS_KEY_ID = undefined;
    (env as unknown as EnvShape).S3_SECRET_ACCESS_KEY = undefined;
    (env as unknown as EnvShape).S3_PUBLIC_URL = undefined;
    expect(() => getStorage()).toThrowError(/STORAGE_PROVIDER=s3 requires/);
  });
});

describe("S3StorageProvider", () => {
  beforeEach(setS3Env);

  it("builds the public URL from S3_PUBLIC_URL + key (no internal endpoint leak)", () => {
    const p = new S3StorageProvider();
    expect(p.publicUrl("proj/files/abc.webp")).toBe("https://media.example.com/proj/files/abc.webp");
  });

  it("trims a trailing slash on S3_PUBLIC_URL", () => {
    (env as unknown as EnvShape).S3_PUBLIC_URL = "https://media.example.com/";
    const p = new S3StorageProvider();
    expect(p.publicUrl("k")).toBe("https://media.example.com/k");
  });

  it("put() sends a PutObjectCommand with the bucket/key/body/content-type and returns the public URL", async () => {
    const p = new S3StorageProvider();
    const bytes = new Uint8Array([1, 2, 3]);
    const url = await p.put("proj/files/x.webp", bytes, "image/webp");
    expect(url).toBe("https://media.example.com/proj/files/x.webp");
    const put = mock.__calls.find((c) => c.__type === "PutObject");
    expect(put?.input).toMatchObject({ Bucket: "agora", Key: "proj/files/x.webp", Body: bytes, ContentType: "image/webp" });
  });

  it("init() creates the bucket then applies a public-read policy", async () => {
    const p = new S3StorageProvider();
    await p.init();
    const types = mock.__calls.map((c) => c.__type);
    expect(types).toEqual(["CreateBucket", "PutBucketPolicy"]);
    const policy = mock.__calls.find((c) => c.__type === "PutBucketPolicy");
    expect(JSON.stringify(policy?.input)).toContain("s3:GetObject");
  });

  it("init() tolerates an already-owned bucket (idempotent) and still applies the policy", async () => {
    mock.__onSend.fn = async (cmd) => {
      if (cmd.__type === "CreateBucket") {
        const e = new Error("exists") as Error & { name: string };
        e.name = "BucketAlreadyOwnedByYou";
        throw e;
      }
      return {};
    };
    const p = new S3StorageProvider();
    await expect(p.init()).resolves.toBeUndefined();
    expect(mock.__calls.some((c) => c.__type === "PutBucketPolicy")).toBe(true);
  });

  it("init() is a no-op after the first successful run", async () => {
    const p = new S3StorageProvider();
    await p.init();
    mock.__calls.length = 0;
    await p.init();
    expect(mock.__calls).toHaveLength(0);
  });

  it("remove() sends one DeleteObjectsCommand with all keys (Quiet)", async () => {
    const p = new S3StorageProvider();
    await p.remove(["proj/images/a/original.png", "proj/images/a/small.png"]);
    const dels = mock.__calls.filter((c) => c.__type === "DeleteObjects");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.input).toMatchObject({
      Bucket: "agora",
      Delete: {
        Objects: [{ Key: "proj/images/a/original.png" }, { Key: "proj/images/a/small.png" }],
        Quiet: true,
      },
    });
  });

  it("remove() is a no-op for an empty key list", async () => {
    const p = new S3StorageProvider();
    await p.remove([]);
    expect(mock.__calls).toHaveLength(0);
  });

  it("remove() chunks batches at the S3 1000-key limit", async () => {
    const p = new S3StorageProvider();
    await p.remove(Array.from({ length: 1001 }, (_, i) => `k/${i}`));
    const dels = mock.__calls.filter((c) => c.__type === "DeleteObjects");
    expect(dels).toHaveLength(2);
    const sizes = dels.map((d) => (d.input as { Delete: { Objects: unknown[] } }).Delete.Objects.length);
    expect(sizes).toEqual([1000, 1]);
  });
});

describe("S3StorageProvider.move", () => {
  beforeEach(setS3Env);
  const failOn = (...failures: [type: string, name: string][]) => {
    const names = new Map(failures);
    mock.__onSend.fn = async (cmd) => { const name = names.get(cmd.__type); if (name) throw Object.assign(new Error("x"), { name }); return {}; };
  };

  it("copies, then deletes the old object, with the copy source encoded", async () => {
    expect(await new S3StorageProvider().move("p/files/a.b c%é", "withheld/n")).toBe(true);
    expect(mock.__calls.map((c) => [c.__type, c.input])).toEqual([
      ["CopyObject", { Bucket: "agora", Key: "withheld/n", CopySource: "agora/p/files/a.b%20c%25%C3%A9" }],
      ["DeleteObject", { Bucket: "agora", Key: "p/files/a.b c%é" }],
    ]);
  });

  it("says whether the new key has it when the old one doesn't, and deletes nothing", async () => {
    failOn(["CopyObject", "NoSuchKey"]);
    expect(await new S3StorageProvider().move("a", "b")).toBe(true); // an earlier attempt moved it
    expect(mock.__calls.map((c) => c.__type)).toEqual(["CopyObject", "HeadObject"]);
    expect(mock.__calls[1]!.input).toEqual({ Bucket: "agora", Key: "b" });
    failOn(["CopyObject", "NoSuchKey"], ["HeadObject", "NotFound"]);
    expect(await new S3StorageProvider().move("a", "b")).toBe(false);
    failOn(["CopyObject", "NoSuchKey"], ["HeadObject", "Forbidden"]); // not known is not "no"
    await expect(new S3StorageProvider().move("a", "b")).rejects.toMatchObject({ name: "Forbidden" });
    expect(mock.__calls.some((c) => c.__type === "DeleteObject")).toBe(false);
  });

  it("hands every request the signal to give up", async () => {
    const { signal } = new AbortController();
    await new S3StorageProvider().move("a", "b", signal);
    expect(mock.__calls.map((c) => c.options?.abortSignal)).toEqual([signal, signal]);
  });

  it.each(["AccessDenied", "NoSuchBucket"])("throws %s from the copy and leaves the old object", async (name) => {
    failOn(["CopyObject", name]);
    await expect(new S3StorageProvider().move("a", "b")).rejects.toMatchObject({ name });
    expect(mock.__calls.map((c) => c.__type)).toEqual(["CopyObject"]);
  });

  it("throws when the old object could not be deleted", async () => {
    failOn(["DeleteObject", "AccessDenied"]);
    await expect(new S3StorageProvider().move("a", "b")).rejects.toMatchObject({ name: "AccessDenied" });
  });
});

describe("S3StorageProvider.get", () => {
  beforeEach(setS3Env);
  it("streams the object with its size, and is null when it is not there", async () => {
    const body = new ReadableStream();
    mock.__onSend.fn = async () => ({ Body: { transformToWebStream: () => body }, ContentLength: 7 });
    const { signal } = new AbortController();
    expect(await new S3StorageProvider().get("withheld/a", signal)).toEqual({ body, size: 7 });
    expect(mock.__calls[0]).toMatchObject({ __type: "GetObject", input: { Bucket: "agora", Key: "withheld/a" }, options: { abortSignal: signal } });
    for (const [name, result] of [["NoSuchKey", null], ["AccessDenied", "throws"]] as const) {
      mock.__onSend.fn = async () => { throw Object.assign(new Error("x"), { name }); };
      const got = new S3StorageProvider().get("a");
      if (result === null) expect(await got).toBeNull();
      else await expect(got).rejects.toMatchObject({ name });
    }
  });
});

describe("SupabaseStorageProvider.move", () => {
  beforeEach(() => { supabaseMove.mockReset(); supabaseExists.mockReset(); });
  const answer = (message?: string) => supabaseMove.mockResolvedValue({ data: null, error: message ? new Error(message) : null });

  it("uses the store's own move", async () => {
    answer();
    expect(await new SupabaseStorageProvider().move("a", "b")).toBe(true);
    expect(supabaseMove.mock.calls).toEqual([["agora", "a", "b"]]);
  });

  it("says whether the new key has it when the old one doesn't, and throws anything else", async () => {
    answer("Object not found");
    for (const there of [true, false]) {
      supabaseExists.mockResolvedValue({ data: there, error: there ? null : new Error("404") });
      expect(await new SupabaseStorageProvider().move("a", "b")).toBe(there);
    }
    expect(supabaseExists.mock.calls).toEqual([["agora", "b"], ["agora", "b"]]);
    supabaseExists.mockRejectedValue(new Error("503"));
    await expect(new SupabaseStorageProvider().move("a", "b")).rejects.toThrow("503");
    for (const message of ["Bucket not found", "The resource already exists"]) {
      answer(message);
      await expect(new SupabaseStorageProvider().move("a", "b")).rejects.toThrow(message);
    }
  });
});
