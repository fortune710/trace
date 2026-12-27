import { useSyncExternalStore } from "react"

const STORAGE_KEY = "trace.sidebar_open"
const listeners = new Set<() => void>()
// The choice the browser would not store, which then lasts until the app closes.
let unstored: boolean | undefined

function isSidebarOpen() {
  if (unstored !== undefined) return unstored

  try {
    return localStorage.getItem(STORAGE_KEY) !== "false"
  } catch {
    return true
  }
}

export function setSidebarOpen(open: boolean) {
  try {
    localStorage.setItem(STORAGE_KEY, String(open))
    unstored = undefined
  } catch {
    unstored = open
  }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Whether the sidebar is open. Kept outside React state because each page mounts
 * a shell of its own, and the title bar above the pages needs it too.
 */
export function useSidebarOpen() {
  return useSyncExternalStore(subscribe, isSidebarOpen)
}
