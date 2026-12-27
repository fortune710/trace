/**
 * The desktop app shows cached pages before the session is checked. Their
 * requests wait here, or they would be sent with an expired access token.
 */
let held: Promise<void> | undefined
let release: (() => void) | undefined

export function holdApiRequests() {
  held ??= new Promise((resolve) => {
    release = resolve
  })
}

export function releaseApiRequests() {
  release?.()
  held = undefined
  release = undefined
}

/** Undefined when requests may be sent at once. */
export function apiRequestsReleased() {
  return held
}
