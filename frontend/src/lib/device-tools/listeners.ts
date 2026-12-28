import type { PerSystem } from "./platform"
import type { ToolAction, ToolParameters } from "./protocol"
import type { ReviewCopy } from "./service"

/** Runs one kind of tool call against the private copy of a folder. */
export type Listener<A extends ToolAction> = (
  copy: ReviewCopy,
  parameters: ToolParameters<A>,
) => Promise<unknown>

export type ListenerTable = {
  [A in ToolAction]: PerSystem<Listener<A>>
}

type Dependencies = {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>
  queryCodeMap: (
    copy: ReviewCopy,
    parameters: ToolParameters<"query_code_map">,
  ) => Promise<unknown>
}

/**
 * One listener per action. None needs an operating-system command, so each is
 * shared: the file work is the same Rust code on Windows and macOS.
 */
export function createToolListeners({
  invoke,
  queryCodeMap,
}: Dependencies): ListenerTable {
  return {
    list_paths: {
      shared: ({ snapshotId }, parameters) =>
        invoke("desktop_snapshot_list_paths", {
          snapshotId,
          pathPrefix: parameters.path_prefix,
          maxResults: parameters.max_results,
        }),
    },
    read_file: {
      shared: ({ snapshotId }, parameters) =>
        invoke("desktop_snapshot_read_file", {
          snapshotId,
          path: parameters.path,
        }),
    },
    search_code: {
      shared: ({ snapshotId }, parameters) =>
        invoke("desktop_snapshot_search", {
          snapshotId,
          query: parameters.query,
          pathPrefix: parameters.path_prefix,
        }),
    },
    query_code_map: { shared: queryCodeMap },
  }
}
