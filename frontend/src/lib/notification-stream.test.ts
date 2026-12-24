// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openNotificationStream } from "@/lib/notification-stream"

const desktop = vi.hoisted(() => {
  class FakeChannel {
    onmessage: (event: unknown) => void = () => undefined
  }

  return { invoke: vi.fn(), FakeChannel }
})

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: desktop.invoke,
  Channel: desktop.FakeChannel,
}))

type OpenArguments = {
  streamId: string
  baseUrl: string
  onEvent: InstanceType<typeof desktop.FakeChannel>
}

function calls(command: string) {
  return desktop.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => args as OpenArguments)
}

function latest() {
  return calls("desktop_notifications_open").at(-1)!
}

function listen() {
  const handlers = { onOpen: vi.fn(), onNotification: vi.fn() }
  const stop = openNotificationStream("unused-on-desktop", handlers)

  return { handlers, stop }
}

describe("desktop notification stream", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    desktop.invoke.mockReset()
    desktop.invoke.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("streams through Rust and passes its events on", () => {
    const { handlers, stop } = listen()

    latest().onEvent.onmessage({ kind: "open" })
    latest().onEvent.onmessage({ kind: "notification", data: '{"id":"1"}' })

    expect(latest().baseUrl).toBe("http://localhost:8000")
    expect(handlers.onOpen).toHaveBeenCalledTimes(1)
    expect(handlers.onNotification.mock.calls).toEqual([['{"id":"1"}']])
    stop()
  })

  it("reconnects with a growing delay, and resets it once connected", async () => {
    const { stop } = listen()
    const opened = () => calls("desktop_notifications_open").length

    latest().onEvent.onmessage({ kind: "end" })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(2)

    latest().onEvent.onmessage({ kind: "end" })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(2)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(3)

    latest().onEvent.onmessage({ kind: "open" })
    latest().onEvent.onmessage({ kind: "end" })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(4)
    stop()
  })

  it("retries when Rust cannot start the stream", async () => {
    desktop.invoke.mockRejectedValueOnce("Invalid desktop API host")

    const { stop } = listen()
    await vi.advanceTimersByTimeAsync(3_000)

    expect(calls("desktop_notifications_open")).toHaveLength(2)
    stop()
  })

  it("closes the Rust stream when stopped and ignores later events", async () => {
    const { handlers, stop } = listen()
    const { streamId, onEvent } = latest()

    stop()
    onEvent.onmessage({ kind: "notification", data: "{}" })
    onEvent.onmessage({ kind: "end" })
    await vi.advanceTimersByTimeAsync(120_000)

    expect(calls("desktop_notifications_close")).toEqual([{ streamId }])
    expect(calls("desktop_notifications_open")).toHaveLength(1)
    expect(handlers.onNotification).not.toHaveBeenCalled()
  })
})
