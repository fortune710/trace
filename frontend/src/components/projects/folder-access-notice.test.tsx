// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { FolderAccessNotice } from "@/components/projects/folder-access-notice"
import type { Project } from "@/lib/api"

const invoke = vi.hoisted(() => vi.fn())
const resolve = vi.hoisted(() => vi.fn())
const revalidate = vi.hoisted(() => vi.fn())
const runtime = vi.hoisted(() => ({ isTauri: true }))

vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/hooks/use-runtime-environment", () => ({
  useRuntimeEnvironment: () => runtime,
}))
vi.mock("@/hooks/use-session", () => ({
  useSession: () => ({ data: { user_id: "account-a" } }),
}))
vi.mock("@/lib/local-projects-database", () => ({
  getLocalProjectsDatabase: async () => ({ resolve, revalidate }),
}))

const project = {
  id: "local:project-a",
  source: "local",
  local_source_id: "source-a",
} as Project

const canonicalPath = "/Users/example/project"

function renderNotice(shown: Project = project) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  return render(
    <QueryClientProvider client={client}>
      <FolderAccessNotice project={shown} />
    </QueryClientProvider>,
  )
}

/** Answers each desktop command the way the Rust side would. */
function answer(commands: Record<string, () => unknown>) {
  invoke.mockImplementation(async (command: string) => commands[command]())
}

const reconnectButton = () =>
  screen.findByRole("button", { name: "Reconnect folder" })

describe("folder access notice", () => {
  beforeEach(() => {
    invoke.mockReset()
    resolve.mockResolvedValue({ canonicalPath, availability: "available" })
    revalidate.mockResolvedValue(undefined)
    runtime.isTauri = true
  })

  afterEach(() => {
    cleanup()
  })

  it("stays hidden while the app can read the folder", async () => {
    answer({ has_local_folder_access: () => true })

    renderNotice()

    await waitFor(() => expect(invoke).toHaveBeenCalled())
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("reconnects the project's own folder and then goes away", async () => {
    let granted = false
    answer({
      has_local_folder_access: () => granted,
      reconnect_local_folder: () => {
        granted = true
        return true
      },
    })
    renderNotice()

    fireEvent.click(await reconnectButton())

    await waitFor(() => expect(screen.queryByRole("button")).toBeNull())
    expect(invoke).toHaveBeenCalledWith("reconnect_local_folder", {
      canonicalPath,
    })
    expect(revalidate).toHaveBeenCalledWith("account-a", "source-a")
  })

  it("stays while the folder still needs checking, even with access", async () => {
    resolve.mockResolvedValue({ canonicalPath, availability: "unreadable" })
    answer({ has_local_folder_access: () => true })

    renderNotice()

    expect(await reconnectButton()).toBeTruthy()
  })

  it("asks again about access when checking the folder fails after reconnecting", async () => {
    let granted = false
    let availability = "available"
    resolve.mockImplementation(async () => ({ canonicalPath, availability }))
    // A failed check also marks the saved source as unavailable.
    revalidate.mockImplementation(async () => {
      availability = "unreadable"
      throw new Error("unreadable")
    })
    answer({
      has_local_folder_access: () => granted,
      reconnect_local_folder: () => {
        granted = true
        return true
      },
    })
    renderNotice()

    fireEvent.click(await reconnectButton())

    await screen.findByRole("alert")
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([command]) => command === "has_local_folder_access"),
      ).toHaveLength(2),
    )
  })

  it("explains that a different folder was chosen", async () => {
    answer({
      has_local_folder_access: () => false,
      reconnect_local_folder: () => {
        throw { code: "different_folder" }
      },
    })
    renderNotice()

    fireEvent.click(await reconnectButton())

    expect((await screen.findByRole("alert")).textContent).toContain(
      "a different folder",
    )
  })

  it.each([
    ["a GitHub project", { ...project, source: "github" } as Project, true],
    ["the web app", project, false],
  ])("does nothing for %s", async (_name, shown, isTauri) => {
    runtime.isTauri = isTauri

    renderNotice(shown)
    // Give a lookup that should not have started the chance to reach Rust.
    await act(() => new Promise((done) => setTimeout(done, 20)))

    expect(invoke).not.toHaveBeenCalled()
  })
})
