// Security tab data access: /admin/security/*. View logic is in security.ts. Nothing is kept after the
// view closes (gcTime 0): these rows hold addresses and emails.
import { useEffect, useRef } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  PaginatedResponse, SecurityActivity, SecurityDetectorStatus, SecurityEvent, SecurityFlag,
} from "@agora-server/contract";
import { ApiError, api } from "./api";
import { dismissBody, type FlagListFilters, type LedgerFilters } from "./security";

const ROOT = ["security"] as const;
const BASE = "/admin/security";
const PAGE_SIZE = 20;

/** A 4xx answer is final: asking again gets the same one. */
const retry = (failures: number, error: Error) =>
  !(error instanceof ApiError && error.status < 500) && failures < 1;

const shared = { retry, gcTime: 0, refetchOnWindowFocus: true } as const;

export function useSecurityStatus(enabled = true) {
  return useQuery({
    queryKey: [...ROOT, "status"],
    queryFn: () => api<SecurityDetectorStatus>(`${BASE}/status`),
    // Paused by TanStack while the browser tab is hidden.
    refetchInterval: 60_000,
    enabled,
    ...shared,
  });
}

/** Reads the flags again when a run finishes. The status is polled and they are not, and a row from before
 *  the newest run would read as no longer active (`flagIsActive`), with newly raised flags missing. */
export function useRefreshFlagsOnNewRun(lastFinishedAt: string | null | undefined) {
  const qc = useQueryClient();
  const seen = useRef(lastFinishedAt);
  useEffect(() => {
    // Undefined is "no status yet", when the flags are being read for the first time anyway.
    if (seen.current !== undefined && seen.current !== lastFinishedAt) {
      void qc.invalidateQueries({ queryKey: [...ROOT, "flags"] });
      void qc.invalidateQueries({ queryKey: [...ROOT, "flag"] });
    }
    seen.current = lastFinishedAt;
  }, [lastFinishedAt, qc]);
}

export function useSecurityFlags(filters: FlagListFilters) {
  return useQuery({
    queryKey: [...ROOT, "flags", filters],
    queryFn: () =>
      api<PaginatedResponse<SecurityFlag>>(`${BASE}/flags`, { query: { limit: PAGE_SIZE, ...filters } }),
    placeholderData: keepPreviousData,
    ...shared,
  });
}

export function useSecurityFlag(id: string | null) {
  return useQuery({
    queryKey: [...ROOT, "flag", id],
    queryFn: () => api<SecurityFlag>(`${BASE}/flags/${id}`),
    enabled: !!id,
    ...shared,
  });
}

export function useLedgerEvents(filters: LedgerFilters, page: number, enabled: boolean) {
  return useQuery({
    queryKey: [...ROOT, "events", filters, page],
    queryFn: () =>
      api<PaginatedResponse<SecurityEvent>>(`${BASE}/events`, { query: { ...filters, page, limit: PAGE_SIZE } }),
    placeholderData: keepPreviousData,
    enabled,
    ...shared,
  });
}

export function useLedgerActivity(filters: LedgerFilters, page: number, enabled: boolean) {
  return useQuery({
    queryKey: [...ROOT, "activity", filters, page],
    queryFn: () =>
      api<PaginatedResponse<SecurityActivity>>(`${BASE}/activity`, { query: { ...filters, page, limit: PAGE_SIZE } }),
    placeholderData: keepPreviousData,
    enabled,
    ...shared,
  });
}

/** Dismiss and note changes. Success or failure, what is on screen is read again: a 409 means another
 *  admin got there first, and a 403 means access is gone. */
export function useFlagActions(id: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ROOT });
  const dismiss = useMutation({
    mutationFn: (note: string) =>
      api<SecurityFlag>(`${BASE}/flags/${id}/dismiss`, { method: "POST", body: dismissBody(note) }),
    onSettled: refresh,
  });
  const saveNote = useMutation({
    mutationFn: (note: string | null) =>
      api<SecurityFlag>(`${BASE}/flags/${id}`, { method: "PATCH", body: { note } }),
    onSettled: refresh,
  });
  return { dismiss, saveNote };
}
