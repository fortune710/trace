// @vitest-environment jsdom
import posthog, { type CaptureResult } from "posthog-js"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import {
  initAnalytics,
  resetAnalytics,
  trackEvent,
} from "@/lib/analytics/client"

// Runs the real SDK, so a sanitizer rule that rewrites a property PostHog needs
// for ingestion fails here even though the mocked client tests still pass.
describe("analytics client with the real PostHog SDK", () => {
  // Shaped like a real project key, built so secret scanners ignore it.
  const key = `phc_${"0aB1".repeat(11)}`
  const captured: CaptureResult[] = []
  let unsubscribe: (() => void) | undefined

  beforeAll(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}"))),
    )
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {})
    initAnalytics({ key, environment: "production", host: "/ingest" })
    unsubscribe = posthog.on("eventCaptured", (event: CaptureResult) => {
      captured.push(event)
    })
  })

  afterAll(() => {
    unsubscribe?.()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("sends events with the project key intact", () => {
    trackEvent("auth_logout_clicked")

    const event = captured.find((item) => item.event === "auth_logout_clicked")
    expect(event?.properties.token).toBe(key)
  })

  it("tags events with the runtime platform", () => {
    posthog.capture("$pageview")

    const event = captured.find((item) => item.event === "$pageview")
    expect(event?.properties.platform).toBe("web")
    expect(event?.properties).not.toHaveProperty("native_os_version")
  })

  it("reports tauri and the real OS version inside the desktop webview", () => {
    vi.stubGlobal("isTauri", true)
    // What the Tauri OS plugin injects before any page script runs.
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { version: "27.2.1" })
    resetAnalytics()
    trackEvent("auth_sign_in_submitted")

    const event = captured.find((item) => item.event === "auth_sign_in_submitted")
    expect(event?.properties.platform).toBe("tauri")
    expect(event?.properties.native_os_version).toBe("27.2.1")
  })
})
