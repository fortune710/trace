type CopiedFolder = {
  snapshotId: string
  digest: string
}

export type PreparedCopy = CopiedFolder & {
  integrityAlgorithm: "sha256-directory-manifest-v1"
  /** The computer that holds the copy and will answer for it. */
  deviceId: string
}

type NativeCopy = {
  integrityAlgorithm: "sha256-directory-manifest-v1"
  digest: string
}

type Dependencies = {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  copyFolder: (canonicalPath: string, snapshotId: string) => Promise<NativeCopy>
  codeMaps: {
    ensure(accountId: string, copy: CopiedFolder): Promise<void>
  }
  newId: () => string
  log: (event: "code_map_failed") => void
}

/** The private copies of local folders. No folder contents leave through here. */
export function createReviewDevice({
  invoke,
  copyFolder,
  codeMaps,
  newId,
  log,
}: Dependencies) {
  async function copy(canonicalPath: string) {
    const snapshotId = newId()
    const taken = await copyFolder(canonicalPath, snapshotId)
    return {
      snapshotId,
      integrityAlgorithm: taken.integrityAlgorithm,
      digest: taken.digest,
    }
  }

  /** Whatever is left behind is removed at the next launch. */
  async function discard(snapshotId: string) {
    await invoke("desktop_snapshot_delete", { snapshotId }).catch(
      () => undefined,
    )
  }

  /** The review's own tool calls build the map again if this fails. */
  async function buildMap(accountId: string, copied: CopiedFolder) {
    await codeMaps
      .ensure(accountId, {
        snapshotId: copied.snapshotId,
        digest: copied.digest,
      })
      .catch(() => log("code_map_failed"))
  }

  return {
    discard,
    buildMap,

    async prepare(canonicalPath: string): Promise<PreparedCopy> {
      const copied = await copy(canonicalPath)
      try {
        const deviceId = (await invoke("desktop_device_id")) as string
        return { ...copied, deviceId }
      } catch (error) {
        await discard(copied.snapshotId)
        throw error
      }
    },

    /** Maps a folder when it is connected, so a first review starts ready. */
    async mapFolder(accountId: string, canonicalPath: string) {
      let copied: CopiedFolder
      try {
        copied = await copy(canonicalPath)
      } catch {
        log("code_map_failed")
        return
      }
      await buildMap(accountId, copied)
      await discard(copied.snapshotId)
    },
  }
}

export type ReviewDevice = ReturnType<typeof createReviewDevice>
