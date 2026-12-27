import { useState, type ReactNode } from "react"
import { cn } from "cn"

import { AppSidebar } from "@/components/navigation/app-sidebar"
import { GlobalSearchDialog } from "@/components/search/global-search-dialog"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { hasOverlayTitleBar } from "@/hooks/use-runtime-environment"
import { setSidebarOpen, useSidebarOpen } from "@/hooks/use-sidebar-open"
import { useShortcut } from "@/hooks/use-shortcut"
import { trackEvent } from "@/lib/analytics"

// Inside the provider so that opening search can close the mobile sidebar. The
// dialog lives here, not in the sidebar, which unmounts when it closes.
function ShellContent({ children }: { children: ReactNode }) {
  const { setOpenMobile } = useSidebar()
  const [isSearchOpen, setIsSearchOpen] = useState(false)
  const hasOverlay = hasOverlayTitleBar()

  function openSearch(source: "sidebar" | "shortcut") {
    trackEvent("search_opened", { source })
    setOpenMobile(false)
    setIsSearchOpen(true)
  }

  useShortcut({
    key: "k",
    onTrigger: () => {
      if (isSearchOpen) {
        setIsSearchOpen(false)
        // Never stack search on top of another dialog.
      } else if (!document.querySelector('[data-slot="dialog-content"]')) {
        openSearch("shortcut")
      }
    },
  })

  return (
    <>
      {hasOverlay && (
        // Beside the window controls, at any width.
        <div className="fixed top-1 left-[var(--titlebar-inset,5.75rem)] z-30">
          <SidebarTrigger />
        </div>
      )}
      <AppSidebar onSearch={() => openSearch("sidebar")} />
      <SidebarInset>
        {hasOverlay ? (
          // Keeps scrolled content out from under the window controls. It
          // overlaps the pages' own top padding (py-8, md:py-10), so they start
          // right below it, and not higher, where it would take their clicks.
          <div className="sticky top-0 z-10 -mb-8 h-11 shrink-0 bg-background md:-mb-10" />
        ) : (
          <header className="flex h-14 items-center border-b border-border px-4 md:hidden">
            <SidebarTrigger />
            <span className="ml-2 font-mono text-sm tracking-tight">trace</span>
          </header>
        )}
        <main
          className={cn("bg-background", hasOverlay ? "flex-1" : "min-h-svh")}
        >
          {children}
        </main>
      </SidebarInset>
      <GlobalSearchDialog
        open={isSearchOpen}
        onOpenChange={setIsSearchOpen}
      />
    </>
  )
}

export function AppShell({ children }: { children: ReactNode }) {
  const isSidebarOpen = useSidebarOpen()

  return (
    <SidebarProvider
      open={isSidebarOpen}
      onOpenChange={setSidebarOpen}
    >
      <ShellContent>{children}</ShellContent>
    </SidebarProvider>
  )
}
