import type { ToolParameters } from "../device-tools/protocol"

import type { CodeMapStore } from "./database"
import { isScannablePath, MAX_FILES, type ScanResult } from "./facts"

type CopiedFolder = {
  snapshotId: string
  /** The same contents give the same map, whichever copy they are in. */
  digest: string
}

type Dependencies = {
  store: CodeMapStore
  listPaths: (snapshotId: string) => Promise<string[]>
  /** Rejects for a file too large to read or not text. */
  readFile: (snapshotId: string, path: string) => Promise<string>
  scan: (files: Array<[string, Uint8Array]>) => Promise<ScanResult>
}

export function createCodeMaps({
  store,
  listPaths,
  readFile,
  scan,
}: Dependencies) {
  const building = new Map<string, Promise<void>>()

  async function build(accountId: string, copy: CopiedFolder) {
    if (await store.has(accountId, copy.digest)) {
      return
    }
    const encoder = new TextEncoder()
    const files: Array<[string, Uint8Array]> = []
    for (const path of (await listPaths(copy.snapshotId)).filter(
      isScannablePath,
    )) {
      if (files.length === MAX_FILES) {
        break
      }
      const content = await readFile(copy.snapshotId, path).catch(() => null)
      if (content !== null) {
        files.push([path, encoder.encode(content)])
      }
    }
    const result = await scan(files)
    await store.save(accountId, copy.digest, result.facts)
  }

  /** Builds the map unless one for these contents is already saved. */
  function ensure(accountId: string, copy: CopiedFolder) {
    const key = `${accountId}\n${copy.digest}`
    let pending = building.get(key)
    if (!pending) {
      pending = build(accountId, copy).finally(() => building.delete(key))
      building.set(key, pending)
    }
    return pending
  }

  return {
    ensure,

    async query(
      accountId: string,
      copy: CopiedFolder,
      parameters: ToolParameters<"query_code_map">,
    ) {
      await ensure(accountId, copy)
      return store.query(accountId, copy.digest, parameters)
    },
  }
}
