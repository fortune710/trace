// @vitest-environment jsdom

import { useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  cleanup,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GlobalSearchDialog } from "@/components/search/global-search-dialog"
import { ApiError, searchApi } from "@/lib/api"
import { noSearchResults, searchResults } from "@/test/search-fixtures"

const analytics = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  recordSessionForError: vi.fn(),
}))
vi.mock("@/lib/analytics", () => analytics)

const search = vi.spyOn(searchApi, "search")

function Location() {
  const { pathname, search: query } = useLocation()
  return <output data-testid="location">{pathname + query}</output>
}

function Harness() {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
      >
        Reopen
      </button>
      <GlobalSearchDialog
        open={open}
        onOpenChange={setOpen}
      />
      <Location />
    </>
  )
}

function renderDialog() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/account"]}>
        <Harness />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return userEvent.setup()
}

function input() {
  return screen.getByRole("combobox", { name: "Search" })
}

function location() {
  return screen.getByTestId("location").textContent
}

async function searchFor(text: string) {
  const user = renderDialog()
  await user.type(input(), text)
  return user
}

function options() {
  return screen.getAllByRole("option")
}

function highlighted() {
  return options().filter((option) => option.hasAttribute("data-highlighted"))
}

describe("GlobalSearchDialog", () => {
  beforeEach(() => {
    search.mockReset()
    search.mockResolvedValue(searchResults)
    analytics.trackEvent.mockClear()
  })

  afterEach(cleanup)

  it("focuses the input and says what can be searched", async () => {
    renderDialog()

    await waitFor(() => expect(document.activeElement).toBe(input()))
    expect(
      screen.getByText("Search projects, agents, findings and skills."),
    ).toBeTruthy()
  })

  it.each([
    ["a", "Type at least 2 characters."],
    ["a b c d e f g h i", "Use 8 words or fewer."],
  ])("explains why %j is not searched", async (text, message) => {
    await searchFor(text)

    expect(screen.getByText(message)).toBeTruthy()
    expect(search).not.toHaveBeenCalled()
  })

  it("shows the same spinner as the skills dialog while loading", async () => {
    search.mockReturnValue(new Promise(() => {}))
    await searchFor("auth")

    const spinner = screen.getByRole("status", { name: "Loading" })
    expect(spinner.getAttribute("class")).toContain("size-6")
    expect(spinner.getAttribute("class")).toContain("text-muted-foreground")
    expect(spinner.parentElement?.className).toBe("flex justify-center py-20")
  })

  it("says so when nothing matches, without any group", async () => {
    search.mockResolvedValue(noSearchResults)
    await searchFor("zzz")

    expect(await screen.findByText("No results for that search.")).toBeTruthy()
    expect(screen.queryByRole("group")).toBeNull()
    for (const label of ["Projects", "Agents", "Findings", "Skills"]) {
      expect(screen.queryByText(label)).toBeNull()
    }
  })

  it("hides the group of a type that returned nothing", async () => {
    search.mockResolvedValue({ ...searchResults, agents: [], skills: [] })
    await searchFor("auth")

    expect(await screen.findByRole("group", { name: "Projects" })).toBeTruthy()
    expect(screen.getByRole("group", { name: "Findings" })).toBeTruthy()
    expect(screen.queryByText("Agents")).toBeNull()
    expect(screen.queryByText("Skills")).toBeNull()
  })

  it("lists labelled rows with icons instead of numbers", async () => {
    await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })

    const rows = options()
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.querySelector("svg")).toBeTruthy()
      expect(row.textContent).not.toMatch(/^\d+\./)
      expect(row.className).toContain("min-h-11")
      expect(row.className).toContain("gap-3.5")
      expect(row.className).toContain("pr-3")
      expect(row.className).toContain("pl-3.75")
    }
    expect(rows[2].textContent).toContain(
      "High · Open · auth-service · auth/session.py:42",
    )
    expect(rows[0].querySelector("strong")?.textContent).toBe("auth")
  })

  it("keeps result text out of replays and autocapture", async () => {
    await searchFor("auth")

    const list = await screen.findByRole("listbox")
    expect(list.className).toContain("ph-mask")
    expect(list.className).toContain("ph-sensitive")
    // Masking does not reach attributes, so no name may be in one.
    expect(list.querySelector("[title], [aria-label]")).toBeNull()
  })

  it("moves one highlight with the arrow keys and the pointer", async () => {
    const user = await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })

    await waitFor(() => expect(highlighted()).toEqual([options()[0]]))
    await user.keyboard("{ArrowDown}{ArrowDown}")
    expect(highlighted()).toEqual([options()[2]])
    await user.keyboard("{ArrowUp}")
    expect(highlighted()).toEqual([options()[1]])
    await user.hover(options()[3])
    expect(highlighted()).toEqual([options()[3]])

    const highlight = screen.getByTestId("sliding-highlight")
    expect(highlight.className).toContain("opacity-100")
    await user.unhover(options()[3])
    expect(highlighted()).toEqual([options()[3]])
    expect(document.activeElement).toBe(input())
  })

  it.each([
    [0, "/projects/project-1"],
    [1, "/agents/agent-1"],
    [2, "/reviews/review-1/findings/finding-1"],
    [3, "/agents/agent-2?tab=skills"],
  ])("opens result %i by click", async (index, path) => {
    const user = await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })

    await user.click(options()[index])

    expect(location()).toBe(path)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("opens the highlighted result with Enter", async () => {
    const user = await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })
    await waitFor(() => expect(highlighted()).toHaveLength(1))

    await user.keyboard("{Enter}")

    expect(location()).toBe("/projects/project-1")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("tracks the chosen result by type and place, without its name", async () => {
    const user = await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })

    await user.click(options()[2])

    expect(analytics.trackEvent).toHaveBeenLastCalledWith(
      "search_result_clicked",
      { result_type: "finding", position: 3, match: "prefix" },
    )
  })

  it("closes on Escape and starts empty next time", async () => {
    const user = await searchFor("auth")
    await screen.findByRole("group", { name: "Skills" })

    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    await user.click(screen.getByRole("button", { name: "Reopen" }))
    expect((input() as HTMLInputElement).value).toBe("")
  })

  it("shows why the server refused a search, with nothing to retry", async () => {
    search.mockRejectedValue(
      new ApiError(400, {
        error: {
          code: "search_query_rejected",
          message: "This search contains patterns that are not allowed.",
        },
      }),
    )
    await searchFor("auth")

    expect(
      await screen.findByText(
        "This search contains patterns that are not allowed.",
      ),
    ).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })

  it.each([
    [1, "Too many searches. Try again in 1 second."],
    [45, "Too many searches. Try again in 45 seconds."],
    [60, "Too many searches. Try again in 1 minute."],
    [61, "Too many searches. Try again in 2 minutes."],
    [undefined, "Too many searches. Try again in a few minutes."],
  ])("says how long to wait (%s seconds)", async (seconds, message) => {
    search.mockRejectedValue(
      new ApiError(429, { error: { code: "rate_limited" } }, seconds),
    )
    await searchFor("auth")

    expect(await screen.findByText(message)).toBeTruthy()
  })

  it.each([
    [
      new ApiError(503, { error: { code: "search_unavailable" } }),
      "Search is temporarily unavailable.",
    ],
    [
      new ApiError(500, { error: { code: "search_internal_error" } }),
      "Search failed.",
    ],
    [new TypeError("Failed to fetch"), "Search failed."],
  ])("offers another try after %s", async (error, message) => {
    search.mockRejectedValueOnce(error)
    const user = await searchFor("auth")
    expect(await screen.findByText(message)).toBeTruthy()

    await user.click(screen.getByRole("button", { name: "Try again" }))

    expect(await screen.findByRole("group", { name: "Projects" })).toBeTruthy()
  })
})
