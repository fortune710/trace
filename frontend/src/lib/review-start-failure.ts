import { logAnalytics } from "@/lib/analytics/client"
import { ApiError } from "@/lib/api"
import { desktopTelemetry } from "@/lib/desktop-telemetry"
import { LocalSourceSnapshotError } from "@/lib/local-source-snapshot"

export type ReviewStartStage =
  | "precheck"
  | "local_lookup"
  | "project_registration"
  | "local_record_update"
  | "snapshot"
  | "submit"

export class ReviewStartError extends Error {
  readonly reason: string

  constructor(reason: string, message: string) {
    super(message)
    this.name = "ReviewStartError"
    this.reason = reason
  }
}

type ReviewStartContext = {
  stage: ReviewStartStage
  source: string
  projectId: string
  agentCount: number
  userId?: string
}

function failureReason(error: unknown, stage: ReviewStartStage) {
  if (
    error instanceof ReviewStartError ||
    error instanceof LocalSourceSnapshotError
  ) {
    return error.reason
  }
  if (error instanceof ApiError) {
    return error.status === 413 ? "request_too_large" : error.code
  }
  if (stage === "local_lookup" || stage === "local_record_update") {
    return "local_database_failed"
  }
  // fetch rejects with a TypeError when no response arrives at all.
  if (error instanceof TypeError) {
    return "network_unreachable"
  }
  return "unexpected_error"
}

export function logReviewStartFailure(
  error: unknown,
  context: ReviewStartContext,
) {
  const reason = failureReason(error, context.stage)
  const apiError = error instanceof ApiError ? error : undefined

  logAnalytics("error", "review_start_failed", {
    stage: context.stage,
    reason,
    source: context.source,
    project_id: context.projectId,
    agent_count: context.agentCount,
    http_status: apiError?.status ?? null,
    server_request_id: apiError?.requestId ?? null,
  })
  void desktopTelemetry.record({
    event: "review.start.failed",
    stage: context.stage,
    errorCode: reason,
    httpStatus: apiError?.status,
    serverRequestId: apiError?.requestId,
    userId: context.userId,
  })
}
