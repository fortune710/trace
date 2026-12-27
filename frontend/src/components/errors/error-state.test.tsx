// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ErrorState } from "@/components/errors/error-state"
import { RequestErrorState } from "@/components/errors/request-error-state"
import { ApiError } from "@/lib/api"

const notFound = {
  title: "Agent not found",
  backTo: "/agents",
  backLabel: "Back to agents",
}

afterEach(cleanup)

describe("ErrorState", () => {
  it("illustrates a whole-page error and offers a retry", () => {
    const onRetry = vi.fn()
    const { container } = render(
      <ErrorState
        title="Couldn't load this agent"
        description="Try again in a moment."
        onRetry={onRetry}
      />,
    )

    expect(screen.getByRole("heading", { name: "Couldn't load this agent" })).toBeTruthy()
    expect(container.querySelector('[data-slot="error-illustration"]')).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it("stays compact for one section of a page", () => {
    const { container } = render(
      <ErrorState
        size="section"
        title="Couldn't load linked issues"
        description="Try again in a moment."
      />,
    )

    expect(container.querySelector('[data-slot="error-illustration"]')).toBeNull()
    expect(screen.queryByRole("heading")).toBeNull()
  })
})

describe("RequestErrorState", () => {
  it("never shows the server's own message", () => {
    render(
      <RequestErrorState
        title="Couldn't load this agent"
        error={new ApiError(500, { error: { message: "relation does not exist" } })}
        onRetry={vi.fn()}
      />,
    )

    expect(screen.queryByText(/relation does not exist/)).toBeNull()
  })

  it("says how long a rate limit lasts", () => {
    render(
      <RequestErrorState
        title="Couldn't load this agent"
        error={new ApiError(429, {}, 30)}
        onRetry={vi.fn()}
      />,
    )

    expect(screen.getByText("Too many requests. Try again in 30 seconds.")).toBeTruthy()
  })

  it("leads back instead of retrying when the item is not found", () => {
    render(
      <MemoryRouter>
        <RequestErrorState
          title="Couldn't load this agent"
          error={new ApiError(404, {})}
          notFound={notFound}
          onRetry={vi.fn()}
        />
      </MemoryRouter>,
    )

    expect(screen.getByRole("heading", { name: "Agent not found" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Back to agents" }).getAttribute("href")).toBe("/agents")
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })
})
