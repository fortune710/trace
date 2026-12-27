/**
 * What the desktop app may keep on disk. Anything not listed here stays in
 * memory, so a new query is never written by accident.
 */
import type { QueryKey } from "@tanstack/react-query"

export const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
export const CACHE_MAX_ROWS = 500
export const CACHE_MAX_ENTRY_CHARACTERS = 1_000_000

/** Every saved key starts with one of these. */
export const persistedQueryFamilies: QueryKey[] = [
  ["reviews"],
  ["findings"],
  ["agents"],
  ["notifications"],
  ["issue-tracking"],
]

type Matcher = (key: readonly unknown[]) => boolean

const isId = (value: unknown) => typeof value === "string" && value.length > 0

// Lengths are exact: a remediation prompt's key starts like its list's key.
const matchers: Record<string, Matcher> = {
  reviews: (key) =>
    (key.length === 2 && isId(key[1]) && key[1] !== "project") ||
    (key.length === 4 && key[1] === "project" && isId(key[2])),
  findings: (key) =>
    (key.length === 3 &&
      (key[1] === "detail" || key[1] === "remediation") &&
      isId(key[2])) ||
    (key.length === 6 && key[1] === "review" && isId(key[2])),
  agents: (key) =>
    (key.length === 4 && typeof key[1] === "number" && key[3] === "all") ||
    (key.length === 3 && key[1] === "detail" && isId(key[2])) ||
    (key.length === 2 && (key[1] === "review-enabled" || key[1] === "catalog")),
  notifications: (key) => key.length === 2 && typeof key[1] === "number",
  "issue-tracking": (key) =>
    key.length === 3 &&
    (key[1] === "finding" || key[1] === "project") &&
    isId(key[2]),
}

export function isPersistableQueryKey(queryKey: QueryKey): boolean {
  const family = queryKey[0]
  return typeof family === "string" && Object.hasOwn(matchers, family)
    ? matchers[family](queryKey)
    : false
}

/** Older notification pages are fetched again when asked for. */
export function toStoredData(queryKey: QueryKey, data: unknown): unknown {
  if (queryKey[0] !== "notifications") return data

  const { pages, pageParams } = data as {
    pages: unknown[]
    pageParams: unknown[]
  }
  return { pages: pages.slice(0, 1), pageParams: pageParams.slice(0, 1) }
}
