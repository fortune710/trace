import { isTauri } from "@tauri-apps/api/core"
import { version as osVersion } from "@tauri-apps/plugin-os"

export type RuntimeKind = "tauri" | "web"

export type RuntimeEnvironment = {
  kind: RuntimeKind
  isTauri: boolean
  isWeb: boolean
}

// For code that runs outside React, where the hook cannot be called.
export function getRuntimeKind(): RuntimeKind {
  return isTauri() ? "tauri" : "web"
}

// The user agent reports a fixed OS version, so the desktop app asks the system.
// Browsers have no dependable equivalent, so this is desktop only.
export function getNativeOsVersion(): string | undefined {
  if (!isTauri()) return undefined

  try {
    return osVersion()
  } catch {
    // Without the native plugin there is no version, which must not stop the app.
    return undefined
  }
}

export function useRuntimeEnvironment(): RuntimeEnvironment {
  const kind = getRuntimeKind()

  return {
    kind,
    isTauri: kind === "tauri",
    isWeb: kind === "web",
  }
}
