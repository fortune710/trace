import { describe, expect, it, vi } from "vitest"

import { createToolListeners } from "./listeners"
import type { DesktopSystem } from "./platform"
import { toolActions } from "./protocol"
import {
  createDeviceToolService,
  MAX_CALLS_PER_REVIEW,
  type DeviceEvent,
  type ReviewCopy,
} from "./service"

const REVIEW = "0199f2c4-7a10-7c3e-9b1e-000000000001"
const systems: DesktopSystem[] = ["windows", "macos"]

function harness(system: DesktopSystem, options: { copies?: ReviewCopy[] } = {}) {
  const copies = new Map(
    (
      options.copies ?? [
        { reviewId: REVIEW, snapshotId: "snap-1", digest: "digest-1" },
      ]
    ).map(
      (copy) => [copy.reviewId, copy],
    ),
  )
  const sent: unknown[] = []
  let emit: (event: DeviceEvent) => void = () => undefined
  const connection = {
    send: vi.fn(async (message: string) => {
      sent.push(JSON.parse(message))
    }),
    close: vi.fn(async () => undefined),
  }
  const open = vi.fn((onEvent: (event: DeviceEvent) => void) => {
    emit = onEvent
    return connection
  })
  const invoke = vi.fn(async (command: string): Promise<unknown> => {
    if (command === "desktop_snapshot_read_file") {
      return { content: "hello" }
    }
    throw new Error(`unexpected ${command}`)
  })
  const queryCodeMap = vi.fn(async (): Promise<unknown> => ({
    entries: [],
    truncated: false,
  }))
  const released = vi.fn()
  const hold = vi.fn(() => released)
  const dependencies = {
    system,
    listeners: createToolListeners({ invoke, queryCodeMap }),
    keepAwake: { shared: hold },
    open,
    accountId: () => "account-a",
    copies: {
      add: vi.fn(async (_account: string, copy: ReviewCopy) => {
        copies.set(copy.reviewId, copy)
      }),
      find: vi.fn(async (_account: string, reviewId: string) =>
        copies.get(reviewId) ?? null,
      ),
      unfinished: vi.fn(async () => [...copies.values()]),
      finish: vi.fn(async (_account: string, reviewId: string) => {
        copies.delete(reviewId)
      }),
      activeSnapshotIds: vi.fn(async () =>
        [...copies.values()].map((copy) => copy.snapshotId),
      ),
    },
    pruneCopies: vi.fn(async () => undefined),
    deleteSnapshot: vi.fn(async () => undefined),
    isReviewOver: vi.fn(async (reviewId: string): Promise<boolean> => !reviewId),
    cancelReview: vi.fn(async () => undefined),
    signIn: vi.fn(async () => undefined),
    log: vi.fn(),
  }
  const service = createDeviceToolService(dependencies)

  async function receive(message: unknown) {
    emit({ kind: "message", data: JSON.stringify(message) })
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0))
  }

  return {
    ...dependencies,
    service,
    connection,
    invoke,
    queryCodeMap,
    hold,
    released,
    sent,
    receive,
    emit: (event: DeviceEvent) => emit(event),
  }
}

function call(
  action: string,
  parameters: Record<string, unknown>,
  id = "call-1",
) {
  return {
    type: "tool_call",
    id,
    review_id: REVIEW,
    action,
    parameters,
  }
}

describe.each(systems)("device tools on %s", (system) => {
  it("has a listener for every action", () => {
    const h = harness(system)

    for (const action of toolActions) {
      expect(h.service.listens(action)).toBe(true)
    }
  })

  it.each([
    {
      action: "list_paths",
      parameters: { path_prefix: "src", max_results: 50 },
      command: "desktop_snapshot_list_paths",
      sentAs: { snapshotId: "snap-1", pathPrefix: "src", maxResults: 50 },
      result: { paths: ["src/a.ts"], truncated: false, skipped: 0 },
    },
    {
      action: "read_file",
      parameters: { path: "src/a.ts" },
      command: "desktop_snapshot_read_file",
      sentAs: { snapshotId: "snap-1", path: "src/a.ts" },
      result: { content: "hello" },
    },
    {
      action: "search_code",
      parameters: { query: "eval(", path_prefix: null },
      command: "desktop_snapshot_search",
      sentAs: { snapshotId: "snap-1", query: "eval(", pathPrefix: null },
      result: {
        matches: [],
        truncated: false,
        files_truncated: false,
        skipped_paths: 0,
        skipped_files: 0,
      },
    },
  ])("runs $action against the private copy", async (test) => {
    const h = harness(system)
    h.invoke.mockResolvedValue(test.result)
    h.service.connect()

    await h.receive(call(test.action, test.parameters))

    expect(h.invoke).toHaveBeenCalledWith(test.command, test.sentAs)
    expect(h.sent).toEqual([
      { type: "tool_result", id: "call-1", ok: true, result: test.result },
    ])
  })

  it("answers a code map query from the local database", async () => {
    const h = harness(system)
    h.service.connect()

    await h.receive(
      call("query_code_map", { kind: "route", path_prefix: null }),
    )

    expect(h.queryCodeMap).toHaveBeenCalledWith(
      { reviewId: REVIEW, snapshotId: "snap-1", digest: "digest-1" },
      { kind: "route", path_prefix: null },
    )
    expect(h.sent).toMatchObject([{ ok: true }])
  })

  it("sends a refusal from the file code as its error code", async () => {
    const h = harness(system)
    h.invoke.mockRejectedValue("path_excluded")
    h.service.connect()

    await h.receive(call("read_file", { path: ".env" }))

    expect(h.sent).toEqual([
      {
        type: "tool_result",
        id: "call-1",
        ok: false,
        error: { code: "path_excluded" },
      },
    ])
  })

  it("never sends a result carrying more than the contract allows", async () => {
    const h = harness(system)
    h.invoke.mockResolvedValue({
      content: "x",
      canonical_path: "/Users/someone/project",
    })
    h.service.connect()

    await h.receive(call("read_file", { path: "a" }))

    expect(h.sent).toMatchObject([
      { ok: false, error: { code: "internal_error" } },
    ])
    expect(JSON.stringify(h.sent)).not.toContain("/Users/someone")
  })

  it("refuses a review this computer holds no copy for", async () => {
    const h = harness(system, { copies: [] })
    h.service.connect()

    await h.receive(call("read_file", { path: "a" }))

    expect(h.invoke).not.toHaveBeenCalled()
    expect(h.sent).toMatchObject([
      { ok: false, error: { code: "snapshot_missing" } },
    ])
  })

  it("waits for a review that is still being created", async () => {
    const h = harness(system, { copies: [] })
    h.service.connect()
    const review = h.service.beginReview()

    h.emit({
      kind: "message",
      data: JSON.stringify(call("read_file", { path: "a" })),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.sent).toEqual([])

    await review.commit({
      reviewId: REVIEW,
      projectId: "project-1",
      snapshotId: "snap-2",
      digest: "d",
    })
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.invoke).toHaveBeenCalledWith("desktop_snapshot_read_file", {
      snapshotId: "snap-2",
      path: "a",
    })
  })

  it("answers again once a review that was abandoned is given up", async () => {
    const h = harness(system, { copies: [] })
    h.service.connect()
    const review = h.service.beginReview()
    h.emit({
      kind: "message",
      data: JSON.stringify(call("read_file", { path: "a" })),
    })

    review.abort()

    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent).toMatchObject([{ error: { code: "snapshot_missing" } }])
  })

  it("deletes the copy when the server says the review is over", async () => {
    const h = harness(system)
    h.service.connect()

    h.emit({
      kind: "message",
      data: JSON.stringify({ type: "review_closed", review_id: REVIEW }),
    })

    await vi.waitFor(() =>
      expect(h.deleteSnapshot).toHaveBeenCalledWith("snap-1"),
    )
    expect(h.copies.finish).toHaveBeenCalledWith(
      "account-a",
      REVIEW,
      "completed",
    )
  })

  it("stops every local review when asked, deleting the copies", async () => {
    const h = harness(system)
    h.service.connect()

    await h.service.stopReviews()

    expect(h.copies.finish).toHaveBeenCalledWith("account-a", REVIEW, "failed")
    expect(h.deleteSnapshot).toHaveBeenCalledWith("snap-1")
  })

  it("keeps one connection and keeps the computer awake while it lasts", () => {
    const h = harness(system)

    h.service.connect()
    h.service.connect()

    expect(h.open).toHaveBeenCalledOnce()
    expect(h.hold).toHaveBeenCalledOnce()
    h.emit({ kind: "stopped", reason: "idle" })
    expect(h.released).toHaveBeenCalledOnce()
    h.service.connect()
    expect(h.open).toHaveBeenCalledTimes(2)
  })

  // The server can keep an idle connection open long after this computer has
  // nothing left to read for.
  it.each([
    [
      "the server closes the last one",
      async (h: ReturnType<typeof harness>) => {
        h.emit({
          kind: "message",
          data: JSON.stringify({ type: "review_closed", review_id: REVIEW }),
        })
      },
    ],
    [
      "the user stops it",
      async (h: ReturnType<typeof harness>) => {
        await h.service.stopReviews()
      },
    ],
  ])(
    "lets the computer sleep on an open connection once %s",
    async (_ending, endReview) => {
      const h = harness(system)
      await h.service.resume()

      await endReview(h)

      await vi.waitFor(() => expect(h.released).toHaveBeenCalledOnce())
      expect(h.connection.close).not.toHaveBeenCalled()
    },
  )

  it("stays awake while another review is still going", async () => {
    const h = harness(system, {
      copies: [
        { reviewId: REVIEW, snapshotId: "snap-1", digest: "digest-1" },
        { reviewId: "other", snapshotId: "snap-2", digest: "digest-2" },
      ],
    })
    await h.service.resume()

    h.emit({
      kind: "message",
      data: JSON.stringify({ type: "review_closed", review_id: REVIEW }),
    })

    await vi.waitFor(() => expect(h.service.status().reviews).toBe(1))
    expect(h.released).not.toHaveBeenCalled()
  })

  it("stays awake again for a new review on the same connection", async () => {
    const h = harness(system)
    await h.service.resume()
    await h.service.stopReviews()

    await h.service.beginReview().commit({
      reviewId: "next",
      projectId: "project-1",
      snapshotId: "snap-2",
      digest: "digest-2",
    })

    expect(h.open).toHaveBeenCalledOnce()
    expect(h.hold).toHaveBeenCalledTimes(2)
  })

  it("closes the connection and lets the computer sleep when disconnected", () => {
    const h = harness(system)
    h.service.connect()

    h.service.disconnect()

    expect(h.connection.close).toHaveBeenCalledOnce()
    expect(h.released).toHaveBeenCalledOnce()
    expect(h.service.status().state).toBe("off")
  })

  it("renews the sign-in when the server asks", () => {
    const h = harness(system)
    h.service.connect()

    h.emit({ kind: "retrying", afterMs: 10_000, signInNeeded: false })
    expect(h.signIn).not.toHaveBeenCalled()
    h.emit({ kind: "retrying", afterMs: 20_000, signInNeeded: true })
    expect(h.signIn).toHaveBeenCalledOnce()
    expect(h.service.status().state).toBe("waiting")
  })

  it("connects at launch only when a local review is unfinished", async () => {
    const idle = harness(system, { copies: [] })
    await idle.service.resume()
    expect(idle.open).not.toHaveBeenCalled()

    const busy = harness(system)
    await busy.service.resume()
    expect(busy.open).toHaveBeenCalledOnce()
  })

  it("reports when it is reading files", async () => {
    const h = harness(system)
    let finish: (value: unknown) => void = () => undefined
    h.invoke.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    h.service.connect()
    h.emit({ kind: "connected" })

    h.emit({
      kind: "message",
      data: JSON.stringify(call("read_file", { path: "a" })),
    })
    await vi.waitFor(() => expect(h.service.status().reading).toBe(1))
    finish({ content: "" })

    await vi.waitFor(() => expect(h.service.status().reading).toBe(0))
    expect(h.service.status().state).toBe("connected")
  })

  it("reconnects at once when a new review starts during a retry wait", async () => {
    const h = harness(system)
    h.service.connect()
    h.emit({ kind: "retrying", afterMs: 300_000, signInNeeded: false })

    await h.service.beginReview().commit({
      reviewId: "review-2",
      projectId: "project-1",
      snapshotId: "snap-2",
      digest: "d",
    })

    expect(h.connection.close).toHaveBeenCalledOnce()
    expect(h.open).toHaveBeenCalledTimes(2)
  })

  it("leaves a working connection alone when a new review starts", async () => {
    const h = harness(system)
    h.service.connect()
    h.emit({ kind: "connected" })

    await h.service.beginReview().commit({
      reviewId: "review-2",
      projectId: "project-1",
      snapshotId: "snap-2",
      digest: "d",
    })

    expect(h.open).toHaveBeenCalledOnce()
  })

  it("clears the copy of a review that ended while the app was closed", async () => {
    const h = harness(system)
    h.isReviewOver.mockResolvedValue(true)

    await h.service.resume()

    expect(h.copies.finish).toHaveBeenCalledWith(
      "account-a",
      REVIEW,
      "completed",
    )
    expect(h.deleteSnapshot).toHaveBeenCalledWith("snap-1")
    expect(h.open).not.toHaveBeenCalled()
  })

  it("keeps a copy when it cannot find out whether the review ended", async () => {
    const h = harness(system)
    h.isReviewOver.mockRejectedValue(new Error("offline"))

    await h.service.resume()

    expect(h.copies.finish).not.toHaveBeenCalled()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it("deletes the copy of a review that ends before it is saved", async () => {
    const h = harness(system, { copies: [] })
    h.service.connect()
    const review = h.service.beginReview()
    h.emit({
      kind: "message",
      data: JSON.stringify({ type: "review_closed", review_id: REVIEW }),
    })

    await review.commit({
      reviewId: REVIEW,
      projectId: "project-1",
      snapshotId: "snap-3",
      digest: "d",
    })

    await vi.waitFor(() =>
      expect(h.deleteSnapshot).toHaveBeenCalledWith("snap-3"),
    )
  })

  it("stops answering a review that asks far too often", async () => {
    const h = harness(system)
    h.service.connect()

    for (let index = 0; index <= MAX_CALLS_PER_REVIEW; index += 1) {
      h.emit({
        kind: "message",
        data: JSON.stringify(call("read_file", { path: "a" }, `call-${index}`)),
      })
    }

    await vi.waitFor(() =>
      expect(h.sent).toHaveLength(MAX_CALLS_PER_REVIEW + 1),
    )
    expect(h.invoke).toHaveBeenCalledTimes(MAX_CALLS_PER_REVIEW)
    expect(h.sent).toContainEqual({
      type: "tool_result",
      id: `call-${MAX_CALLS_PER_REVIEW}`,
      ok: false,
      error: { code: "call_limit_reached" },
    })
  })

  it("clears copies no unfinished review is using, at launch", async () => {
    const h = harness(system)

    await h.service.resume()

    expect(h.pruneCopies).toHaveBeenCalledWith(["snap-1"])
  })

  it("leaves every copy in place while a review is being created", async () => {
    const h = harness(system)
    h.service.beginReview()

    await h.service.resume()

    expect(h.pruneCopies).not.toHaveBeenCalled()
  })

  it("logs each call without the path, the query or the result", async () => {
    const h = harness(system)
    h.service.connect()

    await h.receive(call("read_file", { path: "secret/name.ts" }))

    expect(h.log).toHaveBeenCalledWith({
      event: "device_tool",
      action: "read_file",
      outcome: "ok",
      durationMs: expect.any(Number),
    })
    expect(JSON.stringify(h.log.mock.calls)).not.toContain("secret")
    expect(JSON.stringify(h.log.mock.calls)).not.toContain("hello")
  })

  it("ignores a message outside the contract", async () => {
    const h = harness(system)
    h.service.connect()

    h.emit({ kind: "message", data: '{"type":"run_command"}' })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.sent).toEqual([])
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it("counts the reviews this computer is answering", async () => {
    const { service, isReviewOver, deleteSnapshot } = harness("macos", {
      copies: [],
    })

    await service.beginReview().commit({
      reviewId: REVIEW,
      snapshotId: "snap-1",
      digest: "digest-1",
      projectId: "project-1",
    })
    expect(service.status().reviews).toBe(1)

    await service.checkEnded()
    expect(service.status().reviews).toBe(1)

    isReviewOver.mockImplementation(async () => true)
    await service.checkEnded()
    expect(service.status().reviews).toBe(0)
    expect(deleteSnapshot).toHaveBeenCalledWith("snap-1")
  })

  it("forgets a review as soon as the app knows it is over", async () => {
    const { service, deleteSnapshot } = harness("windows")
    await service.resume()
    expect(service.status().reviews).toBe(1)

    await service.reviewOver(REVIEW)

    expect(service.status().reviews).toBe(0)
    expect(deleteSnapshot).toHaveBeenCalledWith("snap-1")
  })

  it("cancels its reviews and drops their copies when stopped", async () => {
    const { service, cancelReview, deleteSnapshot } = harness("macos")
    // A review that is already running cannot be cancelled.
    cancelReview.mockRejectedValue(new Error("conflict"))
    await service.resume()

    await service.stopReviews()

    expect(cancelReview).toHaveBeenCalledWith(REVIEW)
    expect(deleteSnapshot).toHaveBeenCalledWith("snap-1")
    expect(service.status().reviews).toBe(0)
  })
})
