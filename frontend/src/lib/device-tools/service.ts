import type { ListenerTable, Listener } from "./listeners"
import { forSystem, type DesktopSystem, type KeepAwake, type PerSystem } from "./platform"
import {
  parseResult,
  parseServerMessage,
  toolActions,
  toolFailed,
  toolSucceeded,
  type ServerMessage,
  type ToolAction,
  type ToolCall,
} from "./protocol"

/** What Rust reports about the connection. */
export type DeviceEvent =
  | { kind: "connected" }
  | { kind: "message"; data: string }
  | { kind: "retrying"; afterMs: number; signInNeeded: boolean }
  | { kind: "stopped"; reason: "idle" | "replaced" | "refused" | "failed" }

export type DeviceConnection = {
  send(message: string): Promise<void>
  close(): Promise<void>
}

export type ReviewCopy = {
  reviewId: string
  snapshotId: string
  /** The fingerprint of the folder's contents when it was copied. */
  digest: string
}

export type NewReviewCopy = ReviewCopy & {
  projectId: string
}

/** Which private copy answers for which review, per account. */
export type ReviewCopyStore = {
  add(accountId: string, copy: NewReviewCopy): Promise<void>
  find(accountId: string, reviewId: string): Promise<ReviewCopy | null>
  unfinished(accountId: string): Promise<ReviewCopy[]>
  /** Every account's copies that are still in use. */
  activeSnapshotIds(): Promise<string[]>
  finish(
    accountId: string,
    reviewId: string,
    status: "completed" | "failed",
  ): Promise<void>
}

export type DeviceLogEntry = {
  event: "device_tool" | "device_connection"
  action?: ToolAction
  outcome: string
  durationMs?: number
}

export type DeviceToolStatus = {
  state: "off" | "connecting" | "connected" | "waiting"
  /** Calls being answered now. */
  reading: number
  /** Local reviews this computer still holds a copy for. */
  reviews: number
}

type Dependencies = {
  system: DesktopSystem
  listeners: ListenerTable
  keepAwake: PerSystem<KeepAwake>
  open: (onEvent: (event: DeviceEvent) => void) => DeviceConnection
  accountId: () => string | undefined
  copies: ReviewCopyStore
  deleteSnapshot: (snapshotId: string) => Promise<unknown>
  /** Deletes every copy that is not in the list. */
  pruneCopies: (keep: string[]) => Promise<unknown>
  /** Asks the server. A review it no longer knows about is over. */
  isReviewOver: (reviewId: string) => Promise<boolean>
  /** Rejects for a review that can no longer be cancelled. */
  cancelReview: (reviewId: string) => Promise<unknown>
  signIn: () => Promise<unknown>
  log: (entry: DeviceLogEntry) => void
}

/**
 * A review has at most a hundred agents, so this is far above honest use and
 * still stops a server that never stops asking.
 */
export const MAX_CALLS_PER_REVIEW = 5_000

function errorCode(error: unknown) {
  // Rust commands reject with their code as a string.
  return typeof error === "string" ? error : "internal_error"
}

export function createDeviceToolService(dependencies: Dependencies) {
  const { system, listeners, copies } = dependencies
  const creating = new Set<Promise<unknown>>()
  const subscribers = new Set<() => void>()
  const calls = new Map<string, number>()
  let connection: DeviceConnection | undefined
  let release: (() => void) | undefined
  let status: DeviceToolStatus = { state: "off", reading: 0, reviews: 0 }

  function update(next: Partial<DeviceToolStatus>) {
    status = { ...status, ...next }
    subscribers.forEach((subscriber) => subscriber())
  }

  function stayAwake() {
    release ??= forSystem(dependencies.keepAwake, system)()
  }

  function letSleep() {
    release?.()
    release = undefined
  }

  function ended() {
    connection = undefined
    letSleep()
    update({ state: "off" })
  }

  async function findCopy(accountId: string, reviewId: string) {
    const copy = await copies.find(accountId, reviewId)
    if (copy || creating.size === 0) {
      return copy
    }
    // The server can ask before the app has saved which copy the review uses.
    await Promise.all(creating)
    return copies.find(accountId, reviewId)
  }

  function listener<A extends ToolAction>(action: A): Listener<A> {
    return forSystem(listeners[action], system) as Listener<A>
  }

  async function answer(call: ToolCall) {
    const asked = (calls.get(call.review_id) ?? 0) + 1
    calls.set(call.review_id, asked)
    if (asked > MAX_CALLS_PER_REVIEW) {
      throw "call_limit_reached"
    }

    const accountId = dependencies.accountId()
    const copy = accountId ? await findCopy(accountId, call.review_id) : null
    if (!copy) {
      throw "snapshot_missing"
    }
    const run = listener(call.action) as Listener<ToolAction>
    // Checking the result here keeps anything extra from leaving the computer.
    return parseResult(call.action, await run(copy, call.parameters))
  }

  async function handle(call: ToolCall, replyTo: DeviceConnection) {
    const startedAt = Date.now()
    update({ reading: status.reading + 1 })
    let outcome = "ok"
    let message
    try {
      message = toolSucceeded(call.id, await answer(call))
    } catch (error) {
      outcome = errorCode(error)
      message = toolFailed(call.id, outcome)
    }
    update({ reading: status.reading - 1 })
    dependencies.log({
      event: "device_tool",
      action: call.action,
      outcome,
      durationMs: Date.now() - startedAt,
    })
    // A closed connection has already failed the call on the server.
    await replyTo.send(JSON.stringify(message)).catch(() => undefined)
  }

  async function countReviews(accountId: string | undefined) {
    const reviews = accountId
      ? (await copies.unfinished(accountId)).length
      : 0
    update({ reviews })
    // The server can keep an idle connection open, so staying awake follows
    // the reviews as well as the connection.
    if (reviews === 0) {
      letSleep()
    } else if (connection) {
      stayAwake()
    }
    return reviews
  }

  async function finish(
    accountId: string,
    copy: ReviewCopy,
    outcome: "completed" | "failed",
  ) {
    await copies.finish(accountId, copy.reviewId, outcome)
    await countReviews(accountId)
    // Whatever is left behind is removed at the next launch.
    await dependencies.deleteSnapshot(copy.snapshotId).catch(() => undefined)
  }

  /** Deletes the copies of reviews that have ended; returns how many go on. */
  async function checkEnded() {
    const accountId = dependencies.accountId()
    if (!accountId) {
      return countReviews(accountId)
    }
    for (const copy of await copies.unfinished(accountId)) {
      const over = await dependencies
        .isReviewOver(copy.reviewId)
        .catch(() => false)
      if (over) {
        await finish(accountId, copy, "completed")
      }
    }
    return countReviews(accountId)
  }

  async function reviewOver(reviewId: string) {
    const accountId = dependencies.accountId()
    const copy = accountId ? await findCopy(accountId, reviewId) : null
    if (accountId && copy) {
      await finish(accountId, copy, "completed")
    }
  }

  function received(data: string, from: DeviceConnection) {
    let message: ServerMessage
    try {
      message = parseServerMessage(JSON.parse(data))
    } catch {
      return
    }
    if (message.type === "tool_call") {
      void handle(message, from)
    } else if (message.type === "review_closed") {
      void reviewOver(message.review_id)
    }
  }

  function connect() {
    if (connection) {
      return
    }
    update({ state: "connecting" })
    stayAwake()
    const opened: DeviceConnection = dependencies.open((event) => {
      // Events from a connection that was replaced no longer count.
      if (connection !== opened) {
        return
      }
      if (event.kind === "message") {
        received(event.data, opened)
      } else if (event.kind === "connected") {
        update({ state: "connected" })
        dependencies.log({ event: "device_connection", outcome: "connected" })
      } else if (event.kind === "retrying") {
        update({ state: "waiting" })
        dependencies.log({
          event: "device_connection",
          outcome: event.signInNeeded ? "sign_in_needed" : "retrying",
        })
        if (event.signInNeeded) {
          void dependencies.signIn().catch(() => undefined)
        }
      } else {
        dependencies.log({
          event: "device_connection",
          outcome: `stopped_${event.reason}`,
        })
        ended()
      }
    })
    connection = opened
  }

  function disconnect() {
    if (connection) {
      void connection.close().catch(() => undefined)
      ended()
    }
  }

  return {
    connect,
    disconnect,

    listens(action: ToolAction) {
      return toolActions.includes(action) && Boolean(listener(action))
    },

    status: () => status,

    subscribe(subscriber: () => void) {
      subscribers.add(subscriber)
      return () => {
        subscribers.delete(subscriber)
      }
    },

    /**
     * Call before asking the server to start a review, so a question about it
     * waits until its copy is saved.
     */
    beginReview() {
      let settle: () => void = () => undefined
      const pending = new Promise<void>((resolve) => {
        settle = resolve
      })
      creating.add(pending)
      const done = () => {
        creating.delete(pending)
        settle()
      }

      return {
        async commit(copy: NewReviewCopy) {
          const accountId = dependencies.accountId()
          try {
            if (accountId) {
              await copies.add(accountId, copy)
              await countReviews(accountId)
              // The request just succeeded, so there is no reason to wait out
              // a retry delay.
              if (status.state === "waiting") {
                disconnect()
              }
              connect()
            }
          } finally {
            done()
          }
        },
        abort: done,
      }
    },

    checkEnded,
    reviewOver,

    /**
     * At launch: delete the copies of reviews that ended while the app was
     * closed, and connect if any review is still going.
     */
    async resume() {
      const accountId = dependencies.accountId()
      if (!accountId) {
        await countReviews(accountId)
        return
      }
      if ((await checkEnded()) > 0) {
        connect()
      }

      const keep = await copies.activeSnapshotIds()
      // A copy being made now is not in the list yet.
      if (creating.size === 0) {
        await dependencies.pruneCopies(keep).catch(() => undefined)
      }
    },

    /** Cancels this computer's local reviews and deletes their copies. */
    async stopReviews() {
      const accountId = dependencies.accountId()
      if (!accountId) {
        return
      }
      for (const copy of await copies.unfinished(accountId)) {
        // A running review cannot be cancelled. It fails when it next asks.
        await dependencies.cancelReview(copy.reviewId).catch(() => undefined)
        await finish(accountId, copy, "failed")
      }
    },
  }
}

export type DeviceToolService = ReturnType<typeof createDeviceToolService>
