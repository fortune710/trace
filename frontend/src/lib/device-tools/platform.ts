import { invoke } from "@tauri-apps/api/core"
import { platform } from "@tauri-apps/plugin-os"

/**
 * Where Windows and macOS need different code. Each entry is either shared or
 * names both systems, so leaving one out does not compile.
 */

export type DesktopSystem = "windows" | "macos"

export type PerSystem<T> = { shared: T } | { windows: T; macos: T }

export function forSystem<T>(entry: PerSystem<T>, system: DesktopSystem): T {
  return "shared" in entry ? entry.shared : entry[system]
}

/** Asks Tauri. The app is built for these two systems only. */
export function desktopSystem(): DesktopSystem {
  return platform() === "macos" ? "macos" : "windows"
}

/** Keeps the page from being paused. Returns a function that lets it sleep. */
export type KeepAwake = () => () => void

const webLock: KeepAwake = () => {
  if (typeof navigator === "undefined" || !navigator.locks) {
    return () => undefined
  }

  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  void navigator.locks.request("trace-local-review", () => held)
  return () => release()
}

// macOS also slows apps whose windows cannot be seen ("App Nap"), which only
// the app's native part can ask it not to do.
const macosKeepAwake: KeepAwake = () => {
  const releaseLock = webLock()
  const keepActive = (active: boolean) => {
    // Without it the review may be slower, or pause and resume.
    void invoke("desktop_keep_active", { active }).catch(() => undefined)
  }
  keepActive(true)
  return () => {
    releaseLock()
    keepActive(false)
  }
}

export const keepAwake: PerSystem<KeepAwake> = {
  windows: webLock,
  macos: macosKeepAwake,
}
