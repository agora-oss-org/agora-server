// The object-storage seam. `lib/storage.ts`'s `uploadBytes`/`publicUrl` delegate here, so callers
// (lib/images.ts, routes/storage.ts, …) are backend-agnostic. One implementation is selected once at
// boot by STORAGE_PROVIDER (lib/storage/index.ts): Supabase Storage or any S3-compatible store.
export interface StorageProvider {
  /** Lazily provision the backing bucket (public-read) if needed. Called before the first `put`. */
  init?(): Promise<void>;
  /** Upload `bytes` at `key`, overwriting. Returns the public URL of the stored object. */
  put(key: string, bytes: Uint8Array, contentType: string): Promise<string>;
  /** The browser-reachable public URL for an already-stored `key` (no I/O). */
  publicUrl(key: string): string;
  /** The key the store really put an object at when it was uploaded as `key`, or null when that can't be told.
   *  Absent when the store takes every key as it is. */
  storedKey?(key: string): string | null;
  /** Move a stored object, keeping its content type. True when it is at `to` and no longer at `from`, moved now or by
   *  an earlier attempt; false when it is at neither. Throws when that is not known. Safe to repeat with the same keys.
   *  `signal` asks to give up; a backend that can't may ignore it. */
  move(from: string, to: string, signal?: AbortSignal): Promise<boolean>;
  /** Read a stored object, or null when nothing is at `key`. `signal` covers the wait for the
   *  store's answer. The body keeps a connection until it is read to its end or cancelled, so the caller must bound it. */
  get(key: string, signal?: AbortSignal): Promise<StoredObject | null>;
  /** Batch-delete stored objects. Missing keys are not an error (idempotent); empty list is a no-op. */
  remove(keys: string[]): Promise<void>;
}

export interface StoredObject {
  body: ReadableStream<Uint8Array<ArrayBuffer>>;
  size: number | null; // in bytes, null when the store didn't say
}
