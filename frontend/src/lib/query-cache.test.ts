// @vitest-environment jsdom
import {
  hashKey,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query"
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  useAgent,
  useAgentModelCatalog,
  useAgents,
} from "@/hooks/use-agents"
import {
  useFinding,
  useFindingRemediations,
  useReviewFindings,
} from "@/hooks/use-findings"
import {
  useFindingIssueLinks,
  useProjectIssueTracking,
} from "@/hooks/use-issue-tracking"
import { useNotifications } from "@/hooks/use-notifications"
import { useProjectReviews, useReview } from "@/hooks/use-reviews"
import { sessionQueryKey } from "@/hooks/use-session"
import {
  agentsApi,
  ApiError,
  findingsApi,
  notificationsApi,
  projectsApi,
  remediationsApi,
  reviewsApi,
} from "@/lib/api"
import {
  createDesktopCache,
  prepareDesktopCache,
  startDesktopCache,
} from "@/lib/query-cache"
import type { DesktopProjectRecord } from "@/lib/desktop-projects"
import type { CachedQuery } from "@/lib/query-cache-database"
import { apiRequestsReleased, releaseApiRequests } from "@/lib/session-gate"
import { fakeQueryCacheStore } from "@/test/fake-query-cache-store"

const loadedAt = 1_000

function cached(queryKey: QueryKey, data: unknown): CachedQuery {
  return {
    queryHash: hashKey(queryKey),
    queryKey,
    data,
    dataUpdatedAt: loadedAt,
  }
}

function setUp(
  store = fakeQueryCacheStore(),
  projects: DesktopProjectRecord[] = [],
) {
  const queryClient = new QueryClient()
  const cache = createDesktopCache({
    queryClient,
    store,
    appVersion: async () => "1.0.0",
    projects: async () => ({ list: async () => projects }),
  })
  return { queryClient, store, cache }
}

function signIn(queryClient: QueryClient, userId: string | null) {
  queryClient.setQueryData(
    sessionQueryKey,
    userId ? { user_id: userId } : null,
  )
}

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
}

const never = () => new Promise<never>(() => undefined)

function fetched(queryClient: QueryClient, queryKey: QueryKey, data: unknown) {
  return queryClient.fetchQuery({ queryKey, queryFn: async () => data })
}

const page = { items: [{ id: "item-a" }], next_offset: null }

const screens: Array<{
  name: string
  queryKey: QueryKey
  data: unknown
  useScreen: () => { data: unknown; isLoading: boolean }
}> = [
  {
    name: "a project's reviews",
    queryKey: ["reviews", "project", "project-a", 1],
    data: page,
    useScreen: () => useProjectReviews("project-a", 1),
  },
  {
    name: "a review",
    queryKey: ["reviews", "review-a"],
    data: { id: "review-a", status: "completed" },
    useScreen: () => useReview("review-a"),
  },
  {
    name: "a finding list",
    queryKey: [
      "findings",
      "review",
      "review-a",
      1,
      { excludeStatus: "dismissed" },
      false,
    ],
    data: page,
    useScreen: () =>
      useReviewFindings("review-a", 1, { excludeStatus: "dismissed" }),
  },
  {
    name: "a finding",
    queryKey: ["findings", "detail", "finding-a"],
    data: { id: "finding-a" },
    useScreen: () => useFinding("finding-a"),
  },
  {
    name: "remediations",
    queryKey: ["findings", "remediation", "finding-a"],
    data: [],
    useScreen: () => useFindingRemediations("finding-a"),
  },
  {
    name: "the agent list",
    queryKey: ["agents", 1, 9, "all"],
    data: page,
    useScreen: () => useAgents(1),
  },
  {
    name: "an agent",
    queryKey: ["agents", "detail", "agent-a"],
    data: { id: "agent-a" },
    useScreen: () => useAgent("agent-a"),
  },
  {
    name: "notifications",
    queryKey: ["notifications", 20],
    data: {
      pages: [{ items: [], unread_count: 0, next_offset: null }],
      pageParams: [1],
    },
    useScreen: () => useNotifications(),
  },
  {
    name: "issue links",
    queryKey: ["issue-tracking", "finding", "finding-a"],
    data: [],
    useScreen: () => useFindingIssueLinks("finding-a"),
  },
  {
    name: "a project's issue destination",
    queryKey: ["issue-tracking", "project", "project-a"],
    data: { connected_projects: [] },
    useScreen: () => useProjectIssueTracking("project-a"),
  },
]

beforeEach(() => {
  // Nothing answers, so whatever a screen shows came from the disk.
  vi.spyOn(reviewsApi, "list").mockImplementation(never)
  vi.spyOn(reviewsApi, "get").mockImplementation(never)
  vi.spyOn(findingsApi, "list").mockImplementation(never)
  vi.spyOn(findingsApi, "get").mockImplementation(never)
  vi.spyOn(findingsApi, "listIssueLinks").mockImplementation(never)
  vi.spyOn(remediationsApi, "listForFinding").mockImplementation(never)
  vi.spyOn(projectsApi, "issueTracking").mockImplementation(never)
  vi.spyOn(agentsApi, "list").mockImplementation(never)
  vi.spyOn(agentsApi, "get").mockImplementation(never)
  vi.spyOn(agentsApi, "catalog").mockImplementation(never)
  vi.spyOn(notificationsApi, "list").mockImplementation(never)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("loading the cache on launch", () => {
  it("keeps the time each entry was loaded and marks it out of date", async () => {
    const key = ["reviews", "review-a"]
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [cached(key, { id: "review-a" })]),
    )

    await cache.load()

    expect(queryClient.getQueryState(key)).toMatchObject({
      data: { id: "review-a" },
      dataUpdatedAt: loadedAt,
      isInvalidated: true,
    })
    expect(cache.rememberedAccountId()).toBe("account-a")
  })

  it.each(screens)(
    "shows $name on the first render, without a loading state",
    async ({ queryKey, data, useScreen }) => {
      const { queryClient, cache } = setUp(
        fakeQueryCacheStore("account-a", [cached(queryKey, data)]),
      )
      await cache.load()

      const renders: Array<{ data: unknown; isLoading: boolean }> = []
      renderHook(
        () => {
          const result = useScreen()
          renders.push({ data: result.data, isLoading: result.isLoading })
        },
        { wrapper: wrapperFor(queryClient) },
      )

      expect(renders[0]).toEqual({ data, isLoading: false })
    },
  )

  it("fetches loaded entries again, even one that is never refetched otherwise", async () => {
    const stored = { providers: ["stored"] }
    const fresh = { providers: ["fresh"] }
    vi.spyOn(agentsApi, "catalog").mockResolvedValue(fresh as never)
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [
        cached(["agents", "catalog"], stored),
      ]),
    )
    await cache.load()

    const { result } = renderHook(() => useAgentModelCatalog(), {
      wrapper: wrapperFor(queryClient),
    })

    expect(result.current.data).toEqual(stored)
    await waitFor(() => expect(result.current.data).toEqual(fresh))
  })

  it("leaves loaded data in place when fetching it again fails", async () => {
    vi.spyOn(reviewsApi, "get").mockRejectedValue(new TypeError("offline"))
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [
        cached(["reviews", "review-a"], { id: "review-a" }),
      ]),
    )
    await cache.load()

    const { result } = renderHook(() => useReview("review-a"), {
      wrapper: wrapperFor(queryClient),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toEqual({ id: "review-a" })
  })

  it("keeps loaded data while no page is using it", async () => {
    vi.useFakeTimers()
    const key = ["reviews", "review-a"]
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [cached(key, { id: "review-a" })]),
    )
    await cache.load()

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)

    expect(queryClient.getQueryData(key)).toEqual({ id: "review-a" })
  })

  it("loads nothing when no account is remembered", async () => {
    const { queryClient, store, cache } = setUp()

    await cache.load()

    expect(store.read).not.toHaveBeenCalled()
    expect(queryClient.getQueryCache().getAll()).toEqual([])
  })

  it("never loads another account's entries", async () => {
    const store = fakeQueryCacheStore("account-a")
    store.add("account-b", cached(["reviews", "theirs"], { id: "theirs" }))
    const { queryClient, cache } = setUp(store)

    await cache.load()

    expect(queryClient.getQueryData(["reviews", "theirs"])).toBeUndefined()
  })

  it("ignores a stored entry that should never have been saved", async () => {
    const key = ["findings", "remediation", "remediation-a", "prompt"]
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [cached(key, { prompt_text: "p" })]),
    )

    await cache.load()

    expect(queryClient.getQueryData(key)).toBeUndefined()
  })

  it("does not replace data fetched while it was still reading", async () => {
    const key = ["reviews", "review-a"]
    const { queryClient, cache } = setUp(
      fakeQueryCacheStore("account-a", [cached(key, { id: "stored" })]),
    )
    queryClient.setQueryData(key, { id: "fetched" })

    await cache.load()

    expect(queryClient.getQueryData(key)).toEqual({ id: "fetched" })
  })
})

describe("loading stored projects on launch", () => {
  const record: DesktopProjectRecord = {
    id: "api:account-a:p1",
    accountId: "account-a",
    persistence: "api_cache",
    name: "Stored",
    category: "productivity",
    source: {
      kind: "github",
      apiProjectId: "p1",
      repositoryOwner: null,
      repositoryName: null,
      branchName: null,
      currentRevision: null,
    },
    createdAt: "2026-10-16T00:00:00Z",
    updatedAt: "2026-10-16T00:00:00Z",
    apiLastFetchedAt: null,
    apiCacheStatus: "fresh",
  }

  it("has the first page and each project, by either id, before any page asks", async () => {
    const { queryClient, cache } = setUp(fakeQueryCacheStore("account-a"), [
      record,
    ])

    await cache.load()

    expect(
      queryClient.getQueryData(["projects", "desktop", "account-a", 1, 9]),
    ).toMatchObject({ items: [{ name: "Stored" }], next_offset: null })
    for (const id of [record.id, "p1"]) {
      expect(
        queryClient.getQueryData([
          "projects",
          "desktop",
          "detail",
          "account-a",
          id,
        ]),
      ).toMatchObject({ name: "Stored" })
    }
  })

  it("leaves an empty list to load when the projects never synced", async () => {
    const { queryClient, cache } = setUp(fakeQueryCacheStore("account-a"))

    await cache.load()

    expect(
      queryClient.getQueryData(["projects", "desktop", "account-a", 1, 9]),
    ).toBeUndefined()
    expect(cache.hasSyncedProjects("account-a")).toBe(false)
  })

  it("remembers that the projects have synced", async () => {
    const store = fakeQueryCacheStore("account-a")
    const first = setUp(store)
    await first.cache.load()
    first.cache.start()
    signIn(first.queryClient, "account-a")

    first.cache.markProjectsSynced("account-a")
    await vi.waitFor(() => expect(store.markProjectsSynced).toHaveBeenCalled())
    const next = setUp(store)
    await next.cache.load()

    expect(next.cache.hasSyncedProjects("account-a")).toBe(true)
    expect(
      next.queryClient.getQueryData(["projects", "desktop", "account-a", 1, 9]),
    ).toEqual({ items: [], next_offset: null })
  })

  it("still loads the rest when the projects cannot be read", async () => {
    const queryClient = new QueryClient()
    const cache = createDesktopCache({
      queryClient,
      store: fakeQueryCacheStore("account-a", [
        cached(["reviews", "review-a"], { id: "review-a" }),
      ]),
      appVersion: async () => "1.0.0",
      projects: () => Promise.reject(new Error("locked")),
    })

    await cache.load()

    expect(queryClient.getQueryData(["reviews", "review-a"])).toBeDefined()
  })
})

describe("starting up", () => {
  it("stops waiting for a store that does not answer", async () => {
    vi.useFakeTimers()
    const store = fakeQueryCacheStore("account-a")
    store.account.mockImplementation(never)
    const { cache } = setUp(store)
    const started = vi.fn()

    void startDesktopCache(cache, 1500).then(started)
    await vi.advanceTimersByTimeAsync(1500)

    expect(started).toHaveBeenCalled()
  })

  it("starts without the cache when the store fails", async () => {
    const store = fakeQueryCacheStore("account-a")
    store.account.mockRejectedValue(new Error("no such table"))
    const { cache } = setUp(store)

    await expect(startDesktopCache(cache)).resolves.toBeUndefined()
    expect(cache.rememberedAccountId()).toBeUndefined()
  })

  it("holds API requests from before the first render on the desktop", async () => {
    await prepareDesktopCache(new QueryClient(), {
      isDesktop: true,
      createStore: () => fakeQueryCacheStore("account-a"),
    })

    expect(apiRequestsReleased()).toBeDefined()
    releaseApiRequests()
  })

  it("never opens a store or holds requests on the web", async () => {
    const createStore = vi.fn()

    await expect(
      prepareDesktopCache(new QueryClient(), {
        isDesktop: false,
        createStore,
      }),
    ).resolves.toBeNull()
    expect(createStore).not.toHaveBeenCalled()
    expect(apiRequestsReleased()).toBeUndefined()
  })
})

describe("a load that outlasts the start", () => {
  it("tells its readers when it finds an account, and when it is done", async () => {
    const { cache } = setUp(fakeQueryCacheStore("account-a"))
    const seen: Array<[string | undefined, boolean]> = []
    cache.subscribe(() =>
      seen.push([cache.rememberedAccountId(), cache.isLoading()]),
    )

    const loading = cache.load()
    expect(cache.isLoading()).toBe(true)
    await loading

    expect(seen.at(-1)).toEqual(["account-a", false])
  })

  it("is done loading when the store fails", async () => {
    const store = fakeQueryCacheStore("account-a")
    store.account.mockRejectedValue(new Error("unreadable"))
    const { cache } = setUp(store)

    await cache.load().catch(() => undefined)

    expect(cache.isLoading()).toBe(false)
  })
})

describe("saving what was fetched", () => {
  const key = ["reviews", "review-a"]
  const hash = hashKey(key)

  async function signedIn() {
    vi.useFakeTimers()
    const context = setUp()
    context.cache.start()
    signIn(context.queryClient, "account-a")
    return context
  }

  const writes = () => vi.advanceTimersByTimeAsync(2_000)

  it("saves a successful fetch for the confirmed account", async () => {
    const { queryClient, store } = await signedIn()

    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: async () => ({ id: "review-a" }),
    })
    await writes()

    expect(store.setAccount).toHaveBeenCalledWith("account-a")
    expect(store.rows("account-a")).toMatchObject([
      { queryHash: hash, data: { id: "review-a" } },
    ])
  })

  it("saves what the server answered, not what was written by hand", async () => {
    const { queryClient, store } = await signedIn()
    await fetched(queryClient, key, { status: "answered" })

    queryClient.setQueryData(key, { status: "optimistic" })
    await writes()

    expect(store.rows("account-a")[0].data).toEqual({ status: "answered" })
  })

  it("does not save a rollback that lands after another account signed in", async () => {
    const { queryClient, store } = await signedIn()
    signIn(queryClient, "account-b")

    // The last account's change failed late and put its snapshot back.
    queryClient.setQueryData(key, { owner: "account-a" })
    await writes()

    expect(store.rows("account-b")).toEqual([])
  })

  it("saves nothing before an account is confirmed", async () => {
    vi.useFakeTimers()
    const { queryClient, store, cache } = setUp()
    cache.start()

    await fetched(queryClient, key, { id: "review-a" })
    await writes()

    expect(store.write).not.toHaveBeenCalled()
  })

  it("saves nothing that is not on the list", async () => {
    const { queryClient, store } = await signedIn()

    await fetched(queryClient, ["search", "payroll"], { results: [] })
    await writes()

    expect(store.write).not.toHaveBeenCalled()
  })

  it("writes repeated updates once", async () => {
    const { queryClient, store } = await signedIn()

    for (const progress of [1, 2, 3]) {
      await fetched(queryClient, key, { progress })
      await vi.advanceTimersByTimeAsync(100)
    }
    await writes()

    expect(store.write).toHaveBeenCalledTimes(1)
    expect(store.rows("account-a")[0].data).toEqual({ progress: 3 })
  })

  it("keeps the saved row when memory lets the query go", async () => {
    const { queryClient, store } = await signedIn()
    await fetched(queryClient, key, { id: "review-a" })
    await writes()

    queryClient.removeQueries({ queryKey: key })
    await writes()

    expect(store.remove).not.toHaveBeenCalled()
    expect(store.rows("account-a")).toHaveLength(1)
  })

  it("does not write back what it has just loaded", async () => {
    vi.useFakeTimers()
    const { queryClient, store, cache } = setUp(
      fakeQueryCacheStore("account-a", [cached(key, { id: "review-a" })]),
    )
    await cache.load()
    cache.start()
    signIn(queryClient, "account-a")
    const unsubscribe = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: never,
    }).subscribe(() => undefined)

    await writes()

    expect(store.write).not.toHaveBeenCalled()
    unsubscribe()
  })
})

describe("removing data", () => {
  const key = ["reviews", "review-a"]
  const data = { id: "review-a" }
  const writes = () => vi.advanceTimersByTimeAsync(2_000)

  async function saved() {
    vi.useFakeTimers()
    const context = setUp()
    context.cache.start()
    signIn(context.queryClient, "account-a")
    await fetched(context.queryClient, key, data)
    await writes()
    return context
  }

  async function answer(queryClient: QueryClient, error: Error) {
    await queryClient
      .fetchQuery({ queryKey: key, queryFn: () => Promise.reject(error) })
      .catch(() => undefined)
    await writes()
  }

  it.each([403, 404])(
    "drops an item the server answers %s for, from disk and memory",
    async (status) => {
      const { queryClient, store } = await saved()

      await answer(queryClient, new ApiError(status, {}))

      expect(store.rows("account-a")).toEqual([])
      expect(queryClient.getQueryData(key)).toBeUndefined()
    },
  )

  it.each([
    ["is busy", new ApiError(429, {})],
    ["fails", new ApiError(500, {})],
    ["cannot be reached", new TypeError("offline")],
  ])("keeps an item when the server %s", async (_name, error) => {
    const { queryClient, store } = await saved()

    await answer(queryClient, error)

    expect(store.rows("account-a")).toHaveLength(1)
    expect(queryClient.getQueryData(key)).toEqual(data)
  })

  it("removes everything but the session on sign-out", async () => {
    const { queryClient, store, cache } = await saved()
    cache.markProjectsSynced("account-a")

    await cache.signOut()

    expect(store.wipe).toHaveBeenCalled()
    expect(queryClient.getQueryData(key)).toBeUndefined()
    expect(queryClient.getQueryData(sessionQueryKey)).toBeDefined()
    expect(cache.rememberedAccountId()).toBeUndefined()
    expect(cache.hasSyncedProjects("account-a")).toBe(false)
  })

  it("reports a wipe that failed, and does it again when asked", async () => {
    const { store, cache } = await saved()
    store.wipe.mockRejectedValueOnce(new Error("database is locked"))

    await expect(cache.signOut()).rejects.toThrow("database is locked")
    await cache.signOut()

    expect(store.wipe).toHaveBeenCalledTimes(2)
    expect(store.rows("account-a")).toEqual([])
  })

  it("lets nothing be stored for an account once it is signing out", async () => {
    const { store, cache } = await saved()
    expect(cache.canStore("account-a")).toBe(true)
    expect(cache.canStore("account-b")).toBe(false)
    let finish!: () => void
    store.wipe.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    )

    const done = cache.signOut()

    expect(cache.canStore("account-a")).toBe(false)
    await writes()
    finish()
    await done
  })

  it("forgets a project sync that ran while signing out", async () => {
    const { queryClient, cache } = await saved()
    const sync = ["desktop-project-sync", "account-a"]
    await cache.signOut()
    queryClient.setQueryData(sync, { status: "unavailable" })

    signIn(queryClient, null)
    await writes()

    // Or signing in again would not sync.
    expect(queryClient.getQueryData(sync)).toBeUndefined()
  })

  it("writes nothing after sign-out, not even what was waiting", async () => {
    vi.useFakeTimers()
    const { queryClient, store, cache } = setUp()
    cache.start()
    signIn(queryClient, "account-a")
    await fetched(queryClient, key, data)

    await cache.signOut()
    await fetched(queryClient, key, { id: "late" })
    await writes()

    expect(store.write).not.toHaveBeenCalled()
  })

  it("removes the last account's data when another signs in", async () => {
    const { queryClient, store } = await saved()

    signIn(queryClient, "account-b")
    await writes()

    expect(store.rows("account-a")).toEqual([])
    expect(queryClient.getQueryData(key)).toBeUndefined()
    await expect(store.account()).resolves.toMatchObject({
      accountId: "account-b",
    })
  })

  it("removes another account's data even if it was never loaded", async () => {
    vi.useFakeTimers()
    const store = fakeQueryCacheStore("account-a", [cached(key, data)])
    const { queryClient, cache } = setUp(store)
    cache.start()

    signIn(queryClient, "account-b")
    await writes()

    expect(store.wipe).toHaveBeenCalled()
    expect(store.rows("account-a")).toEqual([])
  })

  it("keeps what is stored when the same account is confirmed", async () => {
    vi.useFakeTimers()
    const store = fakeQueryCacheStore("account-a", [cached(key, data)])
    const { queryClient, cache } = setUp(store)
    await cache.load()
    cache.start()

    signIn(queryClient, "account-a")
    await writes()

    expect(store.wipe).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(key)).toEqual(data)
  })

  it("wipes the disk, but leaves the page, when a session ends in use", async () => {
    const { queryClient, store, cache } = await saved()

    signIn(queryClient, null)
    await writes()

    expect(store.wipe).toHaveBeenCalled()
    expect(queryClient.getQueryData(key)).toEqual(data)
    expect(cache.rememberedAccountId()).toBeUndefined()
  })

  it("takes loaded data off screen when the first check says signed out", async () => {
    vi.useFakeTimers()
    const store = fakeQueryCacheStore("account-a", [cached(key, data)])
    const { queryClient, cache } = setUp(store)
    await cache.load()
    cache.start()

    signIn(queryClient, null)
    await writes()

    expect(store.wipe).toHaveBeenCalled()
    expect(queryClient.getQueryData(key)).toBeUndefined()
  })

  it("does not offer the old account on the next launch", async () => {
    const { store, cache } = await saved()
    await cache.signOut()

    const next = setUp(store)
    await next.cache.load()

    expect(next.cache.rememberedAccountId()).toBeUndefined()
    expect(next.queryClient.getQueryData(key)).toBeUndefined()
  })
})
