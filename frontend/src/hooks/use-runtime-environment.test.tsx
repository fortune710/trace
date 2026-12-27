// @vitest-environment jsdom
import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { isTauri } from "@tauri-apps/api/core"
import {
  getNativeOsVersion,
  hasOverlayTitleBar,
  useRuntimeEnvironment,
} from "@/hooks/use-runtime-environment"

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: vi.fn(),
}))

const mockedIsTauri = vi.mocked(isTauri)

describe("useRuntimeEnvironment", () => {
  beforeEach(() => {
    mockedIsTauri.mockReset()
  })

  it("identifies a browser runtime", () => {
    mockedIsTauri.mockReturnValue(false)

    const { result } = renderHook(() => useRuntimeEnvironment())

    expect(result.current).toEqual({ kind: "web", isTauri: false, isWeb: true })
  })

  it("identifies a Tauri runtime", () => {
    mockedIsTauri.mockReturnValue(true)

    const { result } = renderHook(() => useRuntimeEnvironment())

    expect(result.current).toEqual({ kind: "tauri", isTauri: true, isWeb: false })
  })
})

describe("getNativeOsVersion", () => {
  beforeEach(() => {
    mockedIsTauri.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("has no version in a browser", () => {
    mockedIsTauri.mockReturnValue(false)

    expect(getNativeOsVersion()).toBeUndefined()
  })

  it("reads the version the native plugin provides", () => {
    mockedIsTauri.mockReturnValue(true)
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { version: "27.2.1" })

    expect(getNativeOsVersion()).toBe("27.2.1")
  })

  it("has no version when the native plugin is missing", () => {
    mockedIsTauri.mockReturnValue(true)

    expect(getNativeOsVersion()).toBeUndefined()
  })
})

describe("hasOverlayTitleBar", () => {
  beforeEach(() => {
    mockedIsTauri.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("is off in a browser, whatever the system", () => {
    mockedIsTauri.mockReturnValue(false)
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform: "macos" })

    expect(hasOverlayTitleBar()).toBe(false)
  })

  it("is on in the macOS app", () => {
    mockedIsTauri.mockReturnValue(true)
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform: "macos" })

    expect(hasOverlayTitleBar()).toBe(true)
  })

  it.each(["windows", "linux"])("is off in the %s app", (platform) => {
    mockedIsTauri.mockReturnValue(true)
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform })

    expect(hasOverlayTitleBar()).toBe(false)
  })

  it("is off when the native plugin is missing", () => {
    mockedIsTauri.mockReturnValue(true)

    expect(hasOverlayTitleBar()).toBe(false)
  })
})
