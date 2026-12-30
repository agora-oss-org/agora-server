// Test-only. A Supabase project's object store in memory, behind the REAL client: what a request's URL makes of a key is what the
// store gets, as in production. Only what lib/storage/supabase.ts uses.
import { createClient } from "@supabase/supabase-js";

const ROOT = "/storage/v1/object/";
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => answer(400, { statusCode: "404", error: "not_found", message: "Object not found" });

export function fakeSupabaseStorage() {
  const objects = new Map<string, string>(); // real key -> content type
  const bytes = new Map<string, ArrayBuffer>();
  const client = createClient("http://supabase.test", "key", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const { pathname } = new URL(req.url);
        if (pathname.startsWith("/storage/v1/bucket")) return answer(200, { id: "agora", name: "agora" });
        if (pathname === `${ROOT}move`) {
          const { sourceKey, destinationKey } = await req.json() as Record<string, string>;
          const type = objects.get(sourceKey!);
          if (type === undefined) return notFound();
          objects.delete(sourceKey!);
          objects.set(destinationKey!, type);
          bytes.set(destinationKey!, bytes.get(sourceKey!)!);
          return answer(200, { message: "Successfully moved" });
        }
        const key = decodeURIComponent(pathname.slice(`${ROOT}agora/`.length));
        if (req.method === "HEAD") return objects.has(key) ? new Response(null, { status: 200 }) : new Response(null, { status: 400 });
        if (req.method === "GET") return objects.has(key) ? new Response(bytes.get(key)) : notFound();
        bytes.set(key, await req.arrayBuffer());
        objects.set(key, req.headers.get("content-type") ?? "");
        return answer(200, { Id: "1", Key: `agora/${key}` });
      },
    },
  });
  /** What opening an address gives, asked the way a browser asks. */
  const opens = (address: string) => objects.has(decodeURIComponent(new URL(address).pathname.replace(`${ROOT}public/agora/`, "")));
  return { client, objects, opens };
}
