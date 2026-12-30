// The rest of the suite runs on a database that took the migrations as they were written. These two run the real
// migrator on databases of their own: one that stopped at v0.24.0 (0067), and an empty one that takes them all
// at once, in a single transaction. Both databases are created on the test server and dropped again.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeConnString } from "./db-url.js";

const RELEASED = 67; // the last migration of v0.24.0
const url = new URL(normalizeConnString(process.env.TEST_DATABASE_URL!));
const connect = (database?: string) => {
  const u = new URL(url);
  if (database) u.pathname = `/${database}`;
  return postgres(u.toString(), { max: 1, prepare: false, onnotice() {} });
};
type Journal = { entries: { idx: number; when: number; tag: string }[] };
const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as Journal;

let admin: ReturnType<typeof connect>;
let released: string; // a copy of drizzle/ whose journal ends at RELEASED

beforeAll(() => {
  admin = connect();
  released = mkdtempSync(join(tmpdir(), "agora-released-"));
  cpSync("drizzle", released, { recursive: true });
  writeFileSync(join(released, "meta/_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= RELEASED) }));
});
afterAll(async () => {
  await admin?.end();
  if (released) rmSync(released, { recursive: true, force: true });
});

async function onNewDatabase(run: (sql: ReturnType<typeof connect>) => Promise<void>) {
  const name = `agora_upgrade_${process.pid}_${Date.now()}`;
  await admin.unsafe(`create database ${name} template template0`);
  const sql = connect(name);
  try {
    // What Supabase provides and the migrations refer to.
    await sql.unsafe(`create schema auth; grant usage on schema auth to anon, authenticated;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;`);
    await run(sql);
  } finally {
    await sql.end();
    await admin.unsafe(`drop database ${name} with (force)`);
  }
}

const applied = async (sql: ReturnType<typeof connect>) =>
  (await sql`select created_at from drizzle.__drizzle_migrations order by created_at`).map((r) => Number(r.created_at));

async function expectCurrent(sql: ReturnType<typeof connect>) {
  expect(await applied(sql)).toEqual(journal.entries.map((e) => e.when).sort((a, b) => a - b));
  const [has] = await sql`select
    to_regclass('public.security_events') is not null as ledger,
    to_regclass('public.conversations_space_unique') is not null as one_chat_per_space,
    to_regprocedure('public.space_chat_open_to(uuid, uuid)') is not null as space_rule,
    pg_get_functiondef('private.current_conversation_ids()'::regprocedure) like '%space_chat_open_to%' as rls_uses_it,
    pg_get_functiondef((select oid from pg_proc where proname = 'match_content')) like '%space_chat_open_to%' as search_uses_it,
    pg_get_functiondef('public.space_chat_open_to(uuid, uuid)'::regprocedure) like '%c.deleted_at is null%' as deleted_chat_closed,
    pg_get_functiondef((select oid from pg_proc where proname = 'match_content')) like '%join conversations c on%c.deleted_at is null%' as search_skips_deleted_chat,
    pg_get_functiondef('private.is_hidden_chat_message(uuid)'::regprocedure) like '%c.deleted_at is not null%' as deleted_chat_files_hidden,
    pg_get_indexdef(to_regclass('public.conversations_space_unique')) like '%deleted_at IS NULL%' as deleted_chat_makes_room,
    to_regprocedure('private.is_deleted_chat_message(uuid)') is null as old_helper_gone,
    pg_get_indexdef(to_regclass('public.files_chat_unmoved_idx')) like '%(chat_message_id)%relocated_at IS NULL%relocation_missing_at IS NULL%' as file_moves_recorded,
    pg_get_indexdef(to_regclass('public.chat_messages_hidden_idx')) like '%user_deleted_at IS NOT NULL%removed%' as hidden_messages_indexed,
    (select count(*) from pg_class where relname in ('conversations_deleted_idx', 'spaces_deleted_idx') and relkind = 'i') = 2 as deleted_parents_indexed,
    pg_get_functiondef('private.is_hidden_chat_message(uuid)'::regprocedure) like '%s.deleted_at is not null%' as deleted_space_files_hidden,
    public.reaction_reputation('hug') = 2 as hug_counts_as_love,
    not has_column_privilege('authenticated', 'public.reports', 'snapshot_content', 'select') as snapshot_private,
    not has_column_privilege('authenticated', 'public.conversation_members', 'muted_until', 'select') as mute_private`;
  expect(Object.entries(has!).filter(([, ok]) => ok !== true)).toEqual([]);
  const policies = await sql`select policyname, qual from pg_policies where policyname in ('chat_messages_member_read', 'files_self_read') order by 1`;
  expect(policies.map((p) => p.policyname)).toEqual(["chat_messages_member_read", "files_self_read"]);
  expect(policies[0]!.qual).toMatch(/user_deleted_at IS NULL.*moderation_status IS DISTINCT FROM/s);
  expect(policies[1]!.qual).toContain("is_hidden_chat_message");
}

describe("migrating", () => {
  it("a v0.24.0 database gets every later migration", async () => {
    await onNewDatabase(async (sql) => {
      await migrate(drizzle(sql), { migrationsFolder: released });
      expect((await applied(sql)).length).toBe(RELEASED + 1);
      expect((await sql`select to_regclass('public.conversations_space_unique') as i`)[0]!.i).toBeNull();
      await migrate(drizzle(sql), { migrationsFolder: "drizzle" });
      await expectCurrent(sql);
    });
  }, 120_000);

  it("an empty database takes them all in one go", async () => {
    await onNewDatabase(async (sql) => {
      await migrate(drizzle(sql), { migrationsFolder: "drizzle" });
      await expectCurrent(sql);
    });
  }, 120_000);
});
