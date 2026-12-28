import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { desktopReviews } from "@/lib/device-tools/desktop"
import { localSourceIdentityHash } from "@/lib/local-source-snapshot"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import {
  ApiError,
  projectsApi,
  reviewsApi,
  type Project,
  type Review,
} from "@/lib/api"
import { trackEvent } from "@/lib/analytics"
import {
  logReviewStartFailure,
  ReviewStartError,
  type ReviewStartStage,
} from "@/lib/review-start-failure"

export type { Review }

export const reviewsQueryKey = ["reviews"] as const
const PROJECT_REVIEWS_PAGE_SIZE = 10

export function useProjectReviews(projectId: string | null, page: number) {
  return useQuery({
    queryKey: [...reviewsQueryKey, "project", projectId, page],
    queryFn: () =>
      reviewsApi.list({
        projectId: projectId!,
        page,
        pageSize: PROJECT_REVIEWS_PAGE_SIZE,
      }),
    enabled: projectId !== null,
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (review) => review.status === "queued" || review.status === "running",
      )
        ? 5000
        : false,
    retry: false,
  })
}

type ProvisionedProject = {
  projectId: string
  canonicalPath: string
  sourceId: string
}

type CreateReviewInput = {
  project: Project
  agentIds: string[]
}

async function provisionLocalProject(
  project: Project,
  accountId: string,
  enterStage: (stage: ReviewStartStage) => void,
): Promise<ProvisionedProject> {
  if (!project.local_source_id) {
    throw new ReviewStartError(
      "local_source_missing",
      "The local project source is unavailable.",
    )
  }

  const database = await getLocalProjectsDatabase()
  const desktopProject = await database.get(accountId, project.id)
  if (!desktopProject || desktopProject.source.kind !== "local") {
    throw new ReviewStartError(
      "local_record_missing",
      "The local project source is unavailable.",
    )
  }

  if (desktopProject.source.availability !== "available") {
    throw new ReviewStartError(
      "folder_unavailable",
      "Reconnect the local folder before starting a review.",
    )
  }

  if (desktopProject.source.apiProjectId) {
    return {
      projectId: desktopProject.source.apiProjectId,
      canonicalPath: desktopProject.source.canonicalPath,
      sourceId: desktopProject.source.sourceId,
    }
  }

  enterStage("project_registration")
  const created = await projectsApi.create({
    name: project.name,
    source: "local",
    local_path_hash: await localSourceIdentityHash(desktopProject.source.sourceId),
    category: project.category,
    auto_create_pull_requests: false,
  })
  const updatedAt = new Date().toISOString()

  enterStage("local_record_update")
  await database.updateLocal({
    ...desktopProject,
    source: {
      ...desktopProject.source,
      apiProjectId: created.id,
    },
    updatedAt,
  })

  return {
    projectId: created.id,
    canonicalPath: desktopProject.source.canonicalPath,
    sourceId: desktopProject.source.sourceId,
  }
}

/**
 * Copies the folder, then asks for the review. Only the copy's fingerprint and
 * this computer's id are sent; the copy answers the review's questions.
 */
async function startLocalReview({
  localProject,
  localProjectId,
  accountId,
  agentIds,
  enterStage,
}: {
  localProject: ProvisionedProject
  localProjectId: string
  accountId: string
  agentIds: string[]
  enterStage: (stage: ReviewStartStage) => void
}) {
  const reviews = desktopReviews()
  reviews.setAccount(accountId)
  enterStage("snapshot")
  const copy = await reviews.device.prepare(localProject.canonicalPath)
  // Before the request, so an early question waits for the copy to be recorded.
  const pending = reviews.service.beginReview()
  let createdId: string | undefined

  try {
    enterStage("submit")
    const review = await reviewsApi.create(
      {
        project_id: localProject.projectId,
        agent_ids: agentIds,
        local_source_snapshot: {
          source_id: localProject.sourceId,
          integrity_algorithm: copy.integrityAlgorithm,
          digest: copy.digest,
        },
        device_id: copy.deviceId,
      },
      crypto.randomUUID(),
    )
    createdId = review.id
    enterStage("local_record_update")
    await pending.commit({
      reviewId: review.id,
      snapshotId: copy.snapshotId,
      digest: copy.digest,
      projectId: localProjectId,
    })
    void reviews.device.buildMap(accountId, copy)
    return review
  } catch (error) {
    pending.abort()
    // A review this computer cannot answer would only wait and then fail.
    if (createdId) {
      await reviewsApi.cancel(createdId).catch(() => undefined)
    }
    await reviews.device.discard(copy.snapshotId)
    throw error
  }
}

export function useCancelReview() {
  const queryClient = useQueryClient()
  const runtime = useRuntimeEnvironment()

  return useMutation({
    mutationFn: (reviewId: string) => reviewsApi.cancel(reviewId),
    onSuccess: async (_review, reviewId) => {
      if (runtime.isTauri) {
        await desktopReviews().service.reviewOver(reviewId)
      }
      await queryClient.invalidateQueries({ queryKey: reviewsQueryKey })
    },
  })
}

export function useCreateReview() {
  const queryClient = useQueryClient()
  const runtime = useRuntimeEnvironment()
  const session = useSession()

  return useMutation({
    mutationFn: async ({ project, agentIds }: CreateReviewInput) => {
      trackEvent("review_create_submitted", {
        project_id: project.id,
        source: project.source,
        agent_count: agentIds.length,
      })
      let stage: ReviewStartStage = "precheck"
      const enterStage = (next: ReviewStartStage) => {
        stage = next
      }

      try {
        if (project.source === "local") {
          if (!runtime.isTauri) {
            throw new ReviewStartError(
              "desktop_only",
              "Local source reviews are available in the desktop app only.",
            )
          }

          const accountId = session.data?.user_id
          if (!accountId) {
            throw new ReviewStartError(
              "signed_out",
              "Sign in before starting a review.",
            )
          }

          enterStage("local_lookup")
          const localProject = await provisionLocalProject(
            project,
            accountId,
            enterStage,
          )
          return await startLocalReview({
            localProject,
            localProjectId: project.id,
            accountId,
            agentIds,
            enterStage,
          })
        }

        enterStage("submit")
        return await reviewsApi.create(
          {
            project_id: project.api_project_id ?? project.id,
            agent_ids: agentIds,
          },
          crypto.randomUUID(),
        )
      } catch (error) {
        logReviewStartFailure(error, {
          stage,
          source: project.source,
          projectId: project.id,
          agentCount: agentIds.length,
          userId: session.data?.user_id,
        })
        throw error
      }
    },
    onSuccess: async (review, { project, agentIds }) => {
      trackEvent("review_create_succeeded", {
        project_id: project.id,
        review_id: review.id,
        source: project.source,
        agent_count: agentIds.length,
      })
      await queryClient.invalidateQueries({ queryKey: reviewsQueryKey })
    },
    onError: (error, { project }) => {
      trackEvent("review_create_failed", {
        project_id: project.id,
        source: project.source,
        error_code: error instanceof ApiError ? error.code : undefined,
      })
    },
  })
}

export function useReview(reviewId: string | undefined) {
  return useQuery({
    queryKey: [...reviewsQueryKey, reviewId],
    queryFn: () => reviewsApi.get(reviewId!),
    enabled: Boolean(reviewId),
    refetchInterval: (query) =>
      query.state.data?.status === "queued" ||
      query.state.data?.status === "running"
        ? 5000
        : false,
    retry: false,
  })
}
