import { describe, expect, it, vi } from "vitest"

import { createReviewDevice } from "./review-device"

const DIGEST = "a".repeat(64)

function harness() {
  const invoke = vi.fn(async (command: string): Promise<unknown> =>
    command === "desktop_device_id" ? "device-1" : null,
  )
  const copyFolder = vi.fn(async () => ({
    integrityAlgorithm: "sha256-directory-manifest-v1" as const,
    digest: DIGEST,
  }))
  const ensure = vi.fn(async (): Promise<void> => undefined)
  const log = vi.fn()
  const device = createReviewDevice({
    invoke,
    copyFolder,
    codeMaps: { ensure },
    newId: () => "copy-1",
    log,
  })
  return { device, invoke, copyFolder, ensure, log }
}

describe("review device", () => {
  it("copies the folder and names this computer", async () => {
    const { device, copyFolder } = harness()

    await expect(device.prepare("/private/project")).resolves.toEqual({
      snapshotId: "copy-1",
      integrityAlgorithm: "sha256-directory-manifest-v1",
      digest: DIGEST,
      deviceId: "device-1",
    })
    expect(copyFolder).toHaveBeenCalledWith("/private/project", "copy-1")
  })

  it("leaves no copy behind when this computer cannot be named", async () => {
    const { device, invoke } = harness()
    invoke.mockImplementation(async (command: string) => {
      if (command === "desktop_device_id") {
        throw "identity_unavailable"
      }
      return null
    })

    await expect(device.prepare("/private/project")).rejects.toBe(
      "identity_unavailable",
    )
    expect(invoke).toHaveBeenCalledWith("desktop_snapshot_delete", {
      snapshotId: "copy-1",
    })
  })

  it("maps a connected folder from a copy it then deletes", async () => {
    const { device, invoke, ensure } = harness()

    await device.mapFolder("account-a", "/private/project")

    expect(ensure).toHaveBeenCalledWith("account-a", {
      snapshotId: "copy-1",
      digest: DIGEST,
    })
    expect(invoke).toHaveBeenLastCalledWith("desktop_snapshot_delete", {
      snapshotId: "copy-1",
    })
  })

  it("never lets a failed map reach the caller, and still deletes the copy", async () => {
    const { device, invoke, ensure, log } = harness()
    ensure.mockRejectedValue(new Error("code_map_failed"))

    await expect(
      device.mapFolder("account-a", "/private/project"),
    ).resolves.toBeUndefined()

    expect(invoke).toHaveBeenCalledWith("desktop_snapshot_delete", {
      snapshotId: "copy-1",
    })
    expect(log).toHaveBeenCalledWith("code_map_failed")
  })
})
