// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { HighlightedName } from "@/components/search/highlighted-name"

afterEach(cleanup)

function bold(name: string, query: string) {
  const { container } = render(
    <HighlightedName
      name={name}
      query={query}
    />,
  )
  expect(container.textContent).toBe(name)
  return container.querySelector("strong")?.textContent ?? null
}

describe("HighlightedName", () => {
  it("bolds the match whatever its case", () => {
    expect(bold("Payments API", "api")).toBe("API")
  })

  it("stays aligned after a letter that grows when lowercased", () => {
    expect(bold("İauth", "auth")).toBe("auth")
  })

  it("reads the query as text, not as a pattern", () => {
    expect(bold("session_(1).py", "_(1)")).toBe("_(1)")
    expect(bold("payments", "p.y")).toBeNull()
  })

  it("leaves the name plain without a match", () => {
    expect(bold("payments", "")).toBeNull()
    expect(bold("payments", "billing")).toBeNull()
  })
})
