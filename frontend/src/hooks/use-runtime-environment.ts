import { isTauri } from "@tauri-apps/api/core"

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

export function useRuntimeEnvironment(): RuntimeEnvironment {
  const kind = getRuntimeKind()

  return {
    kind,
    isTauri: kind === "tauri",
    isWeb: kind === "web",
  }
}
