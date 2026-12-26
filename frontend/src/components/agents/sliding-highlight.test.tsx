// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { SlidingHighlight } from "@/components/agents/sliding-highlight"

// jsdom does no layout, so each row declares where it is.
beforeAll(() => {
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(
    function (this: HTMLElement) {
      return Number(this.dataset.top ?? 0)
    },
  )
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44)
})

function Rows({ activeKey }: { activeKey?: string | null }) {
  return (
    <SlidingHighlight activeKey={activeKey}>
      <ul>
        <li
          data-highlight-key="first"
          data-top="0"
        >
          First
        </li>
        <li
          data-highlight-key="second"
          data-top="72"
        >
          Second
        </li>
      </ul>
    </SlidingHighlight>
  )
}

function highlight() {
  return screen.getByTestId("sliding-highlight")
}

describe("SlidingHighlight", () => {
  afterEach(cleanup)

  it("appears in place on the active row, then slides to the next", () => {
    const { rerender } = render(<Rows activeKey="first" />)
    expect(highlight().className).toContain("opacity-100")
    expect(highlight().className).not.toContain("translate,height")
    expect(highlight().style.height).toBe("44px")

    rerender(<Rows activeKey="second" />)
    expect(highlight().style.translate).toBe("0 72px")
    expect(highlight().className).toContain("translate,height")
    expect(highlight().className).toContain("motion-reduce:transition-none")
  })

  it("hides when no row is active", () => {
    const { rerender } = render(<Rows activeKey="first" />)
    rerender(<Rows activeKey={null} />)
    expect(highlight().className).toContain("opacity-0")
  })

  it("leaves a controlled highlight to the active key alone", () => {
    render(<Rows activeKey="first" />)
    fireEvent.pointerOver(screen.getByText("Second"))
    fireEvent.pointerLeave(screen.getByText("Second"))

    expect(highlight().className).toContain("opacity-100")
    expect(highlight().style.translate).toBe("0 0px")
  })

  it("follows the pointer when no active key is given", () => {
    render(<Rows />)
    expect(highlight().className).toContain("opacity-0")

    fireEvent.pointerOver(screen.getByText("Second"))
    expect(highlight().className).toContain("opacity-100")
    expect(highlight().style.translate).toBe("0 72px")
  })
})
