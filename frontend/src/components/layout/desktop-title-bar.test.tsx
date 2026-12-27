// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BrowserRouter, Link, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopTitleBar } from "@/components/layout/desktop-title-bar"
import { setSidebarOpen } from "@/hooks/use-sidebar-open"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import type { DesktopCache } from "@/lib/query-cache"

const overlay = vi.hoisted(() => ({ isShown: true }))
vi.mock("@/hooks/use-runtime-environment", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/hooks/use-runtime-environment")
  >()),
  hasOverlayTitleBar: () => overlay.isShown,
}))

const session = vi.hoisted(() => ({
  data: undefined as { user_id: string } | null | undefined,
}))
vi.mock("@/hooks/use-session", () => ({
  useSession: () => session,
}))

const appWindow = vi.hoisted(() => ({
  isFullscreen: vi.fn(),
  onResized: vi.fn(),
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => appWindow,
}))

function inset() {
  return document.documentElement.style.getPropertyValue("--titlebar-inset")
}

function ProjectsPage() {
  return (
    <>
      <h1>Projects</h1>
      <Link to="/agents">Open agents</Link>
    </>
  )
}

function AgentsPage() {
  return (
    <h1>Agents</h1>
  )
}

function renderTitleBar(cache: DesktopCache | null = null) {
  const view = render(
    <DesktopCacheContext value={cache}>
      <BrowserRouter>
        <DesktopTitleBar />
        <Routes>
          <Route
            path="/projects"
            element={<ProjectsPage />}
          />
          <Route
            path="/agents"
            element={<AgentsPage />}
          />
        </Routes>
      </BrowserRouter>
    </DesktopCacheContext>,
  )
  return { ...view, user: userEvent.setup() }
}

function button(name: "Back" | "Forward") {
  return screen.getByRole("button", { name }) as HTMLButtonElement
}

function placement() {
  return button("Back").parentElement?.getAttribute("data-placement")
}

function page(name: "Projects" | "Agents") {
  return screen.findByRole("heading", { name })
}

describe("DesktopTitleBar", () => {
  beforeEach(() => {
    overlay.isShown = true
    session.data = { user_id: "user-1" }
    window.history.replaceState(null, "", "/projects")
    appWindow.isFullscreen.mockReset().mockResolvedValue(false)
    appWindow.onResized.mockReset().mockResolvedValue(() => undefined)
    window.innerWidth = 1280
    window.matchMedia = vi.fn().mockImplementation(() => ({
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  })

  afterEach(() => {
    cleanup()
    setSidebarOpen(true)
    localStorage.clear()
  })

  it("adds nothing where the system draws its own title bar", () => {
    overlay.isShown = false
    const { container } = renderTitleBar()

    expect(container.querySelector("[data-tauri-drag-region]")).toBeNull()
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("can drag the window but offers no navigation when signed out", () => {
    session.data = null
    const { container } = renderTitleBar()

    expect(container.querySelector("[data-tauri-drag-region]")).toBeTruthy()
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("has nowhere to go on the first page", () => {
    renderTitleBar()

    expect(button("Back").disabled).toBe(true)
    expect(button("Forward").disabled).toBe(true)
  })

  it("offers navigation over saved pages before the session is confirmed", () => {
    session.data = undefined
    renderTitleBar({
      subscribe: () => () => undefined,
      rememberedAccountId: () => "user-1",
      isLoading: () => false,
    } as unknown as DesktopCache)

    expect(button("Back")).toBeTruthy()
  })

  it("goes back and forward between pages", async () => {
    const { user } = renderTitleBar()
    await user.click(screen.getByRole("link", { name: "Open agents" }))

    await user.click(button("Back"))
    expect(await page("Projects")).toBeTruthy()
    expect(button("Forward").disabled).toBe(false)

    await user.click(button("Forward"))
    expect(await page("Agents")).toBeTruthy()
    expect(button("Forward").disabled).toBe(true)
  })

  it("goes back and forward from the keyboard", async () => {
    const { user } = renderTitleBar()
    await user.click(screen.getByRole("link", { name: "Open agents" }))

    fireEvent.keyDown(window, { key: "[", metaKey: true })
    expect(await page("Projects")).toBeTruthy()

    fireEvent.keyDown(window, { key: "]", metaKey: true })
    expect(await page("Agents")).toBeTruthy()
  })

  it("leaves the keyboard shortcuts alone without the title bar", async () => {
    overlay.isShown = false
    const { user } = renderTitleBar()
    await user.click(screen.getByRole("link", { name: "Open agents" }))

    fireEvent.keyDown(window, { key: "[", metaKey: true })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(window.location.pathname).toBe("/agents")
  })

  it("leaves room for the window controls", async () => {
    renderTitleBar()

    await waitFor(() => expect(inset()).toBe("5.75rem"))
  })

  it("closes the gap in fullscreen, where the controls are hidden", async () => {
    appWindow.isFullscreen.mockResolvedValue(true)
    renderTitleBar()

    await waitFor(() => expect(inset()).toBe("0.5rem"))
  })

  it("follows the window into fullscreen", async () => {
    renderTitleBar()
    await waitFor(() => expect(inset()).toBe("5.75rem"))
    const [onResize] = appWindow.onResized.mock.calls[0]

    appWindow.isFullscreen.mockResolvedValue(true)
    onResize()

    await waitFor(() => expect(inset()).toBe("0.5rem"))
  })

  it("stops listening to the window when it is removed", async () => {
    const stopListening = vi.fn()
    appWindow.onResized.mockResolvedValue(stopListening)
    const { unmount } = renderTitleBar()
    await waitFor(() => expect(inset()).toBe("5.75rem"))

    unmount()

    await waitFor(() => expect(stopListening).toHaveBeenCalledOnce())
    expect(inset()).toBe("")
  })

  it("keeps the windowed layout when the window cannot be asked", async () => {
    appWindow.isFullscreen.mockRejectedValue(new Error("not allowed"))
    appWindow.onResized.mockRejectedValue(new Error("not allowed"))
    renderTitleBar()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Nothing set, so the stylesheet's own fallback applies.
    expect(inset()).toBe("")
    expect(button("Back")).toBeTruthy()
  })

  it("handles a refused resize listener while it is still on screen", async () => {
    const spy = appWindow.onResized
    // A plain function, because a spy handles the promises it returns, which
    // would hide a rejection that the title bar leaves unhandled.
    appWindow.onResized = (() =>
      Promise.reject(new Error("not allowed"))) as typeof spy

    try {
      renderTitleBar()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(button("Back")).toBeTruthy()
    } finally {
      appWindow.onResized = spy
    }
  })

  it("sits above the sidebar's search button while the sidebar is open", () => {
    renderTitleBar()

    expect(placement()).toBe("sidebar")
  })

  it("moves beside the sidebar toggle once the sidebar is closed", () => {
    setSidebarOpen(false)
    renderTitleBar()

    expect(placement()).toBe("toggle")
  })

  it("follows the sidebar as it closes and opens", () => {
    renderTitleBar()

    act(() => setSidebarOpen(false))
    expect(placement()).toBe("toggle")

    act(() => setSidebarOpen(true))
    expect(placement()).toBe("sidebar")
  })

  it("stays beside the toggle in a narrow window, which has no sidebar", () => {
    window.innerWidth = 390
    renderTitleBar()

    expect(placement()).toBe("toggle")
  })
})
