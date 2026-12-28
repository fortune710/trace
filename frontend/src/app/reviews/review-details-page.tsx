import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom"

import { trackEvent } from "@/lib/analytics"
import { useTrackEntityOpened } from "@/hooks/use-track-entity-opened"

import { ReviewFindings } from "@/components/findings/review-findings"
import { RequestErrorState } from "@/components/errors/request-error-state"
import { isGone } from "@/components/errors/request-errors"
import { useRefreshErrorToast } from "@/components/errors/use-refresh-error-toast"
import { AppShell } from "@/components/layout/app-shell"
import { ReviewDetailsPageSkeleton } from "@/components/reviews/review-details-page-skeleton"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/toast"
import { useProject } from "@/hooks/use-projects"
import { useCancelReview, useReview } from "@/hooks/use-reviews"
import type { Review } from "@/lib/api"

function displaySourceKind(kind: "github" | "local") {
  return kind === "github" ? "GitHub" : "Local folder"
}

function displaySkills(skills: Array<string | Record<string, unknown>>) {
  return skills
    .map((skill) => {
      if (typeof skill === "string") return skill
      if (typeof skill.name === "string" && skill.name.trim()) return skill.name
      if (typeof skill.id === "string" && skill.id.trim()) return skill.id
      return "Configured skill"
    })
    .join(", ")
}

const reviewStatusDescriptions = {
  queued: "This review is waiting for the selected reviewers to start.",
  running: "The selected reviewers are checking the source now.",
  completed: "The selected reviewers have finished this review.",
  failed: "This review could not be completed.",
  cancelled: "This review was cancelled before it finished.",
}

const waitingForDeviceDescription =
  "This review is paused. Open Trace on the computer that holds this folder to continue it."

const reviewStatusBadgeBaseClassName = "h-auto rounded-sm px-1.5 py-0.5 text-sm font-semibold"

function reviewStatusBadgeClassName(status: Review["status"]) {
  switch (status) {
    case "completed":
      return "bg-green-500/15 text-green-700 dark:text-green-300"
    case "running":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300"
    case "failed":
      return "bg-red-500/15 text-red-700 dark:text-red-300"
    case "queued":
      return "bg-blue-500/15 text-blue-700 dark:text-blue-300"
    case "cancelled":
      return "bg-muted text-muted-foreground"
  }
}

function reviewStatusLabel(status: Review["status"]) {
  return `${status.slice(0, 1).toUpperCase()}${status.slice(1)}`
}

export function ReviewDetailsPage() {
  const { reviewId } = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const review = useReview(reviewId)
  const cancelReview = useCancelReview()
  const project = useProject(review.data?.project_id)
  const activeTab =
    searchParams.get("tab") === "findings" ? "findings" : "overview"
  const reviewLabel = review.data ? `Review ${review.data.id.slice(0, 8)}` : "Review"
  const projectPath = review.data
    ? `/projects/${encodeURIComponent(review.data.project_id)}`
    : null

  const openedReview = review.data
  useTrackEntityOpened(openedReview?.id, () => {
    if (!openedReview) return
    trackEvent("review_opened", {
      review_id: openedReview.id,
      status: openedReview.status,
    })
  })

  const failed = review.isError && (!review.data || isGone(review.error))
  useRefreshErrorToast(
    review.isError && !failed,
    review.errorUpdateCount,
    "Couldn't refresh this review",
    () => void review.refetch(),
  )

  if (failed) {
    return (
      <AppShell>
        <section className="mx-auto w-full max-w-6xl px-6 py-8 md:px-10 md:py-10">
          <RequestErrorState
            error={review.error}
            title="Couldn't load this review"
            notFound={{
              title: "Review not found",
              backTo: "/projects",
              backLabel: "Back to projects",
            }}
            onRetry={() => void review.refetch()}
          />
        </section>
      </AppShell>
    )
  }

  return (
    <AppShell>
      <section className="mx-auto w-full max-w-6xl px-6 py-8 md:px-10 md:py-10">
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbLink render={<Link to="/projects" />}>
                Projects
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              {projectPath ? (
                <BreadcrumbLink render={<Link to={projectPath} />}>
                  {project.data?.name ?? "Project"}
                </BreadcrumbLink>
              ) : (
                <span>Project</span>
              )}
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{reviewLabel}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>

        {review.isLoading ? (
          <ReviewDetailsPageSkeleton />
        ) : null}
        {review.data ? (
          <div className="mt-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h1 className="text-xl font-medium tracking-tight">
                  {reviewLabel}
                </h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  {review.data.waiting_for_device
                    ? waitingForDeviceDescription
                    : reviewStatusDescriptions[review.data.status]}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {review.data.waiting_for_device ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={cancelReview.isPending}
                    onClick={() =>
                      cancelReview.mutate(review.data.id, {
                        onError: () =>
                          toast.add({
                            type: "error",
                            title: "Review could not be cancelled",
                            description: "Try again.",
                          }),
                      })
                    }
                  >
                    Cancel review
                  </Button>
                ) : null}
                <Button
                  type="button"
                  onClick={() =>
                    navigate(`/projects/${review.data.project_id}?startReview=1`)
                  }
                >
                  Start another review
                </Button>
              </div>
            </div>

            {review.data.warnings?.includes("remediation_generation_incomplete") ? (
              <p
                className="mt-4 text-sm text-muted-foreground"
                role="status"
              >
                Findings are saved. Automated changes are unavailable for {review.data.remediation_generation_failed_count} finding(s); see each finding for details.
              </p>
            ) : null}

            <dl
              className="mt-8 grid grid-cols-1 gap-x-6 gap-y-5 text-sm sm:grid-cols-2 md:grid-cols-4"
            >
              <div className="min-w-0">
                <dt className="text-muted-foreground">Status</dt>
                <dd className="mt-1">
                  <Badge
                    className={`${reviewStatusBadgeBaseClassName} ${reviewStatusBadgeClassName(review.data.status)}`}
                  >
                    {review.data.waiting_for_device
                      ? "Waiting for your computer"
                      : reviewStatusLabel(review.data.status)}
                  </Badge>
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Source</dt>
                <dd className="mt-1 text-foreground">
                  {displaySourceKind(review.data.source_snapshot.source_kind)}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Source identifier</dt>
                <dd className="mt-1 break-all font-mono text-foreground">
                  {review.data.source_snapshot.source_identifier}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Captured</dt>
                <dd className="mt-1 text-foreground">
                  {new Date(review.data.source_snapshot.captured_at).toLocaleString()}
                </dd>
              </div>
            </dl>

            <div
              className="mt-8 border-b border-border"
              role="tablist"
              aria-label="Review content"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "overview"}
                onClick={() => setSearchParams({})}
                className={`mr-5 border-b-2 px-1 pb-3 text-sm ${
                  activeTab === "overview"
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground"
                }`}
              >
                Overview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "findings"}
                onClick={() => setSearchParams({ tab: "findings" })}
                className={`border-b-2 px-1 pb-3 text-sm ${
                  activeTab === "findings"
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground"
                }`}
              >
                Findings
              </button>
            </div>

            {activeTab === "overview" ? (
              <section
                className="mt-8"
                role="tabpanel"
                aria-label="Overview"
              >
                <h2 className="text-base font-medium">Reviewers</h2>
                <div className="mt-3 grid gap-3">
                  {review.data.agents.map((agent) => (
                    <article
                      key={agent.assignment_id}
                      className="rounded-lg border border-border bg-card p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="font-medium">{agent.name}</h3>
                        <Badge
                          variant="outline"
                          className="capitalize"
                        >
                          {agent.review_category}
                        </Badge>
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {agent.model_provider}/{agent.model_name}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Configuration version {agent.configuration_version} ·{" "}
                        {agent.status}
                      </p>
                      {agent.personality ? (
                        <p className="mt-3 text-sm text-muted-foreground">
                          {agent.personality}
                        </p>
                      ) : null}
                      {agent.skills.length > 0 ? (
                        <p className="mt-3 text-xs text-muted-foreground">
                          Snapshot skills: {displaySkills(agent.skills)}
                        </p>
                      ) : null}
                    </article>
                  ))}
                </div>
              </section>
            ) : (
              <div
                className="mt-8"
                role="tabpanel"
                aria-label="Findings"
              >
                <ReviewFindings review={review.data} />
              </div>
            )}
          </div>
        ) : null}
      </section>
    </AppShell>
  )
}
