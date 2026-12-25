import { useState, type ReactNode } from "react"
import { cn } from "cn"

/**
 * One hover background shared by a list, which slides from row to row instead
 * of each row showing its own. It follows the pointer and keyboard focus.
 */
export function SlidingHighlight({ children }: { children: ReactNode }) {
  const [highlight, setHighlight] = useState({
    top: 0,
    height: 0,
    visible: false,
    slide: false,
  })

  function moveTo(target: EventTarget) {
    const row = (target as Element).closest("li")
    if (!row) {
      return
    }
    const { offsetTop, offsetHeight } = row
    setHighlight((current) => ({
      top: offsetTop,
      height: offsetHeight,
      visible: true,
      // Slide between rows, but appear in place when first entering the list.
      slide: current.visible,
    }))
  }

  function hide() {
    setHighlight((current) => ({ ...current, visible: false }))
  }

  return (
    <div
      className="relative"
      onPointerOver={(event) => moveTo(event.target)}
      onPointerLeave={hide}
      onFocus={(event) => moveTo(event.target)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          hide()
        }
      }}
    >
      <div
        aria-hidden="true"
        data-testid="sliding-highlight"
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 rounded-md bg-white/6 duration-200 ease-out motion-reduce:transition-none",
          highlight.slide
            ? "transition-[translate,height,opacity]"
            : "transition-opacity",
          highlight.visible ? "opacity-100" : "opacity-0",
        )}
        style={{
          height: highlight.height,
          translate: `0 ${highlight.top}px`,
        }}
      />
      {children}
    </div>
  )
}
