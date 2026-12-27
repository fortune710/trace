// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AuthenticatedOnly } from "@/app/auth/route-guards"
import { SessionBoundary } from "@/components/auth/session-boundary"
import { useSession } from "@/hooks/use-session"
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

function Page() {
  // Pages read the session too, which must not set off more checks.
  useSession()
  return <p>protected page</p>
}

function renderGuard(rememberedAccountId?: string) {
  const cache = rememberedAccountId
    ? ({ rememberedAccountId: () => rememberedAccountId } as DesktopCache)
    : null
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

  beforeEach(() => {
    check.mockReset()
  })

  afterEach(() => {
    cleanup()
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

    await waitFor(() => expect(check).toHaveBeenCalled())
    expect(screen.getByText("protected page")).toBeTruthy()
  })
})
