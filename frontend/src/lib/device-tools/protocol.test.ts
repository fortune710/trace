import { describe, expect, it } from "vitest"

// The same examples are read by the server and by the Rust side of the app.
import contractText from "../../../../backend/device_bridge/fixtures/contract.json?raw"
import {
  ProtocolError,
  parseDeviceMessage,
  parseResult,
  parseServerMessage,
  toolFailed,
  toolSucceeded,
  type ToolAction,
} from "./protocol"

type MessageCase = { name: string; message: unknown }
type ResultCase = { name: string; action: ToolAction; result: unknown }

const contract = JSON.parse(contractText) as {
  to_device: { valid: MessageCase[]; invalid: MessageCase[] }
  to_server: { valid: MessageCase[]; invalid: MessageCase[] }
  results: { valid: ResultCase[]; invalid: ResultCase[] }
}

describe("messages from the server", () => {
  it.each(contract.to_device.valid)("accepts: $name", ({ message }) => {
    expect(parseServerMessage(message)).toEqual(message)
  })

  it.each(contract.to_device.invalid)("rejects: $name", ({ message }) => {
    expect(() => parseServerMessage(message)).toThrow(ProtocolError)
  })
})

describe("messages to the server", () => {
  it.each(contract.to_server.valid)("accepts: $name", ({ message }) => {
    expect(parseDeviceMessage(message)).toEqual(message)
  })

  it.each(contract.to_server.invalid)("rejects: $name", ({ message }) => {
    expect(() => parseDeviceMessage(message)).toThrow(ProtocolError)
  })

  it("builds the two shapes of a result", () => {
    expect(toolSucceeded("call-1", { content: "a" })).toEqual({
      type: "tool_result",
      id: "call-1",
      ok: true,
      result: { content: "a" },
    })
    expect(toolFailed("call-1", "path_not_found")).toEqual({
      type: "tool_result",
      id: "call-1",
      ok: false,
      error: { code: "path_not_found" },
    })
  })

  it("never sends free text as an error code", () => {
    expect(toolFailed("call-1", "No such file: /Users/someone/x")).toEqual({
      type: "tool_result",
      id: "call-1",
      ok: false,
      error: { code: "internal_error" },
    })
  })
})

describe("action results", () => {
  it.each(contract.results.valid)("accepts: $name", ({ action, result }) => {
    expect(parseResult(action, result)).toEqual(result)
  })

  it.each(contract.results.invalid)("rejects: $name", ({ action, result }) => {
    expect(() => parseResult(action, result)).toThrow(ProtocolError)
  })

  it("never repeats what was in a rejected result", () => {
    const secret = "SECRET-FILE-CONTENT"

    try {
      parseResult("read_file", { content: secret, extra: secret })
      expect.unreachable()
    } catch (error) {
      expect(String(error)).not.toContain(secret)
      expect(JSON.stringify(error)).not.toContain(secret)
      expect((error as Error).cause).toBeUndefined()
    }
  })
})
