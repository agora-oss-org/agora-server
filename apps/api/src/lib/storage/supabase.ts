// Supabase Storage backend (the default). Bytes live in a public bucket; the `files` table holds
// metadata. This is the original lib/storage.ts logic, moved verbatim behind the StorageProvider seam.
import { getSupabase } from "../supabase.js";
import type { StorageProvider, StoredObject } from "./provider.js";

const BUCKET = "agora";
const OBJECTS = `/storage/v1/object/${BUCKET}/`;

export class SupabaseStorageProvider implements StorageProvider {
  private bucketReady = false;

  async init(): Promise<void> {
    if (this.bucketReady) return;
    const sb = getSupabase();
    const { data } = await sb.storage.getBucket(BUCKET);
    if (!data) await sb.storage.createBucket(BUCKET, { public: true });
    this.bucketReady = true;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const { error } = await getSupabase().storage.from(BUCKET).upload(key, bytes, { contentType, upsert: true });
    if (error) throw new Error(`storage upload failed: ${error.message}`);
    return this.publicUrl(key);
  }

  publicUrl(key: string): string {
    return getSupabase().storage.from(BUCKET).getPublicUrl(key).data.publicUrl;
  }

  // An upload puts the key into the request's URL as it is, so what a URL gives a meaning to never reached the store: a
  // "?" or "#" ends the key, "/../" goes up a folder, "%20" is a space. move() sends its keys in a JSON body, where
  // they mean themselves. New keys have none of this (lib/storage.ts), but older rows may.
  storedKey(key: string): string | null {
    try {
      const { pathname } = new URL(`http://store${OBJECTS}${key.replace(/^\/|\/$/g, "").replace(/\/+/g, "/")}`);
      return pathname.startsWith(OBJECTS) ? decodeURIComponent(pathname.slice(OBJECTS.length)) : null;
    } catch { return null; }
  }

  async move(from: string, to: string): Promise<boolean> {
    const bucket = getSupabase().storage.from(BUCKET);
    const { error } = await bucket.move(from, to);
    if (!error) return true;
    // A missing bucket is a 404 as well, so the message decides.
    if (!/^object not found$/i.test(error.message)) throw error;
    // Answers false with an error for a 404, and throws or answers another error for what is not an answer.
    return (await bucket.exists(to)).data;
  }

  async get(key: string, signal?: AbortSignal): Promise<StoredObject | null> {
    // The client puts the key into the URL as it is, and here it must mean itself.
    const path = key.split("/").map(encodeURIComponent).join("/");
    const { data, error } = await getSupabase().storage.from(BUCKET).download(path, {}, { signal }).asStream();
    if (error && /^object not found$/i.test(error.message)) return null;
    if (error) throw error;
    return { body: data as ReadableStream<Uint8Array<ArrayBuffer>>, size: null };
  }

  async remove(keys: string[]): Promise<void> {
    if (!keys.length) return;
    const { error } = await getSupabase().storage.from(BUCKET).remove(keys);
    if (error) throw new Error(`storage remove failed: ${error.message}`);
  }
}
