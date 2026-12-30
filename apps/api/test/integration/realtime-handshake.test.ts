// The socket handshake tells a bad token from a server that can't answer. socket.io-client gives up for good on
// any connect error, whatever its message, so only a refusal may be one: on a server failure the transport is
// closed and the client reconnects by itself, as the SDK's client does (its defaults are used here).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { SignJWT } from "jose";
import { io as connectClient, type Socket } from "socket.io-client";
import { createApp } from "../../src/app.js";
import { resetDbResolver, setDbResolver, type Db } from "../../src/db/index.js";
import { Errors } from "../../src/http/errors.js";
import { env } from "../../src/lib/env.js";
import { logger } from "../../src/lib/logger.js";
import { socketEventsTotal } from "../../src/lib/telemetry.js";
import { attachRealtime } from "../../src/realtime/socket.js";
import { createProject, createUser, deleteProject, signToken } from "./helpers.js";

let projectId: string;
let user: { id: string; token: string };
let server: ReturnType<typeof serve>;
let io: ReturnType<typeof attachRealtime>;
let port: number;
let client: Socket | undefined;
const CONVERSATION = "11111111-1111-4111-8111-111111111111";

const errorLines: unknown[][] = []; // what the failures below logged
const DETAIL = "connection to db-7.internal refused";

function open(token: unknown, project = projectId) {
  const seen = { connected: 0, errors: [] as string[], closed: 0 };
  const s = connectClient(`http://localhost:${port}`, { auth: { token }, query: { projectId: project }, forceNew: true });
  client = s;
  s.on("connect", () => { seen.connected++; });
  s.on("connect_error", (e) => { seen.errors.push(e.message); });
  s.io.on("close", () => { seen.closed++; });
  return { s, seen };
}

const sign = (claims: Record<string, unknown>, sub: string, exp: string | number, secret = env.ACCESS_TOKEN_SECRET) =>
  new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setExpirationTime(exp).sign(new TextEncoder().encode(secret));

beforeAll(async () => {
  projectId = await createProject();
  user = await createUser(projectId);
  await new Promise<void>((resolve) => {
    server = serve({ fetch: createApp().fetch, port: 0 }, (info) => { port = info.port; resolve(); });
  });
  io = attachRealtime(server as unknown as Parameters<typeof attachRealtime>[0]);
});

afterEach(() => {
  client?.close();
  resetDbResolver();
  vi.restoreAllMocks();
});

afterAll(async () => {
  io?.close();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (projectId) await deleteProject(projectId);
});

describe("socket handshake", () => {
  it("a good token connects", async () => {
    const { seen } = open(user.token);
    await vi.waitFor(() => expect(seen.connected).toBe(1), 5000);
    expect(seen.errors).toEqual([]);
  });

  it("a bad token is refused as unauthorized, and nothing is logged as an error", async () => {
    const errorLog = vi.spyOn(logger, "error");
    const past = Math.floor(Date.now() / 1000) - 60;
    const bad: Record<string, unknown> = {
      missing: undefined,
      malformed: "not-a-token",
      "not a string": { a: 1 },
      expired: await sign({}, user.id, past),
      "wrongly signed": await sign({}, user.id, "1h", "another-secret-another-secret-another-secret"),
      "another project": await signToken(user.id, "visitor", false, false, false, false, "00000000-0000-4000-8000-000000000000"),
      "an empty project claim": await sign({ pid: "" }, user.id, "1h"),
      "a subject that is no account id": await sign({}, "nobody", "1h"),
    };
    for (const [name, token] of Object.entries(bad)) {
      const { s, seen } = open(token);
      await vi.waitFor(() => expect(seen.errors, name).toEqual(["unauthorized"]), 5000);
      expect(seen.connected, name).toBe(0);
      s.close();
    }
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("a project the resolver refuses is unauthorized", async () => {
    setDbResolver(async () => { throw Errors.notFound("projects/not-found", "Project not found"); });
    const { seen } = open(user.token);
    await vi.waitFor(() => expect(seen.errors).toEqual(["unauthorized"]), 5000);
    expect(seen.connected).toBe(0);
  });

  const failures: Record<string, () => Promise<Db>> = {
    "the project's database can't be resolved": async () => { throw new Error(DETAIL); },
    "the suspension check fails": async () => ({ select: () => { throw new Error(DETAIL); } }) as unknown as Db,
    "the suspension check answers 503 (Redis down)": async () => ({ select: () => { throw Errors.unavailable("x/y", DETAIL); } }) as unknown as Db,
  };
  for (const [name, resolver] of Object.entries(failures)) {
    it(`when ${name}, the client is not refused or let in, and gets in by itself once it works`, async () => {
      const errorLog = vi.spyOn(logger, "error");
      setDbResolver(resolver);
      const { seen } = open(user.token);
      await vi.waitFor(() => expect(seen.closed).toBe(1), 10_000);
      expect(seen).toMatchObject({ connected: 0, errors: [] });
      expect(io.sockets.sockets.size).toBe(0);
      errorLines.push(...errorLog.mock.calls.map((args) => args.filter((a) => a !== undefined)));
      resetDbResolver();
      await vi.waitFor(() => expect(seen.connected).toBe(1), 10_000);
      expect(seen.errors).toEqual([]);
    });
  }

  it("those failures were logged, in fewer lines than there were, as a message only", () => {
    expect(errorLines[0]).toEqual(["socket: handshake failed"]);
    expect(errorLines.length).toBeLessThan(Object.keys(failures).length);
    for (const line of errorLines) expect(line).toEqual([expect.stringMatching(/^socket: handshake failed( \(\d+ more in the last 30 s\))?$/)]);
  });

  // Speaks the protocol itself: socket.io-client keeps events back until it is connected.
  async function sendEarly() {
    const handled = vi.spyOn(socketEventsTotal, "add");
    const got: string[] = [];
    const ws = new WebSocket(`ws://localhost:${port}/socket.io/?EIO=4&transport=websocket&projectId=${projectId}`);
    const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
    ws.onmessage = (e) => { got.push(String(e.data)); };
    await vi.waitFor(() => expect(got[0]).toMatch(/^0/), 5000);
    ws.send(`40${JSON.stringify({ token: user.token })}`);
    await new Promise((r) => setTimeout(r, 300)); // the handshake has failed or succeeded by now
    ws.send(`42${JSON.stringify(["join:conversation", { conversationId: CONVERSATION }])}`);
    return { ws, got, closed, handled };
  }

  it("an event sent while the server waits to close is not acted on", async () => {
    setDbResolver(async () => { throw new Error(DETAIL); });
    const { got, closed, handled } = await sendEarly();
    await closed;
    expect(handled).not.toHaveBeenCalled();
    expect(got.filter((m) => m.startsWith("4"))).toEqual([]); // no answer of any kind
    expect(io.sockets.adapter.rooms.size).toBe(0);
  });

  it("(the same event from a connected socket is handled)", async () => {
    const { ws, got, closed, handled } = await sendEarly();
    await vi.waitFor(() => expect(handled).toHaveBeenCalledWith(1, { event: "join:conversation" }), 5000);
    expect(got.some((m) => m.startsWith("40"))).toBe(true);
    ws.close();
    await closed;
  });

  it("a bad token is refused while the database is down, too", async () => {
    setDbResolver(async () => { throw new Error(DETAIL); });
    const { seen } = open("not-a-token");
    await vi.waitFor(() => expect(seen.errors).toEqual(["unauthorized"]), 5000);
    expect(seen.connected).toBe(0);
  });
});
