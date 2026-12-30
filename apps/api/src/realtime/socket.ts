// Socket.io realtime server — must speak the EXACT event contract the SDK expects
// (docs/MANIFEST.md §4). Drop-in-incompatible with raw ws / Supabase Realtime.
//
// Connection from SDK: io(origin, { auth: { token }, query: { projectId } })
import { Server, type Socket } from "socket.io";
import { resolveDbFor, runWithDb, type Db } from "../db/index.js";
import type { Server as HttpServer } from "node:http";
import { errors as joseErrors, jwtVerify } from "jose";
import { ApiError } from "../http/errors.js";
import { burstLog } from "../lib/burst-log.js";
import { env } from "../lib/env.js";
import { findConversationAccess } from "../lib/conversation-access.js";
import { hasActiveSuspension } from "../lib/suspensions.js";
import { tokenIsForProject } from "../middleware/auth.js";
import { logger } from "../lib/logger.js";
import { socketActiveConnections, socketEventsTotal, withSpan } from "../lib/telemetry.js";
import { createAdapter } from "@socket.io/redis-adapter";
import { getRedis } from "../lib/redis.js";
import type { shapeNotification } from "../lib/shape.js";

// ── Event payload contracts (mirror @replyke/core/src/types/socket.ts) ──────────
export interface ServerToClientEvents {
  "message:created": (m: unknown) => void;
  "message:updated": (p: { messageId: string; conversationId: string; content: string | null; gif: unknown; mentions: unknown; metadata: Record<string, unknown>; editedAt: Date | null }) => void;
  "message:deleted": (p: { messageId: string; conversationId: string; userDeletedAt: Date }) => void;
  "message:removed": (p: { messageId: string; conversationId: string }) => void;
  "message:reaction": (p: { messageId: string; conversationId: string; emoji: string; userId: string; delta: 1 | -1; reactionCounts: Record<string, number> }) => void;
  "thread:reply_count": (p: { messageId: string; conversationId: string; threadReplyCount: number }) => void;
  "typing:start": (p: { userId: string; conversationId: string }) => void;
  "typing:stop": (p: { userId: string; conversationId: string }) => void;
  "member:joined": (p: { conversationId: string; member: unknown }) => void;
  "member:left": (p: { conversationId: string; userId: string }) => void;
  "conversation:updated": (patch: { id: string } & Record<string, unknown>) => void;
  "conversation:deleted": (p: { conversationId: string }) => void;
  // New-conversation fan-out to each member's user room (inbox). Payload = a zero-state ConversationPreview.
  "conversation:created": (preview: unknown) => void;
  // App-notification fan-out to a user-scoped room (not chat). Payload = the full shaped row.
  "notification:created": (n: ReturnType<typeof shapeNotification>) => void;
}

export interface ClientToServerEvents {
  "join:conversation": (p: { conversationId: string }) => void;
  "leave:conversation": (p: { conversationId: string }) => void;
  "typing:start": (p: { conversationId: string }) => void;
  "typing:stop": (p: { conversationId: string }) => void;
}

interface SocketData {
  userId: string;
  projectId: string;
  db: Db; // the socket's project handle, resolved once at connection-auth (seam)
}

const accessSecret = new TextEncoder().encode(env.ACCESS_TOKEN_SECRET);
// Lower-cased because Postgres matches a UUID in any case and a room name does not: an id typed in upper
// case would pass the database check and then miss the room (or, on an eviction, the socket).
const room = (conversationId: string) => `conversation:${conversationId.toLowerCase()}`;
// Per-user app-notification room — project-namespaced so a notification never crosses tenants.
const userRoom = (projectId: string, userId: string) => `user:${projectId}:${userId}`.toLowerCase();

type AgoraIO = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type AgoraSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

// Client-supplied ids are untrusted: reject a malformed payload at the boundary rather than feed
// `undefined` to a query (postgres then throws `UNDEFINED_VALUE`). Only the canonical UUID form:
// Postgres also takes braces and missing hyphens, which would name a different room.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

// socket.io does NOT catch rejections from async listeners — an unhandled one crashes the process.
// Wrap each handler so a failure is logged (message-only `error` + raw `err` on `debug`) and contained.
function safeOn<E extends keyof ClientToServerEvents>(
  socket: AgoraSocket,
  event: E,
  handler: (...args: Parameters<ClientToServerEvents[E]>) => void | Promise<void>,
) {
  const on = socket.on.bind(socket) as (e: E, l: (...a: Parameters<ClientToServerEvents[E]>) => void) => void;
  on(event, (...args) => {
    // Ops: count every inbound event by name, and trace the handler (the realtime path is invisible to
    // HTTP auto-instrumentation). withSpan auto-records exceptions/status; the .catch contains failures
    // exactly as before (socket.io would otherwise crash on an unhandled async rejection). No-op when
    // telemetry is disabled.
    socketEventsTotal.add(1, { event: String(event) });
    withSpan(`socket ${String(event)}`, async () => runWithDb(socket.data.db, () => handler(...args))).catch((err) => logHandlerFailure(event, err));
  });
}

function logHandlerFailure(event: string, err: unknown) {
  logger.error(`socket: handler "${event}" failed`);
  logger.debug({ err, event }, `socket: handler "${event}" failed`);
}

// A handshake failure that is an answer about the caller: a token that doesn't verify, or a project the
// resolver refuses with a 4xx. Anything else thrown is the server failing.
const isRefusal = (err: unknown) => err instanceof joseErrors.JOSEError || (err instanceof ApiError && err.status < 500);

// When the server can't decide on a handshake: no connection, but no refusal either. socket.io-client gives up
// for good on any connect error, whatever its message, so a client with a valid token would stay offline until
// the token rotates. It does reconnect by itself when the transport closes. After a delay, because each opened
// transport resets the client's backoff: closing at once would bring it back about every second. Random, so
// that clients don't all return together.
const HANDSHAKE_RETRY_MIN_MS = 2_000;
const HANDSHAKE_RETRY_SPREAD_MS = 3_000;
// In an outage every waiting client fails again every few seconds.
const logHandshakeFailure = burstLog("socket: handshake failed", 30_000);
function closeForRetry(socket: AgoraSocket, next: (err: Error) => void) {
  setTimeout(() => {
    socket.conn.close();
    // Always with an error: socket.io drops it, as the transport is closing, and it can never let the socket in.
    next(new Error("unavailable"));
  }, HANDSHAKE_RETRY_MIN_MS + Math.random() * HANDSHAKE_RETRY_SPREAD_MS).unref();
}

// Module-level handle so REST handlers can fan out events without threading `io` through.
let ioRef: AgoraIO | null = null;

export function attachRealtime(httpServer: HttpServer) {
  const io: AgoraIO = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(
    httpServer,
    { cors: { origin: env.CORS_ORIGIN } }
  );
  ioRef = io;

  // Cross-replica fan-out: when REDIS_URL is set, route socket.io rooms through Redis so an emit on
  // one replica reaches sockets connected to another (notifications AND chat). Fail-soft — unset or
  // a construction error leaves the default in-memory adapter (single-process, current behavior).
  try {
    const pub = getRedis();
    if (pub) {
      const sub = pub.duplicate(); // the adapter needs a dedicated subscriber connection
      io.adapter(createAdapter(pub, sub));
      logger.info("socket: redis adapter enabled (cross-replica fan-out)");
    }
  } catch (err) {
    logger.error("socket: redis adapter setup failed; using in-memory adapter");
    logger.debug({ err }, "socket: redis adapter setup failed");
  }

  // Authenticate from handshake auth.token + scope by query.projectId.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      const projectId = socket.handshake.query?.projectId as string | undefined;
      if (!token || !projectId) return next(new Error("unauthorized"));
      const { payload } = await jwtVerify(token, accessSecret, { algorithms: ["HS256"] });
      // Not an account id: a refusal here, or the query below would fail on it and read as a server error.
      if (!isId(payload.sub)) return next(new Error("unauthorized"));
      const userId = payload.sub;
      // A token minted for another project must not open this one's realtime (authWall's rule). An
      // empty claim, which is never minted, is refused here as well.
      if (payload.pid === "" || !tokenIsForProject(payload.pid, projectId)) return next(new Error("unauthorized"));
      // Seam: resolve the project's handle once per connection. Unregistered resolver → the
      // shared handle. What it throws lands in the catch: a 4xx ApiError (unknown
      // project) → unauthorized, anything else → retry.
      const db = await resolveDbFor(projectId);
      // Enforce suspensions on the realtime path too (mirrors middleware/auth.ts requireAuth):
      // a suspended user must not keep receiving live events. Operators AND project owners bypass
      // (deployment god-view / no owner self-lockout).
      const privileged = payload.operator === true || payload.powner === true;
      if (!privileged && (await runWithDb(db, () => hasActiveSuspension(userId)))) {
        return next(new Error("suspended"));
      }
      socket.data.userId = userId;
      socket.data.projectId = projectId;
      socket.data.db = db;
      next();
    } catch (err) {
      if (isRefusal(err)) return next(new Error("unauthorized"));
      logHandshakeFailure();
      logger.debug({ err }, "socket: handshake failed");
      closeForRetry(socket, next);
    }
  });

  io.on("connection", (socket: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>) => {
    // Ops gauge: live connection count (the realtime path HTTP metrics never see). No-op when off.
    socketActiveConnections.add(1);
    socket.on("disconnect", () => socketActiveConnections.add(-1));
    // Per-user room for app-notification fan-out (auth middleware has set socket.data). Project-scoped
    // so a notification never crosses tenants. All of a user's tabs/devices share this room.
    socket.join(userRoom(socket.data.projectId, socket.data.userId));
    safeOn(socket, "join:conversation", async ({ conversationId }) => {
      if (!isId(conversationId)) return;
      const { projectId, userId } = socket.data;
      // Only people with access may subscribe to a conversation's room (lib/conversation-access.ts).
      if (!(await findConversationAccess(projectId, conversationId, userId))) return;
      await socket.join(room(conversationId));
      // Access can end between the check and the join, after the eviction already ran and found no
      // socket to remove. Look again now that we are in the room; a failed look is a refusal.
      const still = await findConversationAccess(projectId, conversationId, userId).catch((err) => {
        socket.leave(room(conversationId));
        throw err;
      });
      if (!still) socket.leave(room(conversationId));
    });
    safeOn(socket, "leave:conversation", ({ conversationId }) => {
      if (!isId(conversationId)) return;
      socket.leave(room(conversationId));
    });
    // Typing is relayed only from a socket that was let into the room.
    safeOn(socket, "typing:start", ({ conversationId }) => {
      if (!isId(conversationId) || !socket.rooms.has(room(conversationId))) return;
      socket.to(room(conversationId)).emit("typing:start", { userId: socket.data.userId, conversationId });
    });
    safeOn(socket, "typing:stop", ({ conversationId }) => {
      if (!isId(conversationId) || !socket.rooms.has(room(conversationId))) return;
      socket.to(room(conversationId)).emit("typing:stop", { userId: socket.data.userId, conversationId });
    });
  });

  return io;
}

// REST handlers call this to fan out durable events after writing to Postgres.
// No-op if the socket server isn't attached (e.g. in tests). e.g. after sending a message:
//   emitToConversation(convId, "message:created", shapedMessage)
export function emitToConversation<E extends keyof ServerToClientEvents>(
  conversationId: string,
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
) {
  ioRef?.to(room(conversationId)).emit(event, ...args);
}

// `member:left` for the room and for the person themselves (their inbox drops the conversation even when
// it is not open). One chained emit, so a socket in both rooms gets it once.
export function emitMemberLeft(projectId: string, conversationId: string, userId: string): void {
  ioRef?.to(room(conversationId)).to(userRoom(projectId, userId)).emit("member:left", { conversationId, userId });
}

// `conversation:deleted` for the room and for everyone who had access, so an inbox drops it when it is not
// open. One emit over all the rooms: a socket in several gets it once.
export function emitConversationDeleted(projectId: string, conversationId: string, memberUserIds: string[]): void {
  ioRef?.to(conversationAndInboxRooms(conversationId, projectId, memberUserIds)).emit("conversation:deleted", { conversationId });
}

// Take every one of a person's sockets out of a conversation's room, on every replica. Losing access
// in the database does not do this: a joined socket keeps receiving until it leaves.
export function evictFromConversation(projectId: string, conversationId: string, userId: string): void {
  ioRef?.in(userRoom(projectId, userId)).socketsLeave(room(conversationId));
}

// Empty a conversation's room, when it stops being open to anyone (it or its space was deleted).
export function closeConversationRoom(conversationId: string): void {
  ioRef?.in(room(conversationId)).socketsLeave(room(conversationId));
}

// REST/business code calls this to push a notification to all of a user's connected sockets.
// No-op if the socket server isn't attached (e.g. unit tests). With the Redis adapter attached,
// this crosses replicas. e.g.:
//   emitToUser(projectId, recipientId, "notification:created", shapedNotification)
export function emitToUser<E extends keyof ServerToClientEvents>(
  projectId: string,
  userId: string,
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
) {
  ioRef?.to(userRoom(projectId, userId)).emit(event, ...args);
}

// Rooms a `message:created`, a `conversation:deleted`, or the `message:updated` / `message:deleted` / `message:removed`
// of a message an inbox may show must reach: the conversation room (active thread viewers) + every member's user room (inbox-only
// observers, who never join the conversation room). socket.io unions an array of rooms, so a socket present in
// several gets exactly ONE delivery.
export function conversationAndInboxRooms(conversationId: string, projectId: string, memberUserIds: string[]): string[] {
  return [room(conversationId), ...memberUserIds.map((u) => userRoom(projectId, u))];
}

// A change to a stored message, for the room and for the inboxes of the people named (none when the message is too old to
// be in their row). Use announceMessageEdited / announceMessageHidden (lib/chat-messages.ts), which decide who that is.
// One emit over all the rooms: a socket in several gets it once.
export function emitMessageChanged<E extends "message:updated" | "message:deleted" | "message:removed">(
  conversationId: string, projectId: string, inboxUserIds: string[], event: E, ...args: Parameters<ServerToClientEvents[E]>
): void {
  ioRef?.to(conversationAndInboxRooms(conversationId, projectId, inboxUserIds)).emit(event, ...args);
}

// Fan a freshly-created message out to active viewers AND inbox observers in one emit. No-op if the
// socket server isn't attached (e.g. unit tests). With the Redis adapter attached, crosses replicas.
export function emitMessageCreated(conversationId: string, projectId: string, memberUserIds: string[], message: unknown): void {
  if (!ioRef) return;
  ioRef.to(conversationAndInboxRooms(conversationId, projectId, memberUserIds)).emit("message:created", message);
}
