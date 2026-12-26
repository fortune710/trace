// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openNotificationStream } from "@/lib/notification-stream"

const desktop = vi.hoisted(() => {
  class FakeChannel {
    onmessage: (event: unknown) => void = () => undefined
  }

  return { invoke: vi.fn(), isTauri: vi.fn(() => true), FakeChannel }
})

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: desktop.isTauri,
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

class FakeEventSource {
  static readonly CONNECTING = 0
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readyState = FakeEventSource.CONNECTING
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
  readonly listeners = new Map<string, (event: { data: string }) => void>()

  constructor() {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, listener)
  }

  fail(readyState: number) {
    this.readyState = readyState
    this.onerror?.()
  }
}

describe("browser notification stream", () => {
  const opened = () => FakeEventSource.instances.length
  const current = () => FakeEventSource.instances.at(-1)!

  beforeEach(() => {
    vi.useFakeTimers()
    desktop.isTauri.mockReturnValue(false)
    FakeEventSource.instances = []
    vi.stubGlobal("EventSource", FakeEventSource)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    desktop.isTauri.mockReturnValue(true)
  })

  it("opens a new stream after an error response, waiting longer each time", async () => {
    const { handlers, stop } = listen()

    current().fail(FakeEventSource.CLOSED)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(2)

    current().fail(FakeEventSource.CLOSED)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(2)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(3)

    current().onopen?.()
    current().listeners.get("notification")?.({ data: '{"id":"1"}' })
    expect(handlers.onOpen).toHaveBeenCalledTimes(1)
    expect(handlers.onNotification.mock.calls).toEqual([['{"id":"1"}']])

    current().fail(FakeEventSource.CLOSED)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(opened()).toBe(4)
    stop()
  })

  it("leaves a dropped connection for the browser to retry", async () => {
    const { stop } = listen()

    current().fail(FakeEventSource.CONNECTING)
    await vi.advanceTimersByTimeAsync(120_000)

    expect(opened()).toBe(1)
    stop()
  })

  it("does not reopen the stream once stopped", async () => {
    const { stop } = listen()

    current().fail(FakeEventSource.CLOSED)
    stop()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(opened()).toBe(1)
    expect(current().close).toHaveBeenCalledTimes(1)
  })
})
