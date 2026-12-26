import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { cn } from "cn"

/**
 * One hover background shared by a list, which slides from row to row instead
 * of each row showing its own. It follows the pointer and keyboard focus.
 *
 * A list that tracks its own active row, such as a combobox where focus stays
 * in the input, passes `activeKey` instead. The highlight then follows the row
 * with that `data-highlight-key`.
 */
export function SlidingHighlight({
  activeKey,
  children,
}: {
  activeKey?: string | null
  children: ReactNode
}) {
  const container = useRef<HTMLDivElement>(null)
  const controlled = activeKey !== undefined
  const [highlight, setHighlight] = useState({
    top: 0,
    height: 0,
    visible: false,
    slide: false,
  })

  const show = useCallback((row: HTMLElement) => {
    const { offsetTop, offsetHeight } = row
    setHighlight((current) => ({
      top: offsetTop,
      height: offsetHeight,
      visible: true,
      // Slide between rows, but appear in place when first entering the list.
      slide: current.visible,
    }))
  }, [])

  const hide = useCallback(() => {
    setHighlight((current) => ({ ...current, visible: false }))
  }, [])

  useLayoutEffect(() => {
    if (activeKey === undefined) {
      return
    }
    const rows = container.current?.querySelectorAll<HTMLElement>(
      "[data-highlight-key]",
    )
    const row = Array.from(rows ?? []).find(
      (candidate) => candidate.dataset.highlightKey === activeKey,
    )
    if (row) {
      show(row)
    } else {
      hide()
    }
  }, [activeKey, show, hide])

  function moveTo(target: EventTarget) {
    const row = (target as Element).closest("li")
    if (row) {
      show(row)
    }
  }

  return (
    <div
      ref={container}
      className="relative"
      onPointerOver={
        controlled ? undefined : (event) => moveTo(event.target)
      }
      onPointerLeave={controlled ? undefined : hide}
      onFocus={controlled ? undefined : (event) => moveTo(event.target)}
      onBlur={
        controlled
          ? undefined
          : (event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                hide()
              }
            }
      }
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
