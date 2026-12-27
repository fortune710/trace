import { vi } from "vitest"

import type {
  CacheAccount,
  CachedQuery,
  QueryCacheStore,
} from "@/lib/query-cache-database"

/** The store in memory, with every method observable. */
export function fakeQueryCacheStore(
  accountId?: string,
  entries: CachedQuery[] = [],
) {
  let account: CacheAccount | null = accountId
    ? { accountId, projectsSyncedAt: null }
    : null
  const rows = new Map<string, Map<string, CachedQuery>>()
  const rowsFor = (id: string) => {
    const existing = rows.get(id) ?? new Map<string, CachedQuery>()
    rows.set(id, existing)
    return existing
  }
  if (accountId) {
    for (const entry of entries) rowsFor(accountId).set(entry.queryHash, entry)
  }

  return {
    rows: (id: string) => [...rowsFor(id).values()],
    add: (id: string, entry: CachedQuery) => {
      rowsFor(id).set(entry.queryHash, entry)
    },
    account: vi.fn<QueryCacheStore["account"]>(async () => account),
    setAccount: vi.fn<QueryCacheStore["setAccount"]>(async (id) => {
      account = {
        accountId: id,
        projectsSyncedAt:
          account?.accountId === id ? account.projectsSyncedAt : null,
      }
    }),
    markProjectsSynced: vi.fn<QueryCacheStore["markProjectsSynced"]>(
      async (id, syncedAt) => {
        if (account?.accountId === id) account.projectsSyncedAt = syncedAt
      },
    ),
    read: vi.fn<QueryCacheStore["read"]>(async (id) => [
      ...rowsFor(id).values(),
    ]),
    write: vi.fn<QueryCacheStore["write"]>(async (id, entry) => {
      rowsFor(id).set(entry.queryHash, entry)
    }),
    remove: vi.fn<QueryCacheStore["remove"]>(async (id, queryHash) => {
      rowsFor(id).delete(queryHash)
    }),
    wipe: vi.fn<QueryCacheStore["wipe"]>(async () => {
      account = null
      rows.clear()
    }),
  }
}
