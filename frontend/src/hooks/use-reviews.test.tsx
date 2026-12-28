// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  useCancelReview,
  useCreateReview,
  useProjectReviews,
} from "@/hooks/use-reviews"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { projectsApi, reviewsApi, type Project, type Review } from "@/lib/api"
import type { DesktopProjectRecord } from "@/lib/desktop-projects"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import { desktopReviews } from "@/lib/device-tools/desktop"
import { localSourceIdentityHash } from "@/lib/local-source-snapshot"

vi.mock("@/hooks/use-runtime-environment", () => ({ useRuntimeEnvironment: vi.fn() }))
vi.mock("@/hooks/use-session", () => ({ useSession: vi.fn() }))
vi.mock("@/lib/local-projects-database", () => ({ getLocalProjectsDatabase: vi.fn() }))
vi.mock("@/lib/local-source-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-source-snapshot")>()),
  localSourceIdentityHash: vi.fn(),
}))
vi.mock("@/lib/device-tools/desktop", () => ({ desktopReviews: vi.fn() }))

const mockedRuntime = vi.mocked(useRuntimeEnvironment)
const mockedSession = vi.mocked(useSession)
const mockedDatabase = vi.mocked(getLocalProjectsDatabase)
const mockedReviews = vi.mocked(desktopReviews)
const mockedIdentityHash = vi.mocked(localSourceIdentityHash)

const githubProject: Project = {
  id: "project-github",
  name: "GitHub project",
  source: "github",
  external_repository_id: "repo-a",
  external_repository_connection_id: "connection-a",
  repository_owner: "fortune710",
  repository_name: "trace",
  branch_name: "main",
  repository_visibility: "private",
  imported_at: null,
  source_hash: null,
  current_revision: "a".repeat(40),
  category: "productivity",
  auto_create_pull_requests: false,
  created_at: "2026-10-21T00:00:00Z",
  updated_at: "2026-10-21T00:00:00Z",
  archived_at: null,
}

const localProject: Project = {
  ...githubProject,
  id: "local:project",
  name: "Local project",
  source: "local",
  external_repository_id: null,
  external_repository_connection_id: null,
  repository_owner: null,
  repository_name: "Local project",
  branch_name: null,
  repository_visibility: null,
  current_revision: null,
  local_source_id: "source-a",
}

const localRecord: DesktopProjectRecord = {
  id: "local:project",
  accountId: "account-a",
  persistence: "local",
  name: "Local project",
  category: "productivity",
  source: {
    kind: "local",
    sourceId: "source-a",
    displayName: "Local project",
    canonicalPath: "/private/Trace project",
    availability: "available",
    lastValidatedAt: null,
  },
  createdAt: "2026-10-21T00:00:00Z",
  updatedAt: "2026-10-21T00:00:00Z",
  apiLastFetchedAt: null,
  apiCacheStatus: "not_applicable",
}

const preparedCopy = {
  snapshotId: "copy-a",
  integrityAlgorithm: "sha256-directory-manifest-v1" as const,
  digest: "a".repeat(64),
  deviceId: "device-a",
}

function fakeDesktopReviews() {
  const commit = vi.fn(async (): Promise<void> => undefined)
  const abort = vi.fn()
  const begun = vi.fn(() => ({ commit, abort }))
  const reviewOver = vi.fn(async () => undefined)
  const device = {
    prepare: vi.fn(async () => preparedCopy),
    discard: vi.fn(async () => undefined),
    buildMap: vi.fn(async () => undefined),
  }
  mockedReviews.mockReturnValue({
    service: { beginReview: begun, reviewOver },
    device,
    setAccount: vi.fn(),
  } as unknown as ReturnType<typeof desktopReviews>)
  return { commit, abort, begun, reviewOver, device }
}

/** A desktop with a connected local project that the server already knows. */
function localRuntime() {
  mockedRuntime.mockReturnValue({ kind: "tauri", isTauri: true, isWeb: false })
  mockedDatabase.mockResolvedValue({
    get: vi.fn().mockResolvedValue({
      ...localRecord,
      source: { ...localRecord.source, apiProjectId: "backend-project" },
    }),
  } as never)
  return fakeDesktopReviews()
}

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
}

describe("useProjectReviews", () => {
  it("loads reviews filtered to the selected project", async () => {
    const listReviews = vi.spyOn(reviewsApi, "list").mockResolvedValue({
      items: [],
      next_offset: null,
    })

    const { result } = renderHook(() => useProjectReviews("project-a", 1), {
      wrapper,
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listReviews).toHaveBeenCalledWith({
      projectId: "project-a",
      page: 1,
      pageSize: 10,
    })
    listReviews.mockRestore()
  })
})

describe("useCreateReview", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockedSession.mockReturnValue({ data: { user_id: "account-a" } } as ReturnType<typeof useSession>)
    vi.spyOn(reviewsApi, "create").mockResolvedValue({ id: "review-a" } as Review)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("submits a GitHub review without a client-controlled source snapshot", async () => {
    mockedRuntime.mockReturnValue({ kind: "web", isTauri: false, isWeb: true })
    const { result } = renderHook(() => useCreateReview(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ project: githubProject, agentIds: ["agent-a", "agent-b"] })
    })

    expect(reviewsApi.create).toHaveBeenCalledWith(
      { project_id: "project-github", agent_ids: ["agent-a", "agent-b"] },
      expect.any(String),
    )
  })

  it("lazily provisions a local project and sends only a fingerprint and this computer", async () => {
    mockedRuntime.mockReturnValue({ kind: "tauri", isTauri: true, isWeb: false })
    const database = {
      get: vi.fn().mockResolvedValue(localRecord),
      updateLocal: vi.fn().mockResolvedValue(undefined),
    }
    mockedDatabase.mockResolvedValue(database as never)
    mockedIdentityHash.mockResolvedValue("b".repeat(64))
    const desktop = fakeDesktopReviews()
    vi.spyOn(projectsApi, "create").mockResolvedValue({ id: "backend-project" } as Project)

    const { result } = renderHook(() => useCreateReview(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ project: localProject, agentIds: ["agent-a"] })
    })

    expect(projectsApi.create).toHaveBeenCalledWith({
      name: "Local project",
      source: "local",
      local_path_hash: "b".repeat(64),
      category: "productivity",
      auto_create_pull_requests: false,
    })
    expect(database.updateLocal).toHaveBeenCalledWith(expect.objectContaining({
      source: expect.objectContaining({ apiProjectId: "backend-project" }),
    }))
    expect(reviewsApi.create).toHaveBeenCalledWith(
      {
        project_id: "backend-project",
        agent_ids: ["agent-a"],
        local_source_snapshot: {
          source_id: "source-a",
          integrity_algorithm: "sha256-directory-manifest-v1",
          digest: "a".repeat(64),
        },
        device_id: "device-a",
      },
      expect.any(String),
    )
    expect(JSON.stringify(vi.mocked(reviewsApi.create).mock.calls[0][0])).not.toContain("/private/Trace project")
    expect(desktop.device.prepare).toHaveBeenCalledWith("/private/Trace project")
    // The app listens for the server's questions from before it is asked.
    expect(desktop.begun).toHaveBeenCalledBefore(vi.mocked(reviewsApi.create))
    expect(desktop.commit).toHaveBeenCalledWith({
      reviewId: "review-a",
      snapshotId: "copy-a",
      digest: "a".repeat(64),
      projectId: "local:project",
    })
    expect(desktop.device.buildMap).toHaveBeenCalledWith("account-a", preparedCopy)
    expect(desktop.device.discard).not.toHaveBeenCalled()
  })

  it("deletes the copy when the server refuses the review", async () => {
    const desktop = localRuntime()
    vi.spyOn(reviewsApi, "create").mockRejectedValue(new Error("refused"))
    const cancel = vi.spyOn(reviewsApi, "cancel")

    const { result } = renderHook(() => useCreateReview(), { wrapper })
    await act(async () => {
      await expect(
        result.current.mutateAsync({ project: localProject, agentIds: ["agent-a"] }),
      ).rejects.toThrow("refused")
    })

    expect(desktop.abort).toHaveBeenCalled()
    expect(desktop.device.discard).toHaveBeenCalledWith("copy-a")
    expect(cancel).not.toHaveBeenCalled()
  })

  it("cancels a review whose copy could not be recorded", async () => {
    const desktop = localRuntime()
    desktop.commit.mockRejectedValue(new Error("database is locked"))
    const cancel = vi.spyOn(reviewsApi, "cancel").mockResolvedValue({} as Review)

    const { result } = renderHook(() => useCreateReview(), { wrapper })
    await act(async () => {
      await expect(
        result.current.mutateAsync({ project: localProject, agentIds: ["agent-a"] }),
      ).rejects.toThrow("database is locked")
    })

    expect(cancel).toHaveBeenCalledWith("review-a")
    expect(desktop.device.discard).toHaveBeenCalledWith("copy-a")
  })
})

describe("useCancelReview", () => {
  it("cancels the review and drops this computer's copy of it", async () => {
    vi.restoreAllMocks()
    mockedRuntime.mockReturnValue({ kind: "tauri", isTauri: true, isWeb: false })
    const desktop = fakeDesktopReviews()
    const cancel = vi.spyOn(reviewsApi, "cancel").mockResolvedValue({} as Review)

    const { result, unmount } = renderHook(() => useCancelReview(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync("review-a")
    })

    expect(cancel).toHaveBeenCalledWith("review-a")
    expect(desktop.reviewOver).toHaveBeenCalledWith("review-a")
    // A redraw still waiting here can run after the test page is gone.
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    unmount()
  })
})
