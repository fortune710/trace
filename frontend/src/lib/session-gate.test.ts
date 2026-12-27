import { afterEach, describe, expect, it, vi } from "vitest"

import {
  apiRequestsReleased,
  holdApiRequests,
  releaseApiRequests,
} from "@/lib/session-gate"

afterEach(releaseApiRequests)

describe("session gate", () => {
  it("holds nothing unless asked to", () => {
    expect(apiRequestsReleased()).toBeUndefined()
  })

  it("holds until released, however often it is asked", async () => {
    holdApiRequests()
    holdApiRequests()
    const sent = vi.fn()
    const waiting = apiRequestsReleased()?.then(sent)

    await Promise.resolve()
    expect(sent).not.toHaveBeenCalled()

    releaseApiRequests()
    await waiting

    expect(sent).toHaveBeenCalled()
    expect(apiRequestsReleased()).toBeUndefined()
  })
})
