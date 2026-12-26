// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createMemoryRouter,
  RouterProvider,
  type RouteObject,
} from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { AgentDetailsPage } from "@/app/agents/agent-details-page"

vi.mock("@/components/layout/app-shell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/agents/agent-skills-panel", () => ({
  AgentSkillsPanel: () => <p>Skills panel</p>,
}))
vi.mock("@/hooks/use-agents", () => ({
  useAgent: () => ({
    data: {
      id: "agent-1",
      name: "Security Scout",
      personality: null,
      review_category: "security",
      model_provider: "openai",
      model_name: "gpt-5.1",
      avatar: null,
      skills: [],
      credential_id: null,
      configuration_version: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      disabled_at: null,
    },
    isLoading: false,
    isError: false,
  }),
  useDisableAgent: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateAgent: () => ({ mutate: vi.fn(), isPending: false }),
  useAgentModelCatalog: () => ({ data: { providers: [] }, isLoading: false }),
  useProviderCredentials: () => ({ credentials: [] }),
}))

function renderPage(url: string) {
  const routes: RouteObject[] = [
    { path: "/agents/:agentId", element: <AgentDetailsPage /> },
  ]
  const router = createMemoryRouter(routes, { initialEntries: [url] })
  render(<RouterProvider router={router} />)
  return router
}

function selectedTab() {
  return screen.getByRole("tab", { selected: true }).textContent
}

describe("AgentDetailsPage tabs", () => {
  afterEach(cleanup)

  it("opens the tab named in the address", () => {
    renderPage("/agents/agent-1?tab=skills")
    expect(selectedTab()).toBe("Skills")
  })

  it.each(["/agents/agent-1", "/agents/agent-1?tab=unknown"])(
    "opens the first tab for %s",
    (url) => {
      renderPage(url)
      expect(selectedTab()).toBe("Personality")
    },
  )

  it("records the chosen tab without adding a history entry", async () => {
    const user = userEvent.setup()
    const router = renderPage("/agents/agent-1")

    await user.click(screen.getByRole("tab", { name: "Skills" }))

    expect(selectedTab()).toBe("Skills")
    expect(router.state.location.search).toBe("?tab=skills")
    expect(router.state.historyAction).toBe("REPLACE")
  })

  it("follows the address when it changes while the page is open", async () => {
    const router = renderPage("/agents/agent-1")

    await router.navigate("/agents/agent-1?tab=skills")

    expect(await screen.findByRole("tab", { selected: true, name: "Skills" }))
      .toBeTruthy()
  })
})
