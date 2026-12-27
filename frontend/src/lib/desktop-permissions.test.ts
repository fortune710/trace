import { describe, expect, it } from "vitest"

import capability from "../../src-tauri/capabilities/default.json"

type Permission =
  | string
  | {
      identifier: string
      deny?: Array<{ path?: string }>
    }

const permissions = capability.permissions as Permission[]

describe("desktop permissions", () => {
  it("keeps page scripts from reading the saved session cookies", () => {
    const fileScope = permissions.find(
      (permission) =>
        typeof permission !== "string" && permission.identifier === "fs:scope",
    ) as Exclude<Permission, string> | undefined

    expect(fileScope?.deny).toEqual(
      expect.arrayContaining([
        { path: "$APPDATA/session-cookies.json" },
        { path: "$APPDATA/session-cookies.json.tmp" },
      ]),
    )
  })

  it("keeps page scripts from reading the saved folder access", () => {
    const fileScope = permissions.find(
      (permission) =>
        typeof permission !== "string" && permission.identifier === "fs:scope",
    ) as Exclude<Permission, string> | undefined

    expect(fileScope?.deny).toEqual(
      expect.arrayContaining([
        { path: "$APPDATA/granted-folders.json" },
        { path: "$APPDATA/granted-folders.json.tmp" },
      ]),
    )
  })

  it("lets the page drag the window that has no title bar", () => {
    // Not part of core:default, and dragging does nothing at all without it.
    expect(permissions).toContain("core:window:allow-start-dragging")
  })
})
