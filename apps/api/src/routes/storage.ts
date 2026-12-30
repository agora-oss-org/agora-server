// /v7/:projectId/storage/*  — uploads land in Supabase Storage; rows in `files`.
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Variables } from "../http/context.js";
import { Errors } from "../http/errors.js";
import { requireAuth } from "../middleware/auth.js";
import { getDb } from "../db/index.js";
import { chatMessages, files } from "../db/schema/index.js";
import { uploadBytes, inferFileType, assertUploadSize, storedExtension } from "../lib/storage.js";
import { relocateHiddenFilesAsync } from "../lib/chat-files.js";
import { findConversationAccess } from "../lib/conversation-access.js";
import { shapeFile } from "../lib/shape.js";
import { storeImageFromUpload } from "../lib/images.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A file attached to a chat message is shown to everyone in the conversation, so only the message's
// author may attach one, not once they have deleted it, and only while they still have access. One answer for every refusal: it must not
// say whether the message exists.
async function assertCanAttachToMessage(c: any, messageId: string): Promise<void> {
  const { projectId } = c.var;
  const { userId } = c.var.auth;
  const [msg] = UUID_RE.test(messageId)
    ? await getDb().select({ conversationId: chatMessages.conversationId }).from(chatMessages)
        .where(and(eq(chatMessages.projectId, projectId), eq(chatMessages.id, messageId), eq(chatMessages.userId, userId), isNull(chatMessages.userDeletedAt))).limit(1)
    : [];
  if (msg && (await findConversationAccess(projectId, msg.conversationId, userId))) return;
  throw Errors.forbidden("storage/message-not-yours", "You can only attach files to your own message in a chat you are in");
}

/** The message may have been deleted while its file was uploading; the move that followed did not see the file. */
function moveIfHidden(projectId: string, messageId: string | null): void {
  if (messageId) relocateHiddenFilesAsync({ projectId, messageId });
}

// Pull the uploaded File + optional associations (+ the raw body for image options) out of multipart.
async function readUpload(c: any) {
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!file || typeof file === "string") throw Errors.badRequest("storage/no-file", "Expected a multipart 'file' field", "file");
  assertUploadSize(file as File);
  // A row is one stored object, and a message's file moves away when the message is hidden (lib/chat-files.ts).
  if (body["chatMessageId"] && (body["entityId"] || body["commentId"] || body["spaceId"])) {
    throw Errors.badRequest("storage/one-attachment", "A file attached to a chat message can't be attached to anything else", "chatMessageId");
  }
  if (body["chatMessageId"]) await assertCanAttachToMessage(c, String(body["chatMessageId"]));
  return {
    file: file as File,
    body,
    assoc: {
      entityId: (body["entityId"] as string) || null,
      commentId: (body["commentId"] as string) || null,
      chatMessageId: (body["chatMessageId"] as string) || null,
      spaceId: (body["spaceId"] as string) || null,
    },
  };
}

export const storageRoutes = new Hono<{ Variables: Variables }>()
  .post("/", requireAuth, async (c) => {
    const projectId = c.var.projectId;
    const { file, assoc } = await readUpload(c);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileId = randomUUID();
    const path = `${projectId}/files/${fileId}${storedExtension(file.name)}`;
    const url = await uploadBytes(path, bytes, file.type || "application/octet-stream");
    const [row] = await getDb().insert(files).values({
      id: fileId, projectId, userId: c.var.auth!.userId,
      type: inferFileType(file.type), originalPath: url, originalSize: bytes.length,
      originalMimeType: file.type || null, ...assoc,
    }).returning();
    moveIfHidden(projectId, assoc.chatMessageId);
    return c.json(shapeFile(row!), 201);
  })
  .post("/images", requireAuth, async (c) => {
    const projectId = c.var.projectId;
    const { file, body, assoc } = await readUpload(c);
    const { fileRow, imageResponse } = await storeImageFromUpload({
      projectId, userId: c.var.auth!.userId, file, optionsBody: body, assoc,
    });
    moveIfHidden(projectId, assoc.chatMessageId);
    // Image response shape (MODELS.md): fileId + original + variants + metadata + file.
    return c.json({ ...imageResponse, file: shapeFile(fileRow) }, 201);
  });
