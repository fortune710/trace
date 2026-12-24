// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useSession } from "@/hooks/use-session"
import { clearDesktopCsrfToken } from "@/lib/desktop-auth-state"
import type { DesktopRequest } from "@/lib/desktop-http"

const invoke = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke }))
vi.mock("@/lib/desktop-telemetry", () => ({
  desktopTelemetry: { record: vi.fn() },
}))

const session = {
  user_id: "user-1",
  session_id: "session-1",
  automatic_pull_requests: false,
}

function reply(status: number, body: unknown) {
  return {
    status,
    body: JSON.stringify(body),
    retryAfter: null,
    requestId: null,
  }
}

function requests() {
  const calls = invoke.mock.calls as Array<
    [string, { request: DesktopRequest }]
  >

  return calls.map(([, { request }]) => ({
    path: request.path,
    csrf: request.headers["x-csrf-token"] ?? null,
  }))
}

function renderSession() {
  const client = new QueryClient()

  return renderHook(() => useSession(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

describe("desktop session after a restart", () => {
  beforeEach(() => {
    invoke.mockReset()
    // A restart empties memory. Only the cookies Rust saved remain.
    clearDesktopCsrfToken()
  })

  afterEach(() => {
    cleanup()
  })

  it("refreshes an expired session with a CSRF token from the API", async () => {
    invoke
      .mockResolvedValueOnce(reply(401, {}))
      .mockResolvedValueOnce(reply(200, { csrf_token: "saved-token" }))
      .mockResolvedValueOnce(
        reply(200, { message: "Session refreshed.", csrf_token: "new-token" }),
      )
      .mockResolvedValueOnce(reply(200, session))

    const { result } = renderSession()

    await waitFor(() => expect(result.current.data).toEqual(session))
    expect(requests()).toEqual([
      { path: "/auth/session", csrf: null },
      { path: "/auth/csrf", csrf: null },
      { path: "/auth/refresh", csrf: "saved-token" },
      { path: "/auth/session", csrf: null },
    ])
  })

  it("is signed out when no saved session remains", async () => {
    invoke.mockResolvedValue(reply(401, {}))

    const { result } = renderSession()

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toBeNull()
    expect(requests().map((request) => request.path)).toEqual([
      "/auth/session",
      "/auth/csrf",
    ])
  })
})
