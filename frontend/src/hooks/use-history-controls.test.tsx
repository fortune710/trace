// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { BrowserRouter, useLocation, useNavigate } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { useHistoryControls } from "@/hooks/use-history-controls"

// BrowserRouter, not MemoryRouter: only the browser router numbers the entries.
function renderControls() {
  return renderHook(
    () => ({
      controls: useHistoryControls(),
      navigate: useNavigate(),
      location: useLocation(),
    }),
    { wrapper: BrowserRouter },
  )
}

type Rendered = ReturnType<typeof renderControls>["result"]

function go(result: Rendered, to: string, options?: { replace: boolean }) {
  act(() => {
    void result.current.navigate(to, options)
  })
}

// jsdom moves through history on a later task, as a browser does.
async function goBack(result: Rendered, expectedPath: string) {
  act(() => {
    result.current.controls.goBack()
  })
  await waitFor(() => {
    expect(result.current.location.pathname).toBe(expectedPath)
  })
}

async function goForward(result: Rendered, expectedPath: string) {
  act(() => {
    result.current.controls.goForward()
  })
  await waitFor(() => {
    expect(result.current.location.pathname).toBe(expectedPath)
  })
}

function available(result: Rendered) {
  const { canGoBack, canGoForward } = result.current.controls
  return { canGoBack, canGoForward }
}

describe("useHistoryControls", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/projects")
  })

  afterEach(cleanup)

  it("offers neither direction on the first page", () => {
    const { result } = renderControls()

    expect(available(result)).toEqual({ canGoBack: false, canGoForward: false })
  })

  it("offers back after moving to another page", () => {
    const { result } = renderControls()

    go(result, "/agents")

    expect(available(result)).toEqual({ canGoBack: true, canGoForward: false })
  })

  it("offers forward only after going back", async () => {
    const { result } = renderControls()
    go(result, "/agents")

    await goBack(result, "/projects")
    expect(available(result)).toEqual({ canGoBack: false, canGoForward: true })

    await goForward(result, "/agents")
    expect(available(result)).toEqual({ canGoBack: true, canGoForward: false })
  })

  it("keeps forward when the page it went back to replaces itself", async () => {
    const { result } = renderControls()
    go(result, "/agents")
    go(result, "/notifications")
    await goBack(result, "/agents")

    go(result, "/settings", { replace: true })

    expect(available(result)).toEqual({ canGoBack: true, canGoForward: true })
  })

  it("drops forward when a new page is opened after going back", async () => {
    const { result } = renderControls()
    go(result, "/agents")
    await goBack(result, "/projects")

    go(result, "/notifications")

    expect(available(result)).toEqual({ canGoBack: true, canGoForward: false })
  })

  // A reload starts the hook afresh, while the browser keeps its history.
  it("still offers forward after a reload", async () => {
    const first = renderControls()
    go(first.result, "/agents")
    await goBack(first.result, "/projects")
    first.unmount()

    const { result } = renderControls()

    expect(available(result)).toEqual({ canGoBack: false, canGoForward: true })
    await goForward(result, "/agents")
  })

  it("has no forward after a reload once a new page replaced it", async () => {
    const first = renderControls()
    go(first.result, "/agents")
    await goBack(first.result, "/projects")
    go(first.result, "/notifications")
    first.unmount()

    const { result } = renderControls()

    expect(available(result)).toEqual({ canGoBack: true, canGoForward: false })
  })

  it("does not leave the app when there is nowhere to go back to", async () => {
    // An entry from before the app loaded, which the router knows nothing about.
    window.history.pushState(null, "", "/earlier-document")
    window.history.pushState(null, "", "/projects")
    const { result } = renderControls()

    act(() => {
      result.current.controls.goBack()
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(window.location.pathname).toBe("/projects")
  })
})
