// Where an upload really ends up on Supabase, with the real client in front of a store in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabaseStorage } from "./supabase-fake.js";
import { SupabaseStorageProvider } from "./supabase.js";

let fake: ReturnType<typeof fakeSupabaseStorage>;
vi.mock("../supabase.js", () => ({ getSupabase: () => fake.client }));
beforeEach(() => { fake = fakeSupabaseStorage(); });

describe("SupabaseStorageProvider.storedKey", () => {
  it.each([
    ["p/files/f.txt", "p/files/f.txt"],
    ["p/files/f.txt?y", "p/files/f.txt"],
    ["p/files/f.2 #3", "p/files/f.2 "],
    ["p/files/f.a%20b", "p/files/f.a b"],
    ["p/images/f/x?1.webp", "p/images/f/x"],
    ["p/images/f/a/../b.webp", "p/images/f/b.webp"],
    ["p/images/f/../g/original.webp", "p/images/g/original.webp"],
    ["p/files/f.my file é", "p/files/f.my file é"],
    ["p/files//f./x/", "p/files/f./x"],
  ])("%s is stored as %s, and moves from there", async (key, real) => {
    const store = new SupabaseStorageProvider();
    const address = await store.put(key, new Uint8Array([1]), "text/plain");
    expect([...fake.objects.keys()]).toEqual([real]);
    expect(store.storedKey(key)).toBe(real);
    if (key !== real && /[?#]/.test(key)) expect(await store.move(key, "withheld/x")).toBe(false); // why storedKey is needed
    expect(new Uint8Array(await new Response((await store.get(real))!.body).arrayBuffer())).toEqual(new Uint8Array([1]));
    if (/[?#]/.test(key)) expect(fake.opens(address)).toBe(true);
    expect(await store.move(real, "withheld/n")).toBe(true);
    expect([...fake.objects.keys()]).toEqual(["withheld/n"]);
    expect(await store.move(real, "withheld/n")).toBe(true); // again: already there
    expect(await store.get(real)).toBeNull();
  });

  it("is null for what no URL could have carried, or what left the bucket", () => {
    const store = new SupabaseStorageProvider();
    for (const key of ["p/files/f.100%", "../other/x", "p/../../../../../x"]) expect(store.storedKey(key)).toBeNull();
  });
});
