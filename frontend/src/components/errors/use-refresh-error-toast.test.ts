// @vitest-environment jsdom

import { cleanup, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useRefreshErrorToast } from "@/components/errors/use-refresh-error-toast"
import { toast } from "@/components/ui/toast"

describe("useRefreshErrorToast", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("notifies again each time another refresh fails", () => {
    const add = vi.spyOn(toast, "add").mockReturnValue("notice")
    const close = vi.spyOn(toast, "close").mockImplementation(() => undefined)
    const { rerender } = renderHook(
      ({ failed, failures }) =>
        useRefreshErrorToast(failed, failures, "Couldn't refresh", vi.fn()),
      { initialProps: { failed: true, failures: 1 } },
    )

    rerender({ failed: true, failures: 1 })
    expect(add).toHaveBeenCalledTimes(1)

    rerender({ failed: true, failures: 2 })
    expect(add).toHaveBeenCalledTimes(2)

    rerender({ failed: false, failures: 2 })
    expect(add).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(2)
  })
})
