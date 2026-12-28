// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DeviceTools } from "@/components/device-tools"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { desktopReviews } from "@/lib/device-tools/desktop"
import type { DeviceToolStatus } from "@/lib/device-tools/service"

vi.mock("@/hooks/use-runtime-environment", () => ({
  useRuntimeEnvironment: vi.fn(),
}))
vi.mock("@/hooks/use-session", () => ({ useSession: vi.fn() }))
vi.mock("@/lib/device-tools/desktop", () => ({ desktopReviews: vi.fn() }))

const mockedRuntime = vi.mocked(useRuntimeEnvironment)
const mockedSession = vi.mocked(useSession)
const mockedReviews = vi.mocked(desktopReviews)

function fakeReviews(initial: Partial<DeviceToolStatus> = {}) {
  let status: DeviceToolStatus = {
    state: "off",
    reading: 0,
    reviews: 0,
    ...initial,
  }
  const subscribers = new Set<() => void>()
  const service = {
    status: () => status,
    subscribe: (subscriber: () => void) => {
      subscribers.add(subscriber)
      return () => {
        subscribers.delete(subscriber)
      }
    },
    resume: vi.fn(async () => undefined),
    checkEnded: vi.fn(async () => 0),
    stopReviews: vi.fn(async () => undefined),
  }
  const setAccount = vi.fn()
  mockedReviews.mockReturnValue({
    service,
    setAccount,
  } as unknown as ReturnType<typeof desktopReviews>)
  return {
    service,
    setAccount,
    set(next: Partial<DeviceToolStatus>) {
      status = { ...status, ...next }
      subscribers.forEach((subscriber) => subscriber())
    },
  }
}

describe("DeviceTools", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockedRuntime.mockReturnValue({ kind: "tauri", isTauri: true, isWeb: false })
    mockedSession.mockReturnValue({
      data: { user_id: "account-a" },
    } as ReturnType<typeof useSession>)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("does nothing in a web browser", () => {
    mockedRuntime.mockReturnValue({ kind: "web", isTauri: false, isWeb: true })

    const { container } = render(<DeviceTools />)

    expect(mockedReviews).not.toHaveBeenCalled()
    expect(container.textContent).toBe("")
  })

  it("picks up unfinished reviews for the account that is signed in", () => {
    const { service, setAccount } = fakeReviews()

    const { container } = render(<DeviceTools />)

    expect(setAccount).toHaveBeenCalledWith("account-a")
    expect(service.resume).toHaveBeenCalled()
    expect(container.textContent).toBe("")
  })

  it("lets go of the account when signed out", () => {
    const { service, setAccount } = fakeReviews()
    mockedSession.mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useSession>)

    render(<DeviceTools />)

    expect(setAccount).toHaveBeenCalledWith(undefined)
    expect(service.resume).not.toHaveBeenCalled()
  })

  it("says it is answering a local review, with a way to stop", () => {
    const reviews = fakeReviews()
    render(<DeviceTools />)

    act(() => reviews.set({ state: "connected", reviews: 1 }))

    expect(screen.getByRole("status").textContent).toMatch(
      /reading files for a local review/i,
    )
    fireEvent.click(screen.getByRole("button", { name: "Stop review" }))
    expect(reviews.service.stopReviews).toHaveBeenCalled()

    act(() => reviews.set({ state: "connected", reviews: 0 }))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("says when the connection is being retried", () => {
    const reviews = fakeReviews({ state: "waiting", reviews: 2 })

    render(<DeviceTools />)

    expect(screen.getByRole("status").textContent).toMatch(/reconnecting/i)
    expect(screen.getByRole("button", { name: "Stop reviews" })).toBeTruthy()
    expect(reviews.service.stopReviews).not.toHaveBeenCalled()
  })

  it("marks the notice so the page can leave room under it", () => {
    fakeReviews({ state: "connected", reviews: 1 })

    render(<DeviceTools />)

    // index.css reserves the space; tests are handed no styles to check.
    expect(screen.getByRole("status").getAttribute("data-slot")).toBe(
      "device-notice",
    )
  })

  it("asks now and then whether its reviews have ended", () => {
    vi.useFakeTimers()
    const reviews = fakeReviews({ state: "connected", reviews: 1 })
    reviews.service.checkEnded.mockResolvedValue(1)
    render(<DeviceTools />)

    act(() => vi.advanceTimersByTime(30_000))
    expect(reviews.service.checkEnded).toHaveBeenCalledTimes(1)

    act(() => reviews.set({ reviews: 0 }))
    act(() => vi.advanceTimersByTime(90_000))
    expect(reviews.service.checkEnded).toHaveBeenCalledTimes(1)
  })
})
