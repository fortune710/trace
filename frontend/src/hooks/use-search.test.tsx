// @vitest-environment jsdom

import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useSearch } from "@/hooks/use-search"
import { ApiError, searchApi, type SearchResults } from "@/lib/api"

const analytics = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  recordSessionForError: vi.fn(),
}))
vi.mock("@/lib/analytics", () => analytics)

const search = vi.spyOn(searchApi, "search")

const noResults: SearchResults = {
  projects: [],
  agents: [],
  findings: [],
  skills: [],
}

function renderSearch(initial = "") {
  const client = new QueryClient()

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }

  return renderHook(({ input }) => useSearch(input), {
    wrapper,
    initialProps: { input: initial },
  })
}

// The second step lets a request that the first one started settle: React only
// re-renders, and so sends it, once the first `act` has finished.
async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
}

describe("useSearch", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    search.mockReset()
    search.mockResolvedValue(noResults)
    analytics.trackEvent.mockClear()
    analytics.recordSessionForError.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("waits for typing to stop before sending one normalised search", async () => {
    const { result, rerender } = renderSearch()
    expect(result.current.status).toBe("idle")

    for (const input of ["au", "aut", "  auth   scout "]) {
      rerender({ input })
      await advance(100)
      expect(result.current.status).toBe("loading")
    }
    expect(search).not.toHaveBeenCalled()

    await advance(300)

    expect(search).toHaveBeenCalledOnce()
    expect(search).toHaveBeenCalledWith("auth scout")
    expect(result.current).toMatchObject({
      status: "success",
      query: "auth scout",
      results: noResults,
    })
  })

  it.each([
    ["", "idle"],
    ["   ", "idle"],
    ["a", "too-short"],
    ["😀", "too-short"],
    ["one two three four five six seven eight nine", "too-many-words"],
  ])("does not send %j", async (input, status) => {
    const { result, rerender } = renderSearch()
    rerender({ input })
    await advance(1_000)

    expect(result.current.status).toBe(status)
    expect(search).not.toHaveBeenCalled()
  })

  it("counts a search's length after normalising it, as the server does", async () => {
    const { rerender } = renderSearch()
    // One character as typed, three once normalised.
    rerender({ input: "\uFB03" })
    await advance(300)

    expect(search).toHaveBeenCalledWith("ffi")
  })

  it("never shows results that belong to different input", async () => {
    const { result, rerender } = renderSearch()
    rerender({ input: "auth" })
    await advance(300)
    expect(result.current.status).toBe("success")

    rerender({ input: "autho" })
    expect(result.current.status).toBe("loading")
  })

  it("answers a repeated search from the cache", async () => {
    const { rerender } = renderSearch()
    for (const input of ["auth", "autho", "auth"]) {
      rerender({ input })
      await advance(300)
    }

    expect(search.mock.calls).toEqual([["auth"], ["autho"]])
  })

  it("does not retry a failed search until asked", async () => {
    search.mockRejectedValueOnce(
      new ApiError(503, { error: { code: "search_unavailable" } }),
    )
    const { result, rerender } = renderSearch()
    rerender({ input: "auth" })
    await advance(10_000)

    expect(search).toHaveBeenCalledOnce()
    expect(result.current.status).toBe("error")

    act(() => {
      if (result.current.status === "error") {
        result.current.retry()
      }
    })
    await advance(1)

    expect(search).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe("success")
  })

  it("tracks each search that is sent, without its text", async () => {
    const { rerender } = renderSearch()
    for (const input of ["a", "au", "auth scout", "autho", "auth scout"]) {
      rerender({ input })
      await advance(input === "au" ? 100 : 300)
    }

    // Not the short input, the one still being typed, or the cached repeat.
    expect(analytics.trackEvent.mock.calls).toEqual([
      ["search_submitted", { query_length: 10, word_count: 2 }],
      ["search_submitted", { query_length: 5, word_count: 1 }],
    ])
    expect(analytics.recordSessionForError).not.toHaveBeenCalled()
  })

  it.each([
    [
      new ApiError(503, { error: { code: "search_unavailable" } }),
      { status: 503, error_code: "search_unavailable" },
    ],
    [
      new TypeError("Failed to fetch"),
      { status: undefined, error_code: "network_error" },
    ],
  ])("tracks and records a failed search: %s", async (error, expected) => {
    search.mockRejectedValue(error)
    const { rerender } = renderSearch()
    rerender({ input: "auth" })
    await advance(300)

    expect(analytics.trackEvent).toHaveBeenCalledWith("search_request_failed", {
      ...expected,
      query_length: 4,
      word_count: 1,
    })
    expect(analytics.recordSessionForError).toHaveBeenCalledOnce()
  })

  it("sends nothing while rate limited, then runs the current search", async () => {
    search.mockRejectedValueOnce(
      new ApiError(429, { error: { code: "rate_limited" } }, 30),
    )
    const { result, rerender } = renderSearch()
    rerender({ input: "auth" })
    await advance(300)
    expect(result.current).toMatchObject({
      status: "rate-limited",
      retryAfterSeconds: 30,
    })

    rerender({ input: "autho" })
    await advance(5_000)
    expect(result.current.status).toBe("rate-limited")
    expect(search).toHaveBeenCalledOnce()

    await advance(30_000)
    expect(search).toHaveBeenLastCalledWith("autho")
    expect(result.current.status).toBe("success")
  })

  it("waits a minute when the rate limit does not say how long", async () => {
    search.mockRejectedValueOnce(
      new ApiError(429, { error: { code: "rate_limited" } }),
    )
    const { result, rerender } = renderSearch()
    rerender({ input: "auth" })
    await advance(300)
    expect(result.current).toMatchObject({
      status: "rate-limited",
      retryAfterSeconds: undefined,
    })

    await advance(59_000)
    expect(search).toHaveBeenCalledOnce()

    await advance(2_000)
    expect(search).toHaveBeenCalledTimes(2)
  })
})
