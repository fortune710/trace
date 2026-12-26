import { Channel, invoke, isTauri } from "@tauri-apps/api/core"

import { runtimeConfig } from "@/lib/runtime-config"

type NotificationStreamHandlers = {
  onOpen: () => void
  onNotification: (data: string) => void
}

type DesktopStreamEvent =
  | { kind: "open" }
  | { kind: "notification"; data: string }
  | { kind: "end" }

const RETRY_MS = 3_000
const MAX_RETRY_MS = 30_000

/**
 * Listens for server-sent notification events. Returns a function that stops.
 *
 * In the desktop app Rust holds the cookies, which EventSource cannot send, so
 * Rust reads the stream there and `url` is not used.
 */
export function openNotificationStream(
  url: string,
  handlers: NotificationStreamHandlers,
): () => void {
  if (isTauri()) {
    return openDesktopStream(handlers)
  }

  if (typeof EventSource === "undefined") {
    return () => undefined
  }

  return openBrowserStream(url, handlers)
}

/**
 * EventSource reconnects by itself after a dropped connection, but gives up for
 * good on an error response, such as the proxy's while the server restarts.
 */
function openBrowserStream(
  url: string,
  handlers: NotificationStreamHandlers,
): () => void {
  let source: EventSource
  let delay = RETRY_MS
  let retry: number | undefined

  const listener = (event: MessageEvent<string>) =>
    handlers.onNotification(event.data)

  const connect = () => {
    source = new EventSource(url, { withCredentials: true })
    source.addEventListener("notification", listener as EventListener)
    source.onopen = () => {
      delay = RETRY_MS
      handlers.onOpen()
    }
    source.onerror = () => {
      if (source.readyState !== EventSource.CLOSED) {
        return
      }

      retry = window.setTimeout(connect, delay)
      delay = Math.min(delay * 2, MAX_RETRY_MS)
    }
  }

  connect()

  return () => {
    window.clearTimeout(retry)
    source.onopen = null
    source.onerror = null
    source.close()
  }
}

/** Unlike EventSource, Rust does not reconnect by itself, so that happens here. */
function openDesktopStream(handlers: NotificationStreamHandlers): () => void {
  let stopped = false
  let streamId = ""
  let delay = RETRY_MS
  let retry: number | undefined

  const reconnect = () => {
    if (stopped) {
      return
    }

    retry = window.setTimeout(connect, delay)
    delay = Math.min(delay * 2, MAX_RETRY_MS)
  }

  const connect = () => {
    streamId = crypto.randomUUID()
    const onEvent = new Channel<DesktopStreamEvent>()
    onEvent.onmessage = (event) => {
      if (stopped) {
        return
      }

      if (event.kind === "open") {
        delay = RETRY_MS
        handlers.onOpen()
      } else if (event.kind === "notification") {
        handlers.onNotification(event.data)
      } else {
        reconnect()
      }
    }

    invoke("desktop_notifications_open", {
      streamId,
      baseUrl: runtimeConfig.apiBaseUrl,
      onEvent,
    }).catch(reconnect)
  }

  connect()

  return () => {
    stopped = true
    window.clearTimeout(retry)
    invoke("desktop_notifications_close", { streamId }).catch(() => undefined)
  }
}
