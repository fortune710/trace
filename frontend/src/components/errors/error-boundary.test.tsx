// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ErrorBoundary } from "@/components/errors/error-boundary"
import { captureAnalyticsException, logAnalytics } from "@/lib/analytics"

vi.mock("@/lib/analytics", () => ({
  captureAnalyticsException: vi.fn(),
  logAnalytics: vi.fn(),
}))

function Page({ crashes }: { crashes: boolean }) {
  if (crashes) throw new Error("render failed")
  return <p>Page content</p>
}

function boundary(resetKey: string, crashes: boolean) {
  return (
    <ErrorBoundary
      resetKey={resetKey}
      fallback={<p>Something went wrong</p>}
    >
      <Page crashes={crashes} />
    </ErrorBoundary>
  )
}

describe("ErrorBoundary", () => {
  beforeEach(() => {
    // React reports the caught error to the console as well.
    vi.spyOn(console, "error").mockImplementation(() => undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it("shows the fallback and logs the crash to PostHog", () => {
    render(boundary("/projects", true))

    expect(screen.getByText("Something went wrong")).toBeTruthy()
    expect(logAnalytics).toHaveBeenCalledWith("error", "react_error_boundary", {
      message: "render failed",
      source: "react_error_boundary",
    })
    expect(captureAnalyticsException).toHaveBeenCalledOnce()
  })

  it("tries again after moving to another page", () => {
    const { rerender } = render(boundary("/projects", true))

    rerender(boundary("/projects", false))
    expect(screen.getByText("Something went wrong")).toBeTruthy()

    rerender(boundary("/agents", false))
    expect(screen.getByText("Page content")).toBeTruthy()
  })
})
