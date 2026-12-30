// Data access for the services/scorer service (LLM moderation). Reuses the shared api() client with
// a base override (MODERATOR_BASE) so the operator's Bearer token + single-flight refresh come along
// for free. Endpoints mirror the moderator's /v7/:projectId/moderation/* routes.
import type { Entity, Comment, ModerationAnalysis, PaginatedResponse, ReportTargetType } from "@agora-server/contract";
import { api } from "./api";
import { MODERATOR_BASE } from "../config";

export const aiQueueKey = (page: number) => ["ai-queue", page] as const;
export const aiAnalysisKey = (targetType: string, targetId: string) => ["ai-analysis", targetType, targetId] as const;

// Aggregate moderation metrics for the dashboard (GET /moderation/stats, operator-only): how many
// moderations the service created (by verdict), how many it auto-removed, and total LLM token usage.
export interface ModerationStats {
  total: number;
  blocks: number;
  reviews: number;
  allows: number;
  autoBlocks: number; // auto-removed (auto_actioned) count
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export const moderationStatsKey = ["moderator", "stats"] as const;

/** Aggregate moderation metrics for the project. Operator-only; needs the moderator reachable. */
export function getModeratorStats() {
  return api<ModerationStats>(`/moderation/stats`, { base: MODERATOR_BASE });
}

// The moderator's running configuration (GET /moderation/config, operator-only). The `defaults` block
// is the service's env config — what a project inherits unless it overrides it (projects.moderator_
// config). The admin uses these to show the *effective* value behind each Moderator setting.
export interface ModeratorRunningConfig {
  service: string;
  node: string;
  pid: number;
  uptimeSeconds: number;
  startedAt: string;
  config: {
    port: number;
    corsOrigin: string;
    database: { host: string; database: string | null } | null;
    accessTokenSecretSet: boolean;
    writeBack: { apiBaseUrl: string | null; serviceSecretSet: boolean; enabled: boolean };
    defaults: {
      blockAutoActionThreshold: number;
      reviewAutoActionThreshold: number;
      grayzoneLow: number;
      grayzoneHigh: number;
      coParticipates: { lookbackDays: number; maxParticipants: number; maxWeight: number };
      llm: {
        provider: "openai" | "anthropic";
        baseUrl: string | null;
        model: string;
        maxTokens: number;
        apiKeySet: boolean;
        enabled: boolean;
      };
    };
    deployment?: {
      listenDatabaseUrlSet: boolean;
      anthropicApiKeySet: boolean;
      toxicityUrl: string;
      relationshipUrl: string;
      queue: string;
      pollIntervalMs: number;
      visibilityTimeoutS: number;
      neo4j: { uriSet: boolean; authSet: boolean; database: string; enabled: boolean };
    };
  };
}

export const moderatorRunningConfigKey = ["moderator", "running-config"] as const;

/** The moderator service's running config (env defaults + write-back wiring). Operator-only. */
export function getModeratorRunningConfig() {
  return api<ModeratorRunningConfig>(`/moderation/config`, { base: MODERATOR_BASE });
}

/** The AI-flag queue: unresolved block/review verdicts awaiting human disposition. */
export function listAiQueue(page: number) {
  return api<PaginatedResponse<ModerationAnalysis>>(`/moderation/queue`, { base: MODERATOR_BASE, query: { page } });
}

/** Latest stored analysis for one piece of content (shown in the ReviewDialog AI panel). */
export function getAnalysis(targetType: ReportTargetType, targetId: string) {
  return api<{ analysis: ModerationAnalysis | null }>(`/moderation/analysis`, {
    base: MODERATOR_BASE,
    query: { targetType, targetId },
  }).then((r) => r.analysis);
}

/** On-demand (re)assessment. We send the text the admin already has loaded for the target. */
export function analyzeTarget(input: {
  targetType: ReportTargetType;
  targetId: string;
  spaceId?: string | null;
  text: string;
  context?: string;
}) {
  return api<ModerationAnalysis>(`/moderation/analyze`, { base: MODERATOR_BASE, method: "POST", body: input });
}

/** Dismiss an AI flag: clear it from the queue without touching the content. */
export function dismissAnalysis(id: string) {
  return api<ModerationAnalysis>(`/moderation/${id}/resolve`, { base: MODERATOR_BASE, method: "POST" });
}

/** Confirm an AI flag: remove the content (write-back to the API) and clear it from the queue.
 *  An optional human `reason` overrides the AI's stored reason on the removal. */
export function removeFlagged(id: string, reason?: string) {
  return api<ModerationAnalysis>(`/moderation/${id}/remove`, {
    base: MODERATOR_BASE,
    method: "POST",
    ...(reason ? { body: { reason } } : {}),
  });
}

// Extract the moderatable text from a loaded target, mirroring the moderator's webhook extractor so
// an on-demand re-analysis matches what the automated path would have judged.
export function targetText(targetType: ReportTargetType, target: Entity | Comment | { content: string | null } | null): string {
  if (!target) return "";
  if (targetType === "entity") {
    const e = target as Entity;
    return [e.title, e.content].filter(Boolean).join("\n\n").trim();
  }
  return ((target as Comment).content ?? "").toString().trim();
}
