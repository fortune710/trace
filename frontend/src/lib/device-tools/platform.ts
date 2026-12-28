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
