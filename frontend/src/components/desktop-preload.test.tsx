// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { cleanup, render, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopPreload } from "@/components/desktop-preload"
import { useAgents } from "@/hooks/use-agents"
import { useNotifications } from "@/hooks/use-notifications"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { agentsApi, notificationsApi, projectsApi } from "@/lib/api"

vi.mock("@/hooks/use-runtime-environment", () => ({ useRuntimeEnvironment: vi.fn() }))
vi.mock("@/hooks/use-session", () => ({ useSession: vi.fn() }))
vi.mock("@/lib/local-projects-database", () => ({
  getLocalProjectsDatabase: vi.fn(async () => ({
    list: async () => [],
    replaceApiCache: async () => undefined,
    markApiCache: async () => undefined,
  })),
}))

const agents = { items: [{ id: "agent-a" }], next_offset: null }
const notifications = { items: [], unread_count: 2, next_offset: null }

const listProjects = vi.spyOn(projectsApi, "list")
const listAgents = vi.spyOn(agentsApi, "list")
const listNotifications = vi.spyOn(notificationsApi, "list")

function signedInAs(userId: string | null | undefined) {
  vi.mocked(useSession).mockReturnValue({
    data: userId ? { user_id: userId } : userId,
    isPending: userId === undefined,
  } as ReturnType<typeof useSession>)
}

function onRuntime(kind: "tauri" | "web") {
  vi.mocked(useRuntimeEnvironment).mockReturnValue({
    kind,
    isTauri: kind === "tauri",
    isWeb: kind === "web",
  })
}

function setUp(client = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      {children}
    </QueryClientProvider>
  )
  const view = render(<DesktopPreload />, { wrapper })
  return {
    client,
    wrapper,
    update: () => view.rerender(<DesktopPreload />),
  }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20))

beforeEach(() => {
  onRuntime("tauri")
  signedInAs("account-a")
  listProjects.mockReset().mockResolvedValue({ items: [], next_offset: null })
  listAgents.mockReset().mockResolvedValue(agents as never)
  listNotifications.mockReset().mockResolvedValue(notifications as never)
})

afterEach(() => {
  cleanup()
})

describe("DesktopPreload", () => {
  it("syncs the projects and fetches agents and notifications once signed in", async () => {
    setUp()

    await waitFor(() => expect(listProjects).toHaveBeenCalled())
    expect(listAgents).toHaveBeenCalledWith({ page: 1, pageSize: 9, includeDisabled: true })
    expect(listNotifications).toHaveBeenCalledWith({ page: 1, pageSize: 20 })
  })

  it("gives the agents and notifications pages their results", async () => {
    const { wrapper } = setUp()
    await settled()

    const page = renderHook(
      () => ({ agents: useAgents(1), notifications: useNotifications() }),
      { wrapper },
    )

    expect(page.result.current.agents.agents).toEqual(agents.items)
    expect(page.result.current.notifications.unreadCount).toBe(2)
  })

  it.each([
    ["before the session is confirmed", "tauri", undefined],
    ["when signed out", "tauri", null],
    ["on the web", "web", "account-a"],
  ] as const)("fetches nothing %s", async (_name, runtime, userId) => {
    onRuntime(runtime)
    signedInAs(userId)

    setUp()
    await settled()

    expect(listProjects).not.toHaveBeenCalled()
    expect(listAgents).not.toHaveBeenCalled()
    expect(listNotifications).not.toHaveBeenCalled()
  })

  it("fetches once per account, and again after switching", async () => {
    const { update } = setUp()
    await settled()
    update()
    await settled()
    expect(listAgents).toHaveBeenCalledTimes(1)

    signedInAs("account-b")
    update()
    await settled()

    expect(listAgents).toHaveBeenCalledTimes(2)
  })

  it("tries again what is on screen and failed", async () => {
    const client = new QueryClient()
    const load = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValue("loaded")
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        {children}
      </QueryClientProvider>
    )
    const { result } = renderHook(
      () => useQuery({ queryKey: ["reviews", "review-a"], queryFn: load, retry: false }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.isError).toBe(true))

    setUp(client)

    await waitFor(() => expect(result.current.data).toBe("loaded"))
  })

  it("keeps loaded data, and raises nothing, when a fetch fails", async () => {
    listAgents.mockRejectedValue(new TypeError("offline"))
    const client = new QueryClient()
    client.setQueryData(["agents", 1, 9, "all"], agents)

    setUp(client)
    await settled()

    expect(client.getQueryData(["agents", 1, 9, "all"])).toEqual(agents)
  })
})
