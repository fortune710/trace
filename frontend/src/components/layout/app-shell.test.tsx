// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShell } from "@/components/layout/app-shell"
import { DesktopTitleBar } from "@/components/layout/desktop-title-bar"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { setSidebarOpen } from "@/hooks/use-sidebar-open"

const analytics = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  recordSessionForError: vi.fn(),
}))
vi.mock("@/lib/analytics", () => analytics)
const overlay = vi.hoisted(() => ({ isShown: false }))
vi.mock("@/hooks/use-runtime-environment", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/hooks/use-runtime-environment")
  >()),
  hasOverlayTitleBar: () => overlay.isShown,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => false,
    onResized: async () => () => undefined,
  }),
}))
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

function sidebarState() {
  return document
    .querySelector('[data-slot="sidebar"]')
    ?.getAttribute("data-state")
}

beforeEach(() => {
  overlay.isShown = false
  window.matchMedia = vi.fn().mockImplementation(() => ({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setSidebarOpen(true)
  localStorage.clear()
  analytics.trackEvent.mockClear()
})

describe("AppShell search", () => {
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

describe("AppShell under the overlay title bar", () => {
  beforeEach(() => {
    overlay.isShown = true
  })

  it("replaces the mobile header with one toggle for the sidebar", async () => {
    const user = renderShell()
    expect(document.querySelector("header")).toBeNull()

    await user.click(screen.getByRole("button", { name: "Toggle Sidebar" }))

    expect(sidebarState()).toBe("collapsed")
  })

  it("opens the sidebar from that toggle in a narrow window", async () => {
    const user = renderShell({ width: 390 })
    expect(document.querySelector("header")).toBeNull()

    await user.click(screen.getByRole("button", { name: "Toggle Sidebar" }))

    expect(await screen.findByRole("dialog", { name: "Sidebar" })).toBeTruthy()
  })

  it("moves the history buttons along when the sidebar closes", async () => {
    const user = renderShell({ children: <DesktopTitleBar /> })
    const buttons = screen.getByRole("button", { name: "Back" }).parentElement
    expect(buttons?.getAttribute("data-placement")).toBe("sidebar")

    await user.click(screen.getByRole("button", { name: "Toggle Sidebar" }))

    expect(buttons?.getAttribute("data-placement")).toBe("toggle")
  })
})

describe("AppShell sidebar", () => {
  it("starts expanded", () => {
    renderShell()

    expect(sidebarState()).toBe("expanded")
  })

  it("stays collapsed on the next page", async () => {
    // Each page mounts a shell of its own.
    const user = renderShell()
    await user.keyboard("{Meta>}b{/Meta}")
    expect(sidebarState()).toBe("collapsed")
    cleanup()

    renderShell()

    expect(sidebarState()).toBe("collapsed")
  })

  it("still opens and toggles when the browser blocks storage", async () => {
    const blocked = () => {
      throw new DOMException("Storage is blocked", "SecurityError")
    }
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked)
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked)
    const user = renderShell()

    await user.keyboard("{Meta>}b{/Meta}")

    expect(sidebarState()).toBe("collapsed")
  })

  it("still toggles when the browser has no room to store the choice", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError")
    })
    const user = renderShell()

    await user.keyboard("{Meta>}b{/Meta}")

    expect(sidebarState()).toBe("collapsed")
  })
})
