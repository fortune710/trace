import { ApiError } from "@/lib/api"

/** The server says this is gone or off limits, so cached content must not stay up. */
export function isGone(error: unknown) {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
}

/** Never shows the server's own message, which is not written for people. */
export function requestErrorDescription(error: unknown) {
  if (error instanceof ApiError && error.status === 429) {
    return error.retryAfterSeconds
      ? `Too many requests. Try again in ${error.retryAfterSeconds} seconds.`
      : "Too many requests. Try again shortly."
  }

  return "Something went wrong while fetching it. Try again in a moment."
}
