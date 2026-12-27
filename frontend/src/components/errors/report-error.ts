import type { ErrorInfo } from "react"

import { captureAnalyticsException, logAnalytics } from "@/lib/analytics"

function normalizeCaughtError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === "string") return new Error(error)
  return new Error("Unknown render error")
}

/** Sends a render crash to PostHog: a log line, plus the exception for its stack. */
export function reportError(error: unknown, info: ErrorInfo) {
  const normalized = normalizeCaughtError(error)

  logAnalytics("error", "react_error_boundary", {
    message: normalized.message.slice(0, 200),
    source: "react_error_boundary",
  })
  captureAnalyticsException(normalized, {
    component_stack: info.componentStack?.slice(0, 2000),
    source: "react_error_boundary",
  })
}
