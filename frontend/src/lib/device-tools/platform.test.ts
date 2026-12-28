// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  desktopSystem,
  forSystem,
  keepAwake,
  type DesktopSystem,
} from "./platform"

const os = vi.hoisted(() => ({
  platform: vi.fn(() => "windows"),
}))

const core = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
}))

vi.mock("@tauri-apps/plugin-os", () => os)
vi.mock("@tauri-apps/api/core", () => core)

function fakeLocks() {
  const held: Array<{ name: string; released: boolean }> = []
  const request = vi.fn(
    async (name: string, callback: () => Promise<void>) => {
      const lock = { name, released: false }
      held.push(lock)
      await callback()
      lock.released = true
    },
  )
  vi.stubGlobal("navigator", { locks: { request } })
  return { held, request }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("choosing by the system Tauri reports", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    core.invoke.mockReset()
    core.invoke.mockImplementation(async () => undefined)
  })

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

  async function holdOn(system: DesktopSystem) {
    const locks = fakeLocks()
    const release = forSystem(keepAwake, system)()
    await Promise.resolve()
    return { ...locks, release }
  }

  it.each<DesktopSystem>(["windows", "macos"])(
    "holds a web lock on %s until released",
    async (system) => {
      const { held, release } = await holdOn(system)

      expect(held).toEqual([{ name: "trace-local-review", released: false }])
      release()
      await settle()
      expect(held[0].released).toBe(true)
    },
  )

  it("also stops macOS napping the app, until released", async () => {
    const { release } = await holdOn("macos")

    expect(core.invoke.mock.calls).toEqual([
      ["desktop_keep_active", { active: true }],
    ])
    release()
    expect(core.invoke.mock.calls).toEqual([
      ["desktop_keep_active", { active: true }],
      ["desktop_keep_active", { active: false }],
    ])
  })

  it("asks nothing of the app's native part on Windows", async () => {
    const { release } = await holdOn("windows")

    release()

    expect(core.invoke).not.toHaveBeenCalled()
  })

  it("still holds the web lock if macOS cannot be asked", async () => {
    core.invoke.mockImplementation(async () => {
      throw new Error("no such command")
    })

    const { held, release } = await holdOn("macos")
    await settle()

    expect(held[0].released).toBe(false)
    release()
    await settle()
    expect(held[0].released).toBe(true)
  })

  it("does nothing where web locks are missing", () => {
    vi.stubGlobal("navigator", {})

    expect(() => forSystem(keepAwake, "windows")()()).not.toThrow()
  })
})
