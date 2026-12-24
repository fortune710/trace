import { beforeEach, describe, expect, it, vi } from "vitest"

import { logAnalytics } from "@/lib/analytics/client"
import { ApiError } from "@/lib/api"
import { LocalSourceSnapshotError } from "@/lib/local-source-snapshot"
import {
  logReviewStartFailure,
  ReviewStartError,
  type ReviewStartStage,
} from "@/lib/review-start-failure"

vi.mock("@/lib/analytics/client", () => ({
  logAnalytics: vi.fn(),
}))

describe("logReviewStartFailure", () => {
  beforeEach(() => {
    vi.mocked(logAnalytics).mockClear()
  })

  it.each<[ReviewStartStage, unknown, string]>([
    ["precheck", new ReviewStartError("signed_out", "x"), "signed_out"],
    [
      "snapshot",
      new LocalSourceSnapshotError("x", "snapshot_access_not_granted"),
      "snapshot_access_not_granted",
    ],
    ["submit", new ApiError(413, {}), "request_too_large"],
    ["local_lookup", new Error("x"), "local_database_failed"],
    ["submit", new TypeError("x"), "network_unreachable"],
    ["submit", new Error("x"), "unexpected_error"],
  ])("labels a %s failure", (stage, error, reason) => {
    logReviewStartFailure(error, {
      stage,
      source: "local",
      projectId: "project-1",
      agentCount: 1,
    })

    expect(logAnalytics).toHaveBeenCalledWith(
      "error",
      "review_start_failed",
      expect.objectContaining({ stage, reason }),
    )
  })
})
