"use client";

import { useQuery } from "@tanstack/react-query";
import type { ActivityLogRow } from "@delta/shared";
import { api, type QueryParams } from "@/lib/api";

export const ACTIVITY_LOG_KEY = ["activity-log"] as const;

const gone = (err: unknown) => err instanceof Error && "status" in err && (err as { status: number }).status === 404;

/** The Logs page: every change made in finance, newest first. */
export function useActivityLogs(params: QueryParams) {
  return useQuery({
    queryKey: [...ACTIVITY_LOG_KEY, "list", params],
    queryFn: () => api.getList<ActivityLogRow>("activity-logs", params),
    placeholderData: (prev) => prev,
    // An older API has no log yet: asking again will not change that.
    retry: (count, err) => !gone(err) && count < 2,
  });
}

/** Everyone with a line in the log, for the "By" filter. */
export function useActivityLogPeople() {
  return useQuery({
    queryKey: [...ACTIVITY_LOG_KEY, "people"],
    queryFn: () => api.get<{ id: string; name: string }[]>("activity-logs/people"),
    staleTime: 60_000,
    retry: (count, err) => !gone(err) && count < 2,
  });
}
