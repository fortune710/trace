// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useLogout, useSession } from "@/hooks/use-session"
import { toast } from "@/components/ui/toast"
import { authApi } from "@/lib/api"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import { clearDesktopCsrfToken } from "@/lib/desktop-auth-state"
import type { DesktopRequest } from "@/lib/desktop-http"
import type { DesktopCache } from "@/lib/query-cache"
import { apiRequestsReleased, holdApiRequests } from "@/lib/session-gate"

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

describe("desktop session when the server cannot answer", () => {
  beforeEach(() => {
    invoke.mockReset()
    clearDesktopCsrfToken()
  })

  afterEach(() => {
    cleanup()
  })

  // The session has expired, and then this answers the refresh.
  function refreshAnswers(refresh: () => Promise<unknown>) {
    invoke
      .mockResolvedValueOnce(reply(401, {}))
      .mockResolvedValueOnce(reply(200, { csrf_token: "saved-token" }))
      .mockImplementationOnce(refresh)
  }

  it.each([
    ["the connection drops", () => Promise.reject("connection lost")],
    ["it is busy", async () => reply(429, {})],
    ["it fails", async () => reply(503, {})],
  ])("is an error, not signed out, when %s during the refresh", async (_name, refresh) => {
    refreshAnswers(refresh)

    const { result } = renderSession()

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
  })

  it("is signed out when the refresh is refused", async () => {
    refreshAnswers(async () => reply(401, {}))

    const { result } = renderSession()

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toBeNull()
  })

  it.each([
    ["is confirmed", async () => reply(200, session)],
    ["cannot be checked", () => Promise.reject("offline")],
  ])("lets held requests go once the session %s", async (_name, answer) => {
    invoke.mockImplementation(answer)
    holdApiRequests()

    renderSession()

    await waitFor(() => expect(apiRequestsReleased()).toBeUndefined())
  })
})

describe("desktop logout", () => {
  beforeEach(() => {
    invoke.mockReset()
    clearDesktopCsrfToken()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function logOut(signOut: () => Promise<void>) {
    const client = new QueryClient()
    client.setQueryData(["auth", "session"], session)

    const { result } = renderHook(() => useLogout(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <DesktopCacheContext value={{ signOut } as unknown as DesktopCache}>
            {children}
          </DesktopCacheContext>
        </QueryClientProvider>
      ),
    })
    const settled = vi.fn()
    act(() => result.current.mutate(undefined, { onSettled: settled }))

    return { client, settled }
  }

  it.each([
    ["succeeds", () => Promise.resolve()],
    ["cannot reach the server", () => Promise.reject(new TypeError("offline"))],
  ])("removes cached data when it %s", async (_name, respond) => {
    vi.spyOn(authApi, "logout").mockImplementation(respond)
    const signOut = vi.fn(async () => undefined)

    const { client, settled } = logOut(signOut)

    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(signOut).toHaveBeenCalledOnce()
    expect(client.getQueryData(["auth", "session"])).toBeNull()
  })

  // Quitting on the sign-in page must leave nothing behind.
  it("is not finished until the disk is clean", async () => {
    vi.spyOn(authApi, "logout").mockResolvedValue(undefined)
    let finish!: () => void
    const signOut = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    )

    const { client, settled } = logOut(signOut)
    await waitFor(() => expect(signOut).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(settled).not.toHaveBeenCalled()
    expect(client.getQueryData(["auth", "session"])).toEqual(session)
    finish()
    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(client.getQueryData(["auth", "session"])).toBeNull()
  })

  it("is not finished until a second try has cleaned the disk", async () => {
    vi.spyOn(authApi, "logout").mockResolvedValue(undefined)
    const notice = vi.spyOn(toast, "add")
    let finish!: () => void
    const signOut = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("busy"))
      .mockImplementation(
        () => new Promise<void>((resolve) => (finish = resolve)),
      )

    const { client, settled } = logOut(signOut)
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(settled).not.toHaveBeenCalled()
    expect(client.getQueryData(["auth", "session"])).toEqual(session)
    finish()
    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(notice).not.toHaveBeenCalled()
  })

  it("signs out, and says the data may remain, when the disk cannot be cleaned", async () => {
    vi.spyOn(authApi, "logout").mockResolvedValue(undefined)
    const notice = vi.spyOn(toast, "add")
    const signOut = vi.fn(() => Promise.reject(new Error("busy")))

    const { client, settled } = logOut(signOut)

    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(signOut).toHaveBeenCalledTimes(2)
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Saved data may still be on this device",
        // It stays until dismissed.
        timeout: 0,
      }),
    )
    expect(client.getQueryData(["auth", "session"])).toBeNull()
  })

  it("offers to try again, but not once someone has signed in", async () => {
    vi.spyOn(authApi, "logout").mockResolvedValue(undefined)
    const notice = vi.spyOn(toast, "add")
    const signOut = vi.fn(() => Promise.reject(new Error("busy")))

    const { client, settled } = logOut(signOut)
    await waitFor(() => expect(settled).toHaveBeenCalled())
    const retry = () =>
      notice.mock.calls[0][0].actionProps!.onClick!({} as never)

    retry()
    // A retry that fails too says so again.
    await waitFor(() => expect(notice).toHaveBeenCalledTimes(2))
    expect(signOut).toHaveBeenCalledTimes(4)

    client.setQueryData(["auth", "session"], session)
    retry()
    expect(signOut).toHaveBeenCalledTimes(4)
  })
})
