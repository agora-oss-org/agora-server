// drainPendingEmbeddings routes each row's content-embedding write through the resolver while
// keeping queue bookkeeping on the ambient handle it read from. embeddings.js is
// mocked (no Voyage); the ambient handle is supplied via runWithDb (calling the drain bare
// would read the REAL lazy sharedDb).
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./embeddings.js", () => ({
  embeddingsEnabled: () => true,
  embedText: vi.fn(async () => [0.1, 0.2]),
}));

import { resetDbResolver, runWithDb, setDbResolver, type Db } from "../db/index.js";
import { embedText } from "./embeddings.js";
import { drainPendingEmbeddings } from "./pending-embeddings.js";

const P1 = "11111111-1111-1111-1111-111111111111";

// Ambient stub: select().from().orderBy().limit() -> pending rows; delete().where() -> ok.
function ambientDb(rows: unknown[]) {
  const del = vi.fn(() => ({ where: async () => [] }));
  return {
    db: {
      select: () => ({ from: () => ({ orderBy: () => ({ limit: async () => rows }) }) }),
      delete: del,
    } as unknown as Db,
    del,
  };
}

// Tenant stub: insert().values().onConflictDoUpdate() -> ok; select().from().where(), with or without .for() -> live messages.
function tenantDb(live: unknown[] = []) {
  const insert = vi.fn(() => ({ values: () => ({ onConflictDoUpdate: async () => [] }) }));
  const select = () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(live), { for: async () => live }) }) });
  return { db: { insert, select } as unknown as Db, insert };
}

describe("drainPendingEmbeddings × resolver scope", () => {
  afterEach(() => resetDbResolver());

  it("writes the embedding on the row's resolved handle, bookkeeping on the ambient one", async () => {
    const row = { projectId: P1, sourceType: "entity", sourceId: "e1", text: "hello", attempts: 0, createdAt: new Date() };
    const ambient = ambientDb([row]);
    const tenant = tenantDb();
    setDbResolver(async (pid) => {
      expect(pid).toBe(P1);
      return tenant.db;
    });
    const result = await runWithDb(ambient.db, () => drainPendingEmbeddings(10));
    expect(result).toEqual({ drained: 1, failed: 0 });
    expect(tenant.insert).toHaveBeenCalledTimes(1); // content write → resolved handle
    expect(ambient.del).toHaveBeenCalledTimes(1); // queue delete → ambient handle
  });

  it.each([["deleted", [], 0], ["live", [{ id: "m1" }], 1]] as const)("a %s chat message: its words go to the provider only when it is live", async (_label, live, sent) => {
    vi.mocked(embedText).mockClear();
    const ambient = ambientDb([{ projectId: P1, sourceType: "message", sourceId: "m1", text: "words", attempts: 0, createdAt: new Date() }]);
    const tenant = tenantDb([...live]);
    setDbResolver(async () => tenant.db);
    expect(await runWithDb(ambient.db, () => drainPendingEmbeddings(10))).toEqual({ drained: sent, failed: 0 });
    expect(embedText).toHaveBeenCalledTimes(sent);
    expect(tenant.insert).toHaveBeenCalledTimes(sent);
    expect(ambient.del).toHaveBeenCalledTimes(1); // out of the queue either way
  });
});
