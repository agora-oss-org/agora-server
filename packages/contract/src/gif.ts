// GIF attachments (comments + chat messages). The SDK's picker is GIPHY-only, and every reader's
// device fetches the stored addresses directly — so an address the server accepts is an address
// every reader's phone will contact. The server therefore only stores addresses on GIPHY's own
// hosts: without this check a hostile client could plant any URL (a tracking pixel that harvests
// reader IPs, or worse) in a comment or message.
import { z } from "zod";

// This package compiles without the DOM or Node type libraries, so the WHATWG `URL` global (present
// in every runtime that loads it — Node and browsers) is declared here with just what is used.
declare const URL: new (input: string) => {
  protocol: string; username: string; password: string; port: string; hostname: string; href: string;
};

const MAX_URL_LENGTH = 2048;

/** Parse `v` and return its normalised form if it is an https address on giphy.com or a subdomain
 *  of it — no credentials, no explicit port. Otherwise null. */
function normalizeGiphyUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_URL_LENGTH) return null;
  let u: InstanceType<typeof URL>;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "" || u.port !== "") return null;
  const host = u.hostname.toLowerCase();
  if (host !== "giphy.com" && !host.endsWith(".giphy.com")) return null;
  return u.href;
}

/** True when `v` is an https address on a GIPHY host. */
export function isGiphyUrl(v: unknown): boolean {
  return normalizeGiphyUrl(v) !== null;
}

// The NORMALISED address is what gets stored: URL parsers disagree about oddities such as a
// backslash before the host, so storing the canonical form guarantees every client resolves the
// same host this check approved.
const giphyUrl = z.string().transform((v, ctx) => {
  const href = normalizeGiphyUrl(v);
  if (href === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "GIF address must be an https GIPHY address" });
    return z.NEVER;
  }
  return href;
});

/** The GifData shape the SDK sends. Unknown keys are dropped, so no extra address can ride along. */
export const gifSchema = z.object({
  id: z.string().min(1).max(200),
  url: giphyUrl,
  gifUrl: giphyUrl,
  gifPreviewUrl: giphyUrl,
  altText: z.string().max(1000).default(""),
  // A decimal ratio as a string (e.g. "1.5") — the SDK contract.
  aspectRatio: z.string().regex(/^\d{1,6}(\.\d{1,12})?$/, "aspectRatio must be a decimal number"),
});

export type GifData = z.infer<typeof gifSchema>;

/** Read-side guard: a stored gif that passes the check, else null. Rows written before the check
 *  existed are unvalidated, so shapers run every gif through this before it reaches a client. */
export function safeGif(v: unknown): GifData | null {
  if (v === null || v === undefined) return null;
  const r = gifSchema.safeParse(v);
  return r.success ? r.data : null;
}
