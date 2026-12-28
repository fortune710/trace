import { z } from "zod"

/**
 * Messages between the server and this app while it answers for a local folder.
 * Nothing outside the contract is accepted or sent. The shared examples are in
 * `backend/device_bridge/fixtures/contract.json`.
 */

export const codeMapKinds = [
  "file",
  "route",
  "policy_or_disclosure",
  "integration_reference",
  "import",
  "function",
  "outbound_request",
  "rule_hit",
] as const

export type CodeMapKind = (typeof codeMapKinds)[number]

export const MAX_PATHS = 500
export const MAX_SEARCH_MATCHES = 100
export const MAX_CODE_MAP_ENTRIES = 200
export const MAX_FILE_BYTES = 256_000

const identifier = z.string().min(1).max(64)
const relativePath = z.string().min(1).max(1024)
const count = z.number().int().min(0)
const lineNumber = z.number().int().min(1)
const errorCode = z.string().regex(/^[a-z0-9_]{1,64}$/)

const parameterSchemas = {
  list_paths: z.strictObject({
    path_prefix: relativePath.nullable(),
    max_results: z.number().int().min(1).max(MAX_PATHS),
  }),
  read_file: z.strictObject({ path: relativePath }),
  search_code: z.strictObject({
    query: z.string().min(1).max(1000),
    path_prefix: relativePath.nullable(),
  }),
  query_code_map: z.strictObject({
    kind: z.enum(codeMapKinds).nullable(),
    path_prefix: relativePath.nullable(),
  }),
}

const resultSchemas = {
  list_paths: z.strictObject({
    paths: z.array(relativePath).max(MAX_PATHS),
    truncated: z.boolean(),
    skipped: count,
  }),
  read_file: z.strictObject({
    content: z.string().max(MAX_FILE_BYTES),
  }),
  search_code: z.strictObject({
    matches: z
      .array(
        z.strictObject({
          path: relativePath,
          line_number: lineNumber,
          line: z.string().max(MAX_FILE_BYTES),
        }),
      )
      .max(MAX_SEARCH_MATCHES),
    truncated: z.boolean(),
    files_truncated: z.boolean(),
    skipped_paths: count,
    skipped_files: count,
  }),
  query_code_map: z.strictObject({
    entries: z
      .array(
        z.strictObject({
          kind: z.enum(codeMapKinds),
          path: relativePath,
          line: lineNumber,
          name: z.string().max(500).nullable(),
        }),
      )
      .max(MAX_CODE_MAP_ENTRIES),
    truncated: z.boolean(),
  }),
}

export type ToolAction = keyof typeof parameterSchemas
export const toolActions = Object.keys(parameterSchemas) as ToolAction[]

export type ToolParameters<A extends ToolAction> = z.infer<
  (typeof parameterSchemas)[A]
>
export type ToolResult<A extends ToolAction> = z.infer<
  (typeof resultSchemas)[A]
>

function toolCall<A extends ToolAction>(action: A) {
  return z.strictObject({
    type: z.literal("tool_call"),
    id: identifier,
    review_id: identifier,
    action: z.literal(action),
    parameters: parameterSchemas[action],
  })
}

const heartbeat = z.strictObject({ type: z.literal("heartbeat") })

const serverMessage = z.union([
  toolCall("list_paths"),
  toolCall("read_file"),
  toolCall("search_code"),
  toolCall("query_code_map"),
  z.strictObject({
    type: z.literal("review_closed"),
    review_id: identifier,
  }),
  heartbeat,
])

const deviceMessage = z.union([
  z.strictObject({
    type: z.literal("tool_result"),
    id: identifier,
    ok: z.literal(true),
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    type: z.literal("tool_result"),
    id: identifier,
    ok: z.literal(false),
    error: z.strictObject({ code: errorCode }),
  }),
  heartbeat,
])

export type ServerMessage = z.infer<typeof serverMessage>
export type DeviceMessage = z.infer<typeof deviceMessage>
export type ToolCall = Extract<ServerMessage, { type: "tool_call" }>

/** A message outside the contract. It never carries the message itself. */
export class ProtocolError extends Error {}

function parse<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ProtocolError(code)
  }
  return parsed.data
}

export function parseServerMessage(value: unknown): ServerMessage {
  return parse(serverMessage, value, "invalid_server_message")
}

export function parseDeviceMessage(value: unknown): DeviceMessage {
  return parse(deviceMessage, value, "invalid_device_message")
}

export function parseResult<A extends ToolAction>(
  action: A,
  value: unknown,
): ToolResult<A> {
  const schema = resultSchemas[action] as unknown as z.ZodType<ToolResult<A>>
  return parse(schema, value, "invalid_result")
}

export function toolSucceeded(
  id: string,
  result: Record<string, unknown>,
): DeviceMessage {
  return { type: "tool_result", id, ok: true, result }
}

export function toolFailed(id: string, code: string): DeviceMessage {
  return {
    type: "tool_result",
    id,
    ok: false,
    error: {
      code: errorCode.safeParse(code).success ? code : "internal_error",
    },
  }
}
