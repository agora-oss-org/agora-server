// The migrator runs an entry only when its `when` is later than the newest one the database has run, and says
// nothing about the ones it skips. So a number or a date out of order loses a migration silently on every
// database that already ran a later one: easy to cause by merging two branches that each added a migration.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIR = new URL("../drizzle/", import.meta.url);
const { entries } = JSON.parse(readFileSync(new URL("meta/_journal.json", DIR), "utf8")) as { entries: { idx: number; when: number; tag: string }[] };

describe("the migration journal", () => {
  it("numbers its entries 0, 1, 2, … and each tag carries its entry's number", () => {
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, i) => i));
    expect(entries.map((e) => e.tag.slice(0, 5))).toEqual(entries.map((_, i) => `${String(i).padStart(4, "0")}_`));
  });

  it("lists every migration file, and only those", () => {
    expect(entries.map((e) => `${e.tag}.sql`)).toEqual(readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort());
  });

  it("dates every entry later than all before it", () => {
    // 0039 is dated after 0040. Released long ago, so it stays; nothing else may join it.
    const outOfOrder = entries.filter((e, i) => entries.slice(0, i).some((before) => before.when >= e.when)).map((e) => e.tag);
    expect(outOfOrder).toEqual(["0040_cheerful_sally_floyd"]);
  });

  it("dates none in the future, which would skip whatever is added before then", () => {
    expect(entries.filter((e) => e.when > Date.now()).map((e) => e.tag)).toEqual([]);
  });
});
