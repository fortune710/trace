import { useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"

import { useDebounce } from "@/hooks/use-debounce"
import { recordSessionForError, trackEvent } from "@/lib/analytics"
import { ApiError, searchApi, type SearchResults } from "@/lib/api"

export const SEARCH_QUERY_MAX_LENGTH = 100
const MIN_CHARS = 2
const MAX_WORDS = 8
const DEBOUNCE_MILLISECONDS = 300
// Used when a rate-limited response does not say how long to wait.
const DEFAULT_WAIT_SECONDS = 60
// Kept in the query cache so the wait outlives the dialog.
const rateLimitKey = ["search-rate-limit"] as const

type RateLimit = { until: number; retryAfterSeconds?: number }

type UnsendableStatus = "idle" | "too-short" | "too-many-words"

export type SearchState =
  | { status: UnsendableStatus | "loading" }
  | { status: "success"; query: string; results: SearchResults }
  | { status: "rate-limited"; retryAfterSeconds?: number }
  | { status: "error"; error: Error; retry: () => void }

// The same steps the server takes before it checks a search's length.
export function normalizeSearchQuery(input: string) {
  return input.normalize("NFKC").trim().replace(/\s+/g, " ")
}

function unsendableStatus(query: string): UnsendableStatus | null {
  if (!query) {
    return "idle"
  }
  // Counted in code points, as the server counts.
  if (Array.from(query).length < MIN_CHARS) {
    return "too-short"
  }
  if (query.split(" ").length > MAX_WORDS) {
    return "too-many-words"
  }
  return null
}

export function useSearch(input: string): SearchState {
  const queryClient = useQueryClient()
  const query = normalizeSearchQuery(input)
  const sentQuery = useDebounce(query, DEBOUNCE_MILLISECONDS)

  const { data: rateLimit } = useQuery<RateLimit | null>({
    queryKey: rateLimitKey,
    queryFn: () => null,
    enabled: false,
    initialData: null,
    gcTime: Infinity,
  })

  useEffect(() => {
    if (!rateLimit) {
      return
    }
    const timeout = window.setTimeout(
      () => queryClient.setQueryData(rateLimitKey, null),
      Math.max(0, rateLimit.until - Date.now()),
    )
    return () => window.clearTimeout(timeout)
  }, [queryClient, rateLimit])

  // Runs once for each request that is really sent: never per keystroke, and
  // not for an answer from the cache.
  async function runSearch() {
    // The size of the search, never its text.
    const size = {
      query_length: Array.from(sentQuery).length,
      word_count: sentQuery.split(" ").length,
    }
    trackEvent("search_submitted", size)
    try {
      return await searchApi.search(sentQuery)
    } catch (error) {
      const response = error instanceof ApiError ? error : undefined
      trackEvent("search_request_failed", {
        status: response?.status,
        error_code: response?.code ?? "network_error",
        ...size,
      })
      recordSessionForError()
      if (error instanceof ApiError && error.status === 429) {
        const wait = error.retryAfterSeconds ?? DEFAULT_WAIT_SECONDS
        queryClient.setQueryData<RateLimit>(rateLimitKey, {
          until: Date.now() + wait * 1000,
          retryAfterSeconds: error.retryAfterSeconds,
        })
      }
      throw error
    }
  }

  // The settings below spare the user's allowance of 100 searches per 15
  // minutes, and let a lost connection show as an error instead of pausing.
  const search = useQuery({
    queryKey: ["search", sentQuery],
    queryFn: runSearch,
    enabled: !rateLimit && unsendableStatus(sentQuery) === null,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: "always",
  })

  const unsendable = unsendableStatus(query)
  if (unsendable) {
    return { status: unsendable }
  }

  // Results are only shown for exactly what is in the input, so Enter can
  // never open a result of an earlier search.
  const isCurrent = query === sentQuery
  if (isCurrent && search.data) {
    return { status: "success", query, results: search.data }
  }
  if (rateLimit) {
    return {
      status: "rate-limited",
      retryAfterSeconds: rateLimit.retryAfterSeconds,
    }
  }
  if (isCurrent && search.error && !search.isFetching) {
    return {
      status: "error",
      error: search.error,
      retry: () => void search.refetch(),
    }
  }
  return { status: "loading" }
}
