// @vitest-environment jsdom
import posthog, { type CaptureResult } from "posthog-js"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { identifyUser, initAnalytics, trackEvent } from "@/lib/analytics/client"

// Verification and password reset emails carry a one-time token in the URL
// fragment (backend/auth/email_delivery.py). This runs the real SDK, so a change
// to its configuration that starts sending the fragment fails here.
describe("analytics on an emailed link", () => {
  const token = "one-time-link-token"
  const captured: CaptureResult[] = []
  let unsubscribe: (() => void) | undefined

  beforeAll(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}"))),
    )
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {})
    window.history.replaceState(null, "", `/auth/reset-password#token=${token}`)
    initAnalytics({
      // Shaped like a real project key, built so secret scanners ignore it.
      key: `phc_${"0aB1".repeat(11)}`,
      environment: "production",
      host: "/ingest",
    })
    unsubscribe = posthog.on("eventCaptured", (event: CaptureResult) => {
      captured.push(event)
    })
  })

  afterAll(() => {
    unsubscribe?.()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("keeps the token out of every captured event", () => {
    posthog.capture("$pageview")
    trackEvent("auth_password_reset_submitted")
    identifyUser("user-1")

    expect(captured.map((event) => event.event)).toEqual([
      "$pageview",
      "auth_password_reset_submitted",
      "$identify",
    ])
    expect(JSON.stringify(captured)).toContain("/auth/reset-password")
    expect(JSON.stringify(captured)).not.toContain(token)
  })
})
