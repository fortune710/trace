import { beforeEach, describe, expect, it, vi } from "vitest"

import { openDeviceConnection } from "./bridge"

const desktop = vi.hoisted(() => {
  class FakeChannel {
    onmessage: (event: unknown) => void = () => undefined
  }

  return { invoke: vi.fn(), FakeChannel }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: desktop.invoke,
  Channel: desktop.FakeChannel,
}))

type OpenArguments = {
  connectionId: string
  baseUrl: string
  onEvent: InstanceType<typeof desktop.FakeChannel>
}

function argumentsOf(command: string) {
  return desktop.invoke.mock.calls.find(([name]) => name === command)?.[1]
}

describe("the bridge to the device socket in Rust", () => {
  beforeEach(() => {
    desktop.invoke.mockReset().mockResolvedValue(undefined)
  })

  it("opens on the app's API and passes events on", () => {
    const onEvent = vi.fn()

    openDeviceConnection(onEvent)
    const opened = argumentsOf("desktop_device_open") as OpenArguments
    opened.onEvent.onmessage({ kind: "connected" })

    expect(opened.baseUrl).toBe("http://localhost:8000")
    expect(onEvent).toHaveBeenCalledWith({ kind: "connected" })
  })

  it("sends and closes under the same connection ID", async () => {
    const connection = openDeviceConnection(vi.fn())
    const { connectionId } = argumentsOf("desktop_device_open") as OpenArguments

    await connection.send("{}")
    await connection.close()

    expect(argumentsOf("desktop_device_send")).toEqual({
      connectionId,
      message: "{}",
    })
    expect(argumentsOf("desktop_device_close")).toEqual({ connectionId })
  })

  it("reports a connection that could not be opened as stopped", async () => {
    desktop.invoke.mockRejectedValueOnce("unavailable")
    const onEvent = vi.fn()

    openDeviceConnection(onEvent)

    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith({
        kind: "stopped",
        reason: "failed",
      }),
    )
  })
})
