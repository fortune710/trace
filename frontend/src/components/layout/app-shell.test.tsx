// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShell } from "@/components/layout/app-shell"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"

const analytics = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  recordSessionForError: vi.fn(),
}))
vi.mock("@/lib/analytics", () => analytics)
vi.mock("@/hooks/use-session", () => ({
  useSession: () => ({ data: { user_id: "user-1" } }),
  useLogout: () => ({ mutate: vi.fn(), isPending: false }),
}))

function renderShell({
  width = 1280,
  children = <p>Page</p>,
}: {
  width?: number
  children?: React.ReactNode
} = {}) {
  window.innerWidth = width
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AppShell>{children}</AppShell>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return userEvent.setup()
}

function searchDialog() {
  return screen.queryByRole("dialog", { name: "Search Trace" })
}

describe("AppShell search", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation(() => ({
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  })

  afterEach(() => {
    cleanup()
    analytics.trackEvent.mockClear()
  })

  it("tracks where search was opened from, but not closing it", async () => {
    const user = renderShell()

    await user.click(screen.getByRole("button", { name: "Search" }))
    await user.keyboard("{Escape}")
    await waitFor(() => expect(searchDialog()).toBeNull())
    await user.keyboard("{Meta>}k{/Meta}")
    await user.keyboard("{Meta>}k{/Meta}")

    expect(analytics.trackEvent.mock.calls).toEqual([
      ["search_opened", { source: "sidebar" }],
      ["search_opened", { source: "shortcut" }],
    ])
  })

  it("opens from the sidebar's search button", async () => {
    const user = renderShell()
    expect(searchDialog()).toBeNull()

    await user.click(screen.getByRole("button", { name: "Search" }))

    expect(searchDialog()).toBeTruthy()
  })

  it.each(["{Meta>}k{/Meta}", "{Control>}k{/Control}"])(
    "opens and closes with %s",
    async (shortcut) => {
      const user = renderShell()

      await user.keyboard(shortcut)
      expect(searchDialog()).toBeTruthy()

      await user.keyboard(shortcut)
      await waitFor(() => expect(searchDialog()).toBeNull())
    },
  )

  it("ignores the shortcut while another dialog is open", async () => {
    const user = renderShell({
      children: (
        <Dialog open>
          <DialogContent>
            <DialogTitle>Another dialog</DialogTitle>
          </DialogContent>
        </Dialog>
      ),
    })

    await user.keyboard("{Meta>}k{/Meta}")

    expect(searchDialog()).toBeNull()
  })

  it("closes the mobile sidebar and keeps search open", async () => {
    const user = renderShell({ width: 390 })
    await user.click(screen.getByRole("button", { name: "Toggle Sidebar" }))

    await user.click(await screen.findByRole("button", { name: "Search" }))

    expect(searchDialog()).toBeTruthy()
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Sidebar" })).toBeNull(),
    )
    expect(searchDialog()).toBeTruthy()
  })
})
