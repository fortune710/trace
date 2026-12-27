import { useContext } from "react"
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"

import {
  ApiError,
  projectsApi,
  repositoriesApi,
  type Project,
  type ProjectCategory,
} from "@/lib/api"
import { trackEvent } from "@/lib/analytics"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import {
  desktopProjectDetailKey,
  desktopProjectListKey,
  desktopProjectPage,
  PROJECTS_PAGE_SIZE,
} from "@/lib/desktop-project-queries"
import { toProjectResponse, type DesktopProjectRecord } from "@/lib/desktop-projects"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import { useCacheAccountId } from "@/hooks/use-cache-account"
import { useDesktopProjectSync } from "@/hooks/use-desktop-project-sync"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"

export type { Project, ProjectCategory }

export type CreateProjectInput = {
  name: string
  category: ProjectCategory
  repositoryId: string
  branchName: string
}

export type CreateLocalProjectInput = {
  name: string
  category: ProjectCategory
  sourceId: string
}

export const projectsQueryKey = ["projects"] as const

/**
 * Stored projects are shown at once, before the sync that brings them up to
 * date, so what they lack may only be what has not arrived yet.
 */
function useStoredProjects() {
  const session = useSession()
  const sync = useDesktopProjectSync()
  const cache = useContext(DesktopCacheContext)
  const accountId = useCacheAccountId()
  const isSyncDue =
    !sync.isSuccess && (sync.isFetching || session.isPending)

  return {
    accountId,
    // An empty store means there are no projects only after a first sync.
    isFirstSyncDue:
      isSyncDue && !(accountId && cache?.hasSyncedProjects(accountId)),
    isSyncing: sync.isFetching || isSyncDue,
    // Why they could not be brought up to date.
    failure: sync.error ?? (session.data ? null : session.error),
    retry: () => (session.data ? sync.syncNow() : session.refetch()),
  }
}

export function useProjects(page: number) {
  const runtime = useRuntimeEnvironment()
  const { accountId, isFirstSyncDue } = useStoredProjects()
  const webQuery = useQuery({
    queryKey: [...projectsQueryKey, page, PROJECTS_PAGE_SIZE],
    queryFn: () => projectsApi.list({ page, pageSize: PROJECTS_PAGE_SIZE }),
    placeholderData: keepPreviousData,
    enabled: runtime.isWeb,
    retry: false,
  })
  const desktopQuery = useQuery({
    queryKey: desktopProjectListKey(accountId, page),
    queryFn: async () => {
      const database = await getLocalProjectsDatabase()
      return desktopProjectPage(await database.list(accountId!), page)
    },
    enabled: runtime.isTauri && Boolean(accountId),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  })
  const query = runtime.isTauri ? desktopQuery : webQuery

  return {
    ...query,
    isLoading:
      query.isLoading ||
      (runtime.isTauri && isFirstSyncDue && !query.data?.items.length),
    projects: query.data?.items ?? [],
    hasNextPage: query.data?.next_offset !== null,
  }
}

export function useProject(projectId: string | undefined) {
  const runtime = useRuntimeEnvironment()
  const { accountId, isSyncing, failure, retry } = useStoredProjects()
  const webQuery = useQuery({
    queryKey: [...projectsQueryKey, "detail", projectId],
    queryFn: () => projectsApi.get(projectId!),
    enabled: runtime.isWeb && Boolean(projectId),
    retry: false,
  })
  const desktopQuery = useQuery({
    queryKey: desktopProjectDetailKey(accountId, projectId),
    queryFn: async () => {
      const database = await getLocalProjectsDatabase()
      const project =
        (await database.get(accountId!, projectId!)) ??
        (await database.getByApiProjectId(accountId!, projectId!))
      return project ? toProjectResponse(project) : null
    },
    enabled: runtime.isTauri && Boolean(accountId) && Boolean(projectId),
    staleTime: Infinity,
    retry: false,
  })

  if (!runtime.isTauri) return webQuery
  if (desktopQuery.data !== null) return desktopQuery

  // Not stored yet is different from not existing.
  if (isSyncing) {
    return {
      ...desktopQuery,
      data: undefined,
      status: "pending" as const,
      isPending: true,
      isLoading: true,
      isSuccess: false,
    }
  }

  // A cache that could not be brought up to date cannot say a project is gone.
  if (failure) {
    return {
      ...desktopQuery,
      data: undefined,
      error: failure,
      status: "error" as const,
      isError: true,
      isSuccess: false,
      isLoadingError: true,
      refetch: async () => {
        await retry()
        return desktopQuery.refetch()
      },
    }
  }

  return desktopQuery
}

export function useCreateProject() {
  const queryClient = useQueryClient()
  const runtime = useRuntimeEnvironment()
  const sync = useDesktopProjectSync()

  return useMutation({
    mutationFn: (input: CreateProjectInput) => {
      trackEvent("project_create_submitted", {
        source: "github",
        category: input.category,
      })
      return projectsApi.create({
        name: input.name,
        source: "github",
        repository_id: input.repositoryId,
        branch_name: input.branchName,
        category: input.category,
        auto_create_pull_requests: false,
      })
    },
    onSuccess: async (_project, input) => {
      trackEvent("project_create_succeeded", {
        source: "github",
        category: input.category,
      })
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey })
      if (runtime.isTauri) await sync.syncNow()
    },
    onError: (error) => {
      trackEvent("project_create_failed", {
        source: "github",
        error_code: error instanceof ApiError ? error.code : undefined,
      })
    },
  })
}

export function useCreateLocalProject() {
  const queryClient = useQueryClient()
  const runtime = useRuntimeEnvironment()
  const session = useSession()

  return useMutation({
    mutationFn: async (input: CreateLocalProjectInput) => {
      trackEvent("project_create_submitted", {
        source: "local",
        category: input.category,
      })
      if (!runtime.isTauri) throw new Error("Local projects are available in the desktop app only")
      const accountId = session.data?.user_id
      if (!accountId) throw new Error("Sign in before creating a local project")

      const database = await getLocalProjectsDatabase()
      const source = await database.revalidate(accountId, input.sourceId)
      const timestamp = new Date().toISOString()
      const project: DesktopProjectRecord = {
        id: `local:${crypto.randomUUID()}`,
        accountId,
        persistence: "local",
        name: input.name.trim(),
        category: input.category,
        source,
        createdAt: timestamp,
        updatedAt: timestamp,
        apiLastFetchedAt: null,
        apiCacheStatus: "not_applicable",
      }

      await database.insertLocal(project)
      return toProjectResponse(project)
    },
    onSuccess: async (project) => {
      trackEvent("project_create_succeeded", {
        source: "local",
        category: project.category,
      })
      await queryClient.invalidateQueries({ queryKey: projectsQueryKey })
    },
    onError: (error) => {
      trackEvent("project_create_failed", {
        source: "local",
        error_code: error instanceof ApiError ? error.code : undefined,
      })
    },
  })
}

export function useRepositories(query: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ["repositories", "github", query],
    queryFn: ({ pageParam }) =>
      repositoriesApi.list({ page: pageParam, query: query || undefined }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => lastPage.next_page ?? undefined,
    enabled,
    retry: false,
  })
}

export function useBranches(repositoryId: string | null, query: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ["branches", "github", repositoryId, query],
    queryFn: ({ pageParam }) =>
      repositoriesApi.listBranches({
        repositoryId: repositoryId!,
        page: pageParam,
        query: query || undefined,
      }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) => lastPage.next_page ?? undefined,
    enabled: enabled && repositoryId !== null,
    retry: false,
  })
}
