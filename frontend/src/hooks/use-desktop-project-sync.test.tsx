// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useCreateProject, useProject, useProjects } from "@/hooks/use-projects"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { projectsApi, type Project } from "@/lib/api"
import { advanceCacheEpoch } from "@/lib/cache-epoch"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import { toDesktopApiProject } from "@/lib/desktop-projects"
import type { DesktopProjectRecord } from "@/lib/desktop-projects"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import type { DesktopCache } from "@/lib/query-cache"

vi.mock("@/hooks/use-runtime-environment", () => ({ useRuntimeEnvironment: vi.fn() }))
vi.mock("@/hooks/use-session", () => ({ useSession: vi.fn() }))
vi.mock("@/lib/local-projects-database", () => ({ getLocalProjectsDatabase: vi.fn() }))

function apiProject(id: string, name: string): Project {
  return {
    id,
    name,
    source: "github",
    external_repository_id: null,
    external_repository_connection_id: null,
    repository_owner: "owner",
    repository_name: name,
    branch_name: "main",
    repository_visibility: null,
    imported_at: null,
    source_hash: null,
    current_revision: null,
    category: "productivity",
    auto_create_pull_requests: false,
    created_at: "2026-10-16T00:00:00Z",
    updated_at: "2026-10-16T00:00:00Z",
    archived_at: null,
  }
}

/** The stored projects, in memory. */
function fakeDatabase(initial: Project[] = []) {
  let records = initial.map(
    (project) => toDesktopApiProject(project, "account-a", "now")!,
  )
  const find = (id: string) =>
    records.find(
      (record) => record.id === id || record.source.apiProjectId === id,
    ) ?? null

  return {
    list: vi.fn(async () => records),
    get: vi.fn(async (_account: string, id: string) => find(id)),
    getByApiProjectId: vi.fn(async (_account: string, id: string) => find(id)),
    replaceApiCache: vi.fn(async (_account: string, next: DesktopProjectRecord[]) => {
      records = next
    }),
    markApiCache: vi.fn(async () => undefined),
  }
}

// A sync still unanswered would be joined by the next test's.
const unanswered: Array<() => void> = []

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  unanswered.push(() => resolve({ items: [], next_offset: null } as T))
  return { promise, resolve }
}

const apiList = vi.spyOn(projectsApi, "list")

function wrapperWith(cache: DesktopCache | null = null) {
  const client = new QueryClient()
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <DesktopCacheContext value={cache}>{children}</DesktopCacheContext>
    </QueryClientProvider>
  )
}

const syncedBefore = {
  rememberedAccountId: () => "account-a",
  hasSyncedProjects: () => true,
  markProjectsSynced: vi.fn(),
  subscribe: () => () => undefined,
  canStore: () => true,
} as unknown as DesktopCache

function useStored(database: ReturnType<typeof fakeDatabase>) {
  vi.mocked(getLocalProjectsDatabase).mockResolvedValue(database as never)
}

describe("desktop projects while syncing", () => {
  beforeEach(() => {
    vi.mocked(useRuntimeEnvironment).mockReturnValue({ kind: "tauri", isTauri: true, isWeb: false })
    vi.mocked(useSession).mockReturnValue({
      data: { user_id: "account-a" },
      isPending: false,
    } as ReturnType<typeof useSession>)
    apiList.mockReset()
  })

  afterEach(async () => {
    cleanup()
    unanswered.splice(0).forEach((answer) => answer())
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it("shows stored projects during the sync, then the synced ones", async () => {
    useStored(fakeDatabase([apiProject("p1", "Stored name")]))
    const response = deferred<{ items: Project[]; next_offset: null }>()
    apiList.mockReturnValue(response.promise)

    const { result } = renderHook(
      () => ({ list: useProjects(1), detail: useProject("p1") }),
      { wrapper: wrapperWith() },
    )

    await waitFor(() => expect(result.current.list.projects[0]?.name).toBe("Stored name"))
    await waitFor(() => expect(result.current.detail.data?.name).toBe("Stored name"))

    response.resolve({ items: [apiProject("p1", "Synced name")], next_offset: null })

    await waitFor(() => expect(result.current.list.projects[0].name).toBe("Synced name"))
    await waitFor(() => expect(result.current.detail.data?.name).toBe("Synced name"))
  })

  it("does not settle on a read of the stored projects from before the sync", async () => {
    const database = fakeDatabase()
    let finishRead!: () => void
    const stalled = new Promise<void>((resolve) => (finishRead = resolve))
    // The screen's first read starts before the sync and answers after it.
    database.list.mockImplementationOnce(async () => {
      await stalled
      return []
    })
    useStored(database)
    apiList.mockResolvedValue({ items: [apiProject("p1", "Synced name")], next_offset: null })

    const { result } = renderHook(() => useProjects(1), { wrapper: wrapperWith() })
    await waitFor(() => expect(database.replaceApiCache).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    finishRead()

    await waitFor(() => expect(result.current.projects[0]?.name).toBe("Synced name"))
  })

  it("keeps loading, not empty, until a first sync fills an empty store", async () => {
    useStored(fakeDatabase())
    const response = deferred<{ items: Project[]; next_offset: null }>()
    apiList.mockReturnValue(response.promise)

    const { result } = renderHook(
      () => ({ list: useProjects(1), detail: useProject("p1") }),
      { wrapper: wrapperWith() },
    )

    await waitFor(() => expect(result.current.list.isSuccess).toBe(true))
    expect(result.current.list.isLoading).toBe(true)
    expect(result.current.detail.isLoading).toBe(true)
    expect(result.current.detail.data).toBeUndefined()

    response.resolve({ items: [apiProject("p1", "First")], next_offset: null })

    await waitFor(() => expect(result.current.list.projects).toHaveLength(1))
    expect(result.current.list.isLoading).toBe(false)
    await waitFor(() => expect(result.current.detail.data?.name).toBe("First"))
  })

  it("shows an empty list at once when it has synced before", async () => {
    useStored(fakeDatabase())
    apiList.mockReturnValue(deferred<never>().promise)
    const { result } = renderHook(() => useProjects(1), {
      wrapper: wrapperWith(syncedBefore),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.isLoading).toBe(false)
  })

  it("does not call a project missing while the sync that may bring it runs", async () => {
    useStored(fakeDatabase())
    const response = deferred<{ items: Project[]; next_offset: null }>()
    apiList.mockReturnValue(response.promise)

    const { result } = renderHook(() => useProject("p1"), {
      wrapper: wrapperWith(syncedBefore),
    })

    await waitFor(() => expect(apiList).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(result.current.isLoading).toBe(true)
    expect(result.current.data).toBeUndefined()

    response.resolve({ items: [apiProject("p1", "Elsewhere")], next_offset: null })

    await waitFor(() => expect(result.current.data?.name).toBe("Elsewhere"))
  })

  it("does not call a project missing when the app could not check", async () => {
    useStored(fakeDatabase())
    const error = new TypeError("offline")
    vi.mocked(useSession).mockReturnValue({
      data: undefined,
      error,
      isPending: false,
    } as unknown as ReturnType<typeof useSession>)

    const { result } = renderHook(() => useProject("p1"), {
      wrapper: wrapperWith(syncedBefore),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(error)
    expect(result.current.data).toBeUndefined()
  })

  it("starts afresh after a wipe instead of joining the sync from before it", async () => {
    useStored(fakeDatabase())
    apiList.mockReturnValue(deferred<never>().promise)

    renderHook(() => useProjects(1), { wrapper: wrapperWith() })
    await waitFor(() => expect(apiList).toHaveBeenCalledTimes(1))
    cleanup()
    advanceCacheEpoch()
    renderHook(() => useProjects(1), { wrapper: wrapperWith() })

    await waitFor(() => expect(apiList).toHaveBeenCalledTimes(2))
  })

  it("does not sync an account that is signing out", async () => {
    const database = fakeDatabase()
    useStored(database)

    renderHook(() => useProjects(1), {
      wrapper: wrapperWith({ ...syncedBefore, canStore: () => false }),
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(apiList).not.toHaveBeenCalled()
    expect(database.replaceApiCache).not.toHaveBeenCalled()
  })

  it("shows a newly created GitHub project", async () => {
    useStored(fakeDatabase())
    apiList.mockResolvedValueOnce({ items: [], next_offset: null })
    apiList.mockResolvedValue({ items: [apiProject("p2", "Created")], next_offset: null })
    vi.spyOn(projectsApi, "create").mockResolvedValue(apiProject("p2", "Created"))

    const { result } = renderHook(
      () => ({ list: useProjects(1), create: useCreateProject() }),
      { wrapper: wrapperWith() },
    )
    await waitFor(() => expect(apiList).toHaveBeenCalledTimes(1))

    await act(() =>
      result.current.create.mutateAsync({
        name: "Created",
        category: "productivity",
        repositoryId: "repository",
        branchName: "main",
      }),
    )

    await waitFor(() => expect(result.current.list.projects[0]?.name).toBe("Created"))
  })

  it("syncs again when a sync was already running as the project was created", async () => {
    useStored(fakeDatabase())
    const before = deferred<{ items: Project[]; next_offset: null }>()
    apiList.mockReturnValueOnce(before.promise)
    apiList.mockResolvedValue({ items: [apiProject("p2", "Created")], next_offset: null })
    vi.spyOn(projectsApi, "create").mockResolvedValue(apiProject("p2", "Created"))

    const { result } = renderHook(
      () => ({ list: useProjects(1), create: useCreateProject() }),
      { wrapper: wrapperWith() },
    )
    await waitFor(() => expect(apiList).toHaveBeenCalledTimes(1))

    let created!: Promise<unknown>
    act(() => {
      created = result.current.create.mutateAsync({
        name: "Created",
        category: "productivity",
        repositoryId: "repository",
        branchName: "main",
      })
    })
    before.resolve({ items: [], next_offset: null })
    await act(() => created)

    await waitFor(() => expect(result.current.list.projects[0]?.name).toBe("Created"))
  })
})
