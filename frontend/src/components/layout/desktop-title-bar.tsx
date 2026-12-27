import { useEffect, type CSSProperties } from "react"
import { ArrowLeft01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { SIDEBAR_WIDTH } from "@/components/ui/sidebar"
import { useCacheAccountId } from "@/hooks/use-cache-account"
import { useHistoryControls } from "@/hooks/use-history-controls"
import { useIsMobile } from "@/hooks/use-mobile"
import { hasOverlayTitleBar } from "@/hooks/use-runtime-environment"
import { useShortcut } from "@/hooks/use-shortcut"
import { useSidebarOpen } from "@/hooks/use-sidebar-open"

// Where the buttons at the top of the window start. macOS hides its controls in
// fullscreen, so there they move into the corner.
function useTitleBarInset() {
  useEffect(() => {
    const appWindow = getCurrentWindow()
    const { style } = document.documentElement
    let isMounted = true

    async function update() {
      const isFullscreen = await appWindow.isFullscreen()
      if (!isMounted) return
      style.setProperty("--titlebar-inset", isFullscreen ? "0.5rem" : "5.75rem")
    }

    // If the window cannot be asked, the stylesheet's windowed fallback stays.
    const ignore = () => undefined
    update().catch(ignore)
    // Handled here, not at cleanup: until then a refusal would be unhandled.
    const listening = appWindow
      .onResized(() => {
        update().catch(ignore)
      })
      .catch(ignore)

    return () => {
      isMounted = false
      listening.then((stopListening) => stopListening?.()).catch(ignore)
      style.removeProperty("--titlebar-inset")
    }
  }, [])
}

function HistoryButtons() {
  const { canGoBack, canGoForward, goBack, goForward } = useHistoryControls()

  useShortcut({ key: "[", onTrigger: goBack })
  useShortcut({ key: "]", onTrigger: goForward })

  const isSidebarOpen = useSidebarOpen()
  const isNarrow = useIsMobile()
  // At the sidebar's right edge, above search, while there is a sidebar there.
  const isOverSidebar = isSidebarOpen && !isNarrow

  return (
    <div
      data-placement={isOverSidebar ? "sidebar" : "toggle"}
      className={cn(
        "fixed top-1 z-30 flex gap-1 transition-[left] duration-200 ease-linear",
        isOverSidebar
          ? // The sidebar's width, less its padding, its border and two buttons.
            "left-[calc(var(--sidebar-width)-5rem-1px)]"
          : "left-[calc(var(--titlebar-inset,5.75rem)+2rem)]",
      )}
      style={{ "--sidebar-width": SIDEBAR_WIDTH } as CSSProperties}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Back"
        aria-keyshortcuts="Meta+["
        disabled={!canGoBack}
        onClick={goBack}
      >
        <HugeiconsIcon
          icon={ArrowLeft01Icon}
          strokeWidth={2}
        />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Forward"
        aria-keyshortcuts="Meta+]"
        disabled={!canGoForward}
        onClick={goForward}
      >
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          strokeWidth={2}
        />
      </Button>
    </div>
  )
}

function OverlayTitleBar() {
  // Also true while the app shows saved pages and is still checking the session.
  const isSignedIn = Boolean(useCacheAccountId())
  useTitleBarInset()

  return (
    <>
      <div
        data-tauri-drag-region
        className="fixed inset-x-0 top-0 z-20 h-11"
      />
      {isSignedIn && <HistoryButtons />}
    </>
  )
}

/**
 * The top of the window, where the macOS app draws its own controls in place of
 * a title bar. It sits above the routes, so every screen can drag the window and
 * the history is remembered from page to page.
 */
export function DesktopTitleBar() {
  if (!hasOverlayTitleBar()) {
    return null
  }

  return <OverlayTitleBar />
}
