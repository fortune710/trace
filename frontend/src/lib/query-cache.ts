/**
 * Keeps the desktop app's loaded data on disk, so the next launch can show it
 * before anything has been fetched again.
 */
import {
  hashKey,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"
import { isTauri } from "@tauri-apps/api/core"

import { isGone } from "@/components/errors/request-errors"
import { desktopProjectSyncQueryKey } from "@/hooks/use-desktop-project-sync"
import { sessionQueryKey } from "@/hooks/use-session"
import type { Session } from "@/lib/api"
import {
  advanceCacheEpoch,
  currentCacheEpoch,
  queueCacheWrite,
} from "@/lib/cache-epoch"
import {
  desktopProjectDetailKey,
  desktopProjectListKey,
  desktopProjectPage,
  desktopProjectsQueryKey,
} from "@/lib/desktop-project-queries"
import { toProjectResponse, type LocalProjectStore } from "@/lib/desktop-projects"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import {
  QueryCacheDatabase,
  type CachedQuery,
  type QueryCacheStore,
} from "@/lib/query-cache-database"
import {
  isPersistableQueryKey,
  persistedQueryFamilies,
  toStoredData,
} from "@/lib/query-cache-policy"
import { holdApiRequests } from "@/lib/session-gate"

const WRITE_DELAY_MILLISECONDS = 1000
const LOAD_TIMEOUT_MILLISECONDS = 1500

export type DesktopCache = {
  /** Puts the last account's data into memory. */
  load(): Promise<void>
  /** Saves what is fetched from now on. Returns how to stop. */
  start(): () => void
  /** Whose data may be shown while the session is unconfirmed. */
  rememberedAccountId(): string | undefined
  /** A slow load can outlast the start, and find the account after it. */
  isLoading(): boolean
  /** Calls the listener when a load finishes. Returns how to stop. */
  subscribe(listener: () => void): () => void
  markProjectsSynced(accountId: string): void
  /** Whether data may be saved for this account. Not once it is signing out. */
  canStore(accountId: string): boolean
  /** Whether an empty list of stored projects means there are none. */
  hasSyncedProjects(accountId: string): boolean
  /** Removes the data from memory and disk. Rejects if the disk would not. */
  signOut(): Promise<void>
}

type Options = {
  queryClient: QueryClient
  store: QueryCacheStore
  appVersion: () => Promise<string>
  /** The stored projects, which have tables of their own. */
  projects?: () => Promise<Pick<LocalProjectStore, "list">>
  now?: () => number
}

export function createDesktopCache({
  queryClient,
  store,
  appVersion,
  projects = getLocalProjectsDatabase,
  now = Date.now,
}: Options): DesktopCache {
  const sessionHash = hashKey(sessionQueryKey)
  const pending = new Map<string, { accountId: string; entry: CachedQuery }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let version: Promise<string> | undefined
  let remembered: string | undefined
  let confirmed: string | undefined
  // The wipe under way, or the last one, unless it failed.
  let wipe: Promise<void> | undefined
  let syncedAccount: string | undefined
  let loading = false
  const listeners = new Set<() => void>()

  // The five minutes unused data is usually kept would empty pages again.
  for (const family of [...persistedQueryFamilies, desktopProjectsQueryKey]) {
    queryClient.setQueryDefaults(family, { gcTime: Infinity })
  }

  // A failed read or write of the cache is not worth raising.
  function enqueue(operation: () => Promise<unknown>) {
    return queueCacheWrite(operation).catch(() => undefined)
  }

  function appVersionOnce() {
    version ??= appVersion()
    return version
  }

  function flush() {
    timer = undefined
    const entries = [...pending.values()]
    pending.clear()
    for (const { accountId, entry } of entries) {
      enqueue(async () => store.write(accountId, entry, await appVersionOnce()))
    }
  }

  function save(query: Query) {
    if (!confirmed) return
    pending.set(query.queryHash, {
      accountId: confirmed,
      entry: {
        queryHash: query.queryHash,
        queryKey: query.queryKey,
        data: toStoredData(query.queryKey, query.state.data),
        dataUpdatedAt: query.state.dataUpdatedAt,
      },
    })
    timer ??= setTimeout(flush, WRITE_DELAY_MILLISECONDS)
  }

  function drop(query: Query) {
    pending.delete(query.queryHash)
    const accountId = confirmed ?? remembered
    if (accountId) {
      enqueue(() => store.remove(accountId, query.queryHash))
    }
    query.setState({ data: undefined, dataUpdatedAt: 0 })
  }

  function removeFromMemory() {
    queryClient.removeQueries({
      predicate: (query) => query.queryHash !== sessionHash,
    })
  }

  function wipeDisk(): Promise<void> {
    if (wipe) return wipe

    remembered = undefined
    confirmed = undefined
    syncedAccount = undefined
    pending.clear()
    clearTimeout(timer)
    timer = undefined
    advanceCacheEpoch()
    // The stored projects are going too, so the next sign-in must sync again.
    queryClient.removeQueries({ queryKey: desktopProjectSyncQueryKey })
    const current = queueCacheWrite(() => store.wipe())
    // Forgotten if it fails, so that the next call tries again.
    current.catch(() => {
      if (wipe === current) wipe = undefined
    })
    wipe = current
    return current
  }

  function confirmAccount(accountId: string) {
    const previous = confirmed ?? remembered
    if (previous && previous !== accountId) {
      void wipeDisk()
      removeFromMemory()
    }
    if (confirmed !== accountId) {
      enqueue(async () => {
        // Loading may have failed, so the disk has the last word on whose
        // data it holds.
        const stored = await store.account()
        if (stored && stored.accountId !== accountId) await store.wipe()
        await store.setAccount(accountId)
      })
    }
    confirmed = accountId
    remembered = accountId
    wipe = undefined
  }

  function onSession(session: Session | null | undefined) {
    if (session) {
      confirmAccount(session.user_id)
      return
    }
    if (session !== null) return

    // One may have run since the wipe, and would be kept as if it had worked.
    queryClient.removeQueries({ queryKey: desktopProjectSyncQueryKey })
    // Loaded data that was never confirmed leaves the screen with the disk.
    // Data fetched in this run stays behind the "session ended" dialog.
    const neverConfirmed = remembered !== undefined && confirmed === undefined
    void wipeDisk()
    if (neverConfirmed) removeFromMemory()
  }

  function onCacheEvent(event: QueryCacheNotifyEvent) {
    if (event.type !== "updated") return
    const { query, action } = event

    if (query.queryHash === sessionHash) {
      if (action.type === "success") {
        onSession(query.state.data as Session | null | undefined)
      }
      return
    }
    if (!isPersistableQueryKey(query.queryKey)) return

    if (action.type === "success") {
      // Only what the server answered. A value written by hand may be a late
      // rollback of the last account's, under a key both accounts use.
      if (!action.manual) save(query)
    } else if (action.type === "error" && isGone(action.error)) {
      drop(query)
    }
  }

  function fill(queryKey: QueryKey, data: unknown, updatedAt?: number) {
    if (queryClient.getQueryData(queryKey) !== undefined) return

    queryClient.setQueryData(queryKey, data, { updatedAt })
    // Out of date on arrival, so it is fetched again when first shown.
    void queryClient.invalidateQueries({
      queryKey,
      exact: true,
      refetchType: "none",
    })
  }

  async function readProjects(accountId: string, hasSynced: boolean) {
    const records = await (await projects()).list(accountId)
    return () => {
      // An empty store that never synced is left to load.
      if (records.length || hasSynced) {
        fill(desktopProjectListKey(accountId, 1), desktopProjectPage(records, 1))
      }
      for (const record of records) {
        const response = toProjectResponse(record)
        const apiProjectId =
          record.source.kind === "github" ? record.source.apiProjectId : null
        // Review and finding pages ask by the API's id.
        for (const id of [record.id, apiProjectId]) {
          if (id) fill(desktopProjectDetailKey(accountId, id), response)
        }
      }
    }
  }

  async function restore() {
    const epoch = currentCacheEpoch()
    // A slow read can finish after a sign-out or another account's sign-in.
    const isStale = (accountId: string) =>
      epoch !== currentCacheEpoch() ||
      (confirmed !== undefined && confirmed !== accountId)

    const account = await store.account()
    if (!account || isStale(account.accountId)) return

    const hasSynced = account.projectsSyncedAt !== null
    // Either can fail without costing the other.
    const [entries, fillProjects] = await Promise.all([
      appVersionOnce()
        .then((appVersion) =>
          store.read(account.accountId, { appVersion, now: now() }),
        )
        .catch(() => []),
      readProjects(account.accountId, hasSynced).catch(() => undefined),
    ])
    if (isStale(account.accountId)) return

    remembered = account.accountId
    if (hasSynced) syncedAccount = account.accountId
    for (const { queryKey, data, dataUpdatedAt } of entries) {
      if (isPersistableQueryKey(queryKey)) {
        fill(queryKey, data, dataUpdatedAt)
      }
    }
    fillProjects?.()
  }

  return {
    async load() {
      loading = true
      try {
        await restore()
      } finally {
        loading = false
        listeners.forEach((listener) => listener())
      }
    },

    start: () => queryClient.getQueryCache().subscribe(onCacheEvent),

    rememberedAccountId: () => remembered,

    isLoading: () => loading,

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    markProjectsSynced(accountId) {
      // The session can end while a sync is still running.
      if (accountId !== confirmed) return
      syncedAccount = accountId
      enqueue(() =>
        store.markProjectsSynced(accountId, new Date(now()).toISOString()),
      )
    },

    canStore: (accountId) => confirmed === accountId,

    hasSyncedProjects: (accountId) => syncedAccount === accountId,

    async signOut() {
      const done = wipeDisk()
      removeFromMemory()
      await done
    },
  }
}

/** Saves and loads, without letting a slow or broken disk hold up the app. */
export async function startDesktopCache(
  cache: DesktopCache,
  timeoutMilliseconds = LOAD_TIMEOUT_MILLISECONDS,
): Promise<void> {
  cache.start()
  await Promise.race([
    cache.load().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMilliseconds)),
  ])
}

async function nativeAppVersion() {
  const { getVersion } = await import("@tauri-apps/api/app")
  return getVersion()
}

/** The desktop app's cache, started. The web build has none. */
export async function prepareDesktopCache(
  queryClient: QueryClient,
  {
    isDesktop = isTauri(),
    createStore = (): QueryCacheStore => new QueryCacheDatabase(),
  } = {},
): Promise<DesktopCache | null> {
  if (!isDesktop) return null

  // Cached pages render before the session is checked, which lets these go.
  holdApiRequests()
  const cache = createDesktopCache({
    queryClient,
    store: createStore(),
    appVersion: nativeAppVersion,
  })
  await startDesktopCache(cache)
  return cache
}
