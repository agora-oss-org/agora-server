// Storage facade. Bytes live in a public bucket; the `files` table holds metadata. The backing store
// (Supabase Storage or any S3-compatible store, e.g. MinIO) is chosen by STORAGE_PROVIDER behind the
// StorageProvider seam (lib/storage/), so callers here are backend-agnostic.
import { getStorage } from "./storage/index.js";
import { env } from "./env.js";
import { Errors } from "../http/errors.js";

/** Reject oversized uploads (413) before buffering/processing — app-level cap, defense-in-depth
 *  behind the proxy's body limit. Uses File.size (no need to read the body first). */
export function assertUploadSize(file: { size: number }): void {
  if (file.size > env.MAX_UPLOAD_BYTES) {
    throw Errors.tooLarge("storage/file-too-large", `File exceeds the ${Math.floor(env.MAX_UPLOAD_BYTES / 1_048_576)} MiB upload limit`, "file");
  }
}

// The extensions an upload keeps. Anything else is stored without one.
const EXTENSIONS = new Set(("jpg jpeg png gif webp avif heic heif bmp tif tiff svg ico mp4 m4v mov webm mkv avi mpg mpeg 3gp " +
  "mp3 m4a aac wav ogg oga ogv opus flac pdf txt md csv tsv rtf log json xml yaml yml ics vcf doc docx xls xlsx ppt pptx " +
  "odt ods odp pages numbers key epub zip gz tar 7z rar").split(" "));

/** The extension, with its dot, to store an upload under: one of ours, or none. Never text the client chose. */
export function storedExtension(fileName: string): string {
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
  return fileName.includes(".") && EXTENSIONS.has(ext) ? `.${ext}` : "";
}

// Folders and a name of letters, digits, "-" and "_", then at most one extension. A store may give any other character
// a meaning of its own, and the object would then be somewhere else than its row says (storedKey in lib/storage/).
const SAFE_KEY = /^[\w-]+(\/[\w-]+)+(\.[a-z0-9]+)?$/;

export async function uploadBytes(path: string, bytes: Uint8Array, contentType: string): Promise<string> {
  if (!SAFE_KEY.test(path)) throw new Error("refusing an unsafe storage key");
  const store = getStorage();
  await store.init?.();
  return store.put(path, bytes, contentType);
}

export function publicUrl(path: string): string {
  return getStorage().publicUrl(path);
}

export function inferFileType(mime: string | undefined): "image" | "video" | "document" | "other" {
  if (!mime) return "other";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf" || mime.includes("document") || mime.startsWith("text/")) return "document";
  return "other";
}
