// API response-model interfaces (return shapes; see docs/MODELS.md).
// Pure types — no hono/drizzle/runtime dependency.
import type { ReactionCounts, ReactionType } from "./reactions.js";

export interface User {
  id: string;
  projectId: string;
  foreignId: string | null;
  role: "admin" | "moderator" | "visitor";
  name: string | null;
  username: string | null;
  avatar: string | null;
  avatarFileId: string | null;
  bannerFileId: string | null;
  bio: string | null;
  birthdate: string | null;
  location: unknown | null;
  metadata: Record<string, unknown>;
  reputation: number;
  spaceReputation?: number; // space-scoped reputation, attached when the SDK requests it (v7.8.2 #6)
  createdAt: string;
}

// The resolved space-reputation request directive (from spaceReputationId/spaceReputationDescendants).
// null (not represented here) means "no enrichment"; the mode discriminates global vs a specific space.
export type SpaceReputationDirective =
  | { mode: "global" }
  | { mode: "space"; spaceId: string; includeDescendants: boolean };

export interface Entity {
  id: string;
  foreignId: string | null;
  shortId: string;
  projectId: string;
  sourceId: string | null;
  spaceId: string | null;
  space?: unknown;
  userId: string | null;
  user?: User | null;
  title: string | null;
  content: string | null;
  mentions: unknown[];
  attachments: unknown[];
  files?: unknown[]; // system-managed file associations (images/files); populated on create + fetch
  keywords: string[];
  upvotes: string[];
  downvotes: string[];
  reactionCounts: ReactionCounts;
  userReaction: ReactionType | null;
  repliesCount: number;
  views: number;
  score: number;
  scoreUpdatedAt: string;
  location: unknown | null;
  metadata: Record<string, unknown>;
  isSaved?: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  isDraft: boolean;
  /** Internet-visibility flag: true ⇒ readable anonymously via the /public/* surface (Agora extension). */
  public: boolean;
  moderationStatus: string | null;
  moderatedAt: string | null;
  moderatedById: string | null;
  moderatedByType: string | null;
  moderationReason: string | null;
}

export interface Comment {
  id: string;
  projectId: string;
  foreignId: string | null;
  entityId: string;
  userId: string | null;
  user?: User | null;
  parentId: string | null;
  parentComment?: Comment | null;
  content: string | null;
  gif: unknown | null;
  mentions: unknown[];
  upvotes: string[];
  downvotes: string[];
  reactionCounts: ReactionCounts;
  userReaction: ReactionType | null;
  repliesCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  userDeletedAt: string | null;
  moderationStatus: string | null;
  moderatedAt: string | null;
  moderatedById: string | null;
  moderatedByType: string | null;
  moderationReason: string | null;
}

export interface AuthUser extends User {
  email: string | null;
  isVerified: boolean;
  isActive: boolean;
  lastActive: string;
  updatedAt: string;
  suspensions: { reason: string | null; startDate: string; endDate: string | null }[];
  authMethods: string[];
  // Agora extension: true when this identity is a deployment operator (env allowlist). Grants the
  // admin app a project-wide god-view (all spaces/content/reports) instead of space-scoped authority.
  isOperator: boolean;
  isProjectOwner: boolean; // per-project owner (DB grant) — within-project god
  isProjectAdmin: boolean; // per-project admin (DB grant) — within-project moderation/config
  // Agora extension: true when this identity holds a steward grant (DB-backed, operator-granted) —
  // a trust tier between member and operator that gates the admin Steward (conflict-resolution) tab.
  isSteward: boolean;
  // Agora extension: true for a settings-read-only login (env allowlist), which is refused settings saves,
  // role grants and the signal ledger. Lets a client hide those screens; the server enforces regardless.
  settingsReadonly: boolean;
}

// ─── reports / moderation ──────────────────────────────────────────────────
export type ReportTargetType = "entity" | "comment" | "message";

// A user-filed report (shapeReport). Resolved when `resolvedAt` is set. `spaceId` scopes it to a
// space (the moderation + resolution endpoints are space-scoped); null = project-level report.
// Lightweight user reference for moderation list/detail views (poster + flagger names + reputation).
export interface UserSummary {
  id: string;
  username: string | null;
  name: string | null;
  reputation: number;
}

export interface Report {
  id: string;
  projectId: string;
  reporterId: string | null;
  targetType: ReportTargetType;
  targetId: string;
  spaceId: string | null;
  reason: string;
  details: string | null;
  resolvedAt: string | null;
  resolvedById: string | null;
  createdAt: string;
  // Resolved display names (populated by the moderation list/detail endpoints; absent elsewhere).
  author?: UserSummary | null;   // the poster (content author)
  reporter?: UserSummary | null; // the flagger (who filed the report)
}

export type ReportStatus = "pending" | "on-hold" | "escalated" | "dismissed" | "actioned";

export interface ReportUserReport {
  id: string;
  userId: string | null; // null once the reporter's account is gone
  reason: string;
  details: string | null;
  createdAt: string;
  // The message as it was when this person reported it. Null for entities and comments.
  snapshot: ReportSnapshot | null;
}

// A file of a reported chat message. It has no address: GET /reports/:reportId/files/:id gives its bytes, to
// whoever may see the report.
export interface ReportedFile {
  id: string;
  type: string; // image | video | document | other
  mimeType: string | null;
  size: number; // bytes
  width: number | null; // images only
  height: number | null;
}

export interface ReportSnapshot {
  content: string | null;
  gif: unknown;
  takenAt: string;
}

// What became of a reported message. `content` / `gif` are its words now (an author's delete keeps them),
// null when it is gone. `deleted` may predate the report: a deleted message can still be reported.
export interface ReportTargetState {
  edited: boolean;
  deleted: boolean; // by its author
  removed: boolean; // by a moderator
  gone: boolean; // the message no longer exists; only the snapshot is left
  content: string | null;
  gif: unknown;
}

// An item of GET /reports/moderated: everything people reported about one target that was still open
// together, or was handled together. Extends Report (its first report) for clients of the older shape.
// Only for those handling reports: `userReports` names the reporters.
export interface ModeratedReport extends Report {
  reporterCount: number;
  userReports: ReportUserReport[];
  status: ReportStatus;
  actionTaken: string | null;
  // The reported message, even when its author has deleted it, with `content` and `gif` as they were when
  // first reported. Null for entities and comments, which have their own reads, and when it is gone.
  target: Record<string, unknown> | null;
  targetState: ReportTargetState | null; // null for entities and comments
  files: ReportedFile[]; // the reported message's, also when it was deleted or removed; [] otherwise, and for a settings-read-only login
  snapshot: ReportSnapshot | null; // the first report's; later reporters' are in `userReports`
  space: Record<string, unknown> | null;
  updatedAt: string;
  deletedAt: string | null;
}

// Auth identity attached to a request (set by middleware, returned in some payloads).
export interface AuthContext {
  userId: string; // Agora profile id
  projectId: string | null; // project the token was minted for (`pid` claim; null on pre-pid tokens)
  role: "admin" | "moderator" | "visitor";
  isOperator: boolean; // deployment operator (env allowlist) — project-wide moderation/admin
  isProjectOwner: boolean; // per-project owner (DB grant) — within-project god
  isProjectAdmin: boolean; // per-project admin (DB grant) — within-project moderation/config
  isSteward: boolean; // conflict-resolution steward (DB grant) — gates the Steward routes/tab
  // Agora extension: true when this identity is a settings-read-only principal (env allowlist,
  // OPERATOR_RO_EMAILS) — blocked from settings saves, role grants/revokes, signal-ledger reads and reported messages' files (the demo login).
  settingsReadonly: boolean;
}

// ─── automated moderation (services/scorer) ───────────────────────────────
// The LLM's structured judgement of a piece of content. "allow" = clean; "block" = clearly
// violates policy; "review" = uncertain, route to a human. `confidence` is 0..1.
export type ModerationVerdict = "allow" | "block" | "review";

// One stored LLM assessment (shapeModerationAnalysis). The moderator service persists one row per
// assessment; the admin app reads these to triage the AI-flag queue and surface reasoning in review.
export interface ModerationAnalysis {
  id: string;
  projectId: string;
  targetType: ReportTargetType; // entity | comment | message
  targetId: string;
  spaceId: string | null;
  verdict: ModerationVerdict;
  categories: string[]; // policy categories matched, e.g. ["harassment","spam"]
  confidence: number; // 0..1
  reason: string; // short LLM rationale
  model: string; // provider/model that produced it, e.g. "openai:gpt-4o-mini"
  autoActioned: boolean; // true when the moderator wrote the removal back to the API itself
  // Raw classifier signals recorded with the assessment (see docs/SCORER.md). Optional + nullable:
  // null/absent on rows recorded before the columns existed (or by an older scorer process).
  toxicityScore?: number | null; // P(toxic) from the toxicity RoBERTa, 0..1
  relationshipScore?: number | null; // signed sentiment P(positive)−P(negative), −1..1
  humanResolvedAt: string | null; // set once a human dispositions it (clears it from the queue)
  createdAt: string;
  author?: UserSummary | null; // the poster (content author); populated by the AI-flag queue
}
