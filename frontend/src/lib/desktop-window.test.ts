import { describe, expect, it } from "vitest"

import config from "../../src-tauri/tauri.conf.json"
import macosConfig from "../../src-tauri/tauri.macos.conf.json"

describe("desktop window", () => {
  it("draws the page under the macOS window controls, without a title", () => {
    expect(config.app.windows).toHaveLength(1)
    expect(config.app.windows[0]).toMatchObject({
      titleBarStyle: "Overlay",
      hiddenTitle: true,
    })
  })

  it("keeps those settings on macOS", () => {
    // A platform file replaces the whole list of windows instead of adding to it.
    expect(macosConfig).not.toHaveProperty("app")
  })
})
