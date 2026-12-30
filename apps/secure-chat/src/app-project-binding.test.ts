// Every secure-chat route refuses a token minted for another project, before its handler runs. The routes
// are read from the router, so a new one is covered without being listed here. No real DB: the resolver's
// handle knows the project and has no suspensions, and records any other table that is read.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { resetDbResolver, setDbResolver, type Db } from "@agora/core/db";
import { projects, userSuspensions } from "@agora/core/db/schema";
import { createSecureApp } from "./app.js";
import { secureChatRoutes } from "./routes/secure-chat.js";

const PROJECT = "dead0000-0000-4000-8000-000000000021";
const OTHER = "dead0000-0000-4000-8000-000000000022";
const ID = "dead0000-0000-4000-8000-0000000000ff";

let handlerReads = 0;
function fakeDb(): Db {
  const rowsOf = (table: unknown): unknown[] => {
    if (table === projects) return [{ id: PROJECT }];
    if (table !== userSuspensions) handlerReads++;
    return [];
  };
  const chain = (rows: unknown[]) => {
    const p = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
    for (const m of ["where", "limit", "orderBy", "innerJoin"]) p[m] = () => p;
    return p;
  };
  return { select: () => ({ from: (t: unknown) => chain(rowsOf(t)) }) } as unknown as Db;
}

const token = (pid?: string) =>
  new SignJWT({ role: "visitor", ...(pid ? { pid } : {}) }).setProtectedHeader({ alg: "HS256" })
    .setSubject(ID).setExpirationTime("5m").sign(new TextEncoder().encode(process.env.ACCESS_TOKEN_SECRET));

const routes = [...new Set(secureChatRoutes.routes.map((r) => `${r.method} ${r.path}`))];
const request = async (route: string, bearer?: string) => {
  const [method, path] = route.split(" ") as [string, string];
  return createSecureApp().request(`/v7/${PROJECT}/secure-chat${path.replace(/:\w+/g, ID)}`, {
    method, headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
};

describe("secure-chat routes × the token's project", () => {
  beforeEach(() => { handlerReads = 0; setDbResolver(async () => fakeDb()); });
  afterEach(() => resetDbResolver());

  it("finds the routes", () => expect(routes.length).toBeGreaterThanOrEqual(19));

  it.each(routes)("%s refuses another project's token, and no token", async (route) => {
    for (const bearer of [await token(OTHER), undefined]) {
      const res = await request(route, bearer);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "auth/unauthorized" });
    }
    expect(handlerReads).toBe(0);
  });

  it("lets this project's token, and one from before the pid claim, through to the handler", async () => {
    for (const bearer of [await token(PROJECT), await token()]) {
      const res = await request("GET /conversations", bearer);
      expect(res.status).toBe(200);
    }
    expect(handlerReads).toBe(2);
  });
});
