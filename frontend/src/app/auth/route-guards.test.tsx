// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AuthenticatedOnly } from "@/app/auth/route-guards"
import { SessionBoundary } from "@/components/auth/session-boundary"
import { useLogout, useSession } from "@/hooks/use-session"
import { authApi } from "@/lib/api"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import type { DesktopCache } from "@/lib/query-cache"

vi.mock("@/hooks/use-notifications", () => ({
  NotificationStream: () => null,
}))

const session = {
  user_id: "account-a",
  session_id: "session-a",
  automatic_pull_requests: false,
}

// Leaves the page the way the account menu does.
function LogOut() {
  const logout = useLogout()
  const navigate = useNavigate()
  return (
    <button
      type="button"
      onClick={() =>
        logout.mutate(undefined, {
          onSuccess: () => navigate("/sign-in", { replace: true }),
        })
      }
    >
      Log Out
    </button>
  )
}

function Page() {
  // Pages read the session too, which must not set off more checks.
  const session = useSession()
  return (
    <>
      <p>protected page</p>
      {session.data ? <p>confirmed</p> : null}
      <LogOut />
    </>
  )
}

function fakeCache(accountId?: string, loading = false) {
  let state = { accountId, loading }
  const listeners = new Set<() => void>()
  const cache = {
    rememberedAccountId: () => state.accountId,
    signOut: () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    isLoading: () => state.loading,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as DesktopCache
  return {
    cache,
    finishLoading(found?: string) {
      act(() => {
        state = { accountId: found, loading: false }
        listeners.forEach((listener) => listener())
      })
    },
  }
}

function renderGuard(
  rememberedAccountId?: string,
  cache: DesktopCache | null = rememberedAccountId
    ? fakeCache(rememberedAccountId).cache
    : null,
) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DesktopCacheContext value={cache}>
        <MemoryRouter initialEntries={["/projects"]}>
          <SessionBoundary>
            <Routes>
              <Route path="/sign-in" element={<p>sign-in page</p>} />
              <Route element={<AuthenticatedOnly />}>
                <Route path="/projects" element={<Page />} />
              </Route>
            </Routes>
          </SessionBoundary>
        </MemoryRouter>
      </DesktopCacheContext>
    </QueryClientProvider>,
  )
}

describe("AuthenticatedOnly with cached data", () => {
  const check = vi.spyOn(authApi, "session")
  const logout = vi.spyOn(authApi, "logout")

  beforeEach(() => {
    check.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    sessionStorage.clear()
  })

  it("shows the page while the session is still being checked", () => {
    check.mockImplementation(() => new Promise(() => undefined))

    renderGuard("account-a")

    expect(screen.getByText("protected page")).toBeTruthy()
  })

  it("stays on the page when the server cannot be reached, without repeating the check endlessly", async () => {
    check.mockRejectedValue(new TypeError("offline"))

    renderGuard("account-a")
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(screen.getByText("protected page")).toBeTruthy()
    expect(check.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it("goes to sign-in, without the expired dialog, when the server says signed out", async () => {
    check.mockResolvedValue(null as never)

    renderGuard("account-a")

    await waitFor(() => expect(screen.getByText("sign-in page")).toBeTruthy())
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("waits for the check when no account is remembered", () => {
    check.mockImplementation(() => new Promise(() => undefined))

    renderGuard()

    expect(screen.queryByText("protected page")).toBeNull()
  })

  it("keeps the page once the session is confirmed", async () => {
    check.mockResolvedValue(session)

    renderGuard("account-a")

    await waitFor(() => expect(screen.getByText("confirmed")).toBeTruthy())
    expect(screen.getByText("protected page")).toBeTruthy()
  })

  // The next person to sign in must not be sent to this one's page.
  it("logs out without remembering the page, though the wipe takes a while", async () => {
    check.mockResolvedValue(session)
    logout.mockResolvedValue(undefined)
    renderGuard("account-a")
    await waitFor(() => expect(screen.getByText("confirmed")).toBeTruthy())
    check.mockResolvedValue(null as never)

    fireEvent.click(screen.getByRole("button", { name: "Log Out" }))

    await waitFor(() => expect(screen.getByText("sign-in page")).toBeTruthy())
    expect(sessionStorage.getItem("trace.auth.return_to")).toBeNull()
  })

  it("offers a retry rather than waiting for good on a disk that never answers", async () => {
    vi.useFakeTimers()
    check.mockRejectedValue(new TypeError("offline"))
    const loading = fakeCache(undefined, true)
    renderGuard(undefined, loading.cache)
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    const checks = check.mock.calls.length

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await act(() => vi.advanceTimersByTimeAsync(100))

    expect(check.mock.calls.length).toBeGreaterThan(checks)
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy()
    // The disk answering at last still shows the page.
    loading.finishLoading("account-a")
    expect(screen.getByText("protected page")).toBeTruthy()
  })

  it("shows the page when a slow load finishes during the check", () => {
    check.mockImplementation(() => new Promise(() => undefined))
    const loading = fakeCache(undefined, true)
    renderGuard(undefined, loading.cache)

    loading.finishLoading("account-a")

    expect(screen.getByText("protected page")).toBeTruthy()
  })

  it.each([
    ["shows the page", "account-a", "protected page"],
    ["goes to sign-in", undefined, "sign-in page"],
  ])(
    "waits for a slow load when the server is unreachable, then %s",
    async (_name, found, shown) => {
      check.mockRejectedValue(new TypeError("offline"))
      const loading = fakeCache(undefined, true)
      renderGuard(undefined, loading.cache)
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
      expect(screen.queryByText("sign-in page")).toBeNull()

      loading.finishLoading(found)

      await waitFor(() => expect(screen.getByText(shown)).toBeTruthy())
    },
  )
})
