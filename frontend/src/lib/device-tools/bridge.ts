import { Channel, invoke } from "@tauri-apps/api/core"

import { runtimeConfig } from "@/lib/runtime-config"

import type { DeviceConnection, DeviceEvent } from "./service"

/** Opens the websocket that Rust holds for the page. */
export function openDeviceConnection(
  onEvent: (event: DeviceEvent) => void,
): DeviceConnection {
  const connectionId = crypto.randomUUID()
  const channel = new Channel<DeviceEvent>()
  channel.onmessage = onEvent

  const opened = invoke("desktop_device_open", {
    connectionId,
    baseUrl: runtimeConfig.apiBaseUrl,
    onEvent: channel,
  }).then(
    () => undefined,
    () => onEvent({ kind: "stopped", reason: "failed" }),
  )

  return {
    send: (message) =>
      invoke<void>("desktop_device_send", { connectionId, message }),
    // After the open, so the close cannot overtake it.
    close: () =>
      opened.then(() =>
        invoke<void>("desktop_device_close", { connectionId }),
      ),
  }
}
