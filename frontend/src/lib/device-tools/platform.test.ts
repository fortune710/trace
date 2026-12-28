import { describe, expect, it, vi } from "vitest"

import { desktopSystem, forSystem } from "./platform"

const os = vi.hoisted(() => ({
  platform: vi.fn(() => "windows"),
}))

vi.mock("@tauri-apps/plugin-os", () => os)

describe("choosing by the system Tauri reports", () => {
  it.each([
    ["windows", "windows"],
    ["macos", "macos"],
  ])("reads %s from Tauri", (reported, system) => {
    os.platform.mockReturnValue(reported)

    expect(desktopSystem()).toBe(system)
  })

  it("takes the shared entry or the one for the system", () => {
    expect(forSystem({ shared: "a" }, "macos")).toBe("a")
    expect(forSystem({ windows: "w", macos: "m" }, "windows")).toBe("w")
    expect(forSystem({ windows: "w", macos: "m" }, "macos")).toBe("m")
  })
})
