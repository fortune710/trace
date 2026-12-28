import { describe, expect, it, vi } from "vitest"

import { createCodeMaps } from "./code-maps"
import type { ScanResult } from "./scanner"

const copy = { snapshotId: "snap-1", digest: "digest-1" }
const parameters = { kind: null, path_prefix: null }

function harness() {
  const saved = new Set<string>()
  const store = {
    has: vi.fn(async (_account: string, digest: string) => saved.has(digest)),
    save: vi.fn(async (_account: string, digest: string) => {
      saved.add(digest)
    }),
    query: vi.fn(async () => ({ entries: [], truncated: false })),
  }
  const listPaths = vi.fn(async () => [
    "src/a.ts",
    "logo.png",
    "node_modules/x.js",
    "big.json",
  ])
  const readFile = vi.fn(async (_snapshot: string, path: string) => {
    if (path === "big.json") {
      throw "file_too_large"
    }
    return "const é = 1"
  })
  const scan = vi.fn(
    async (files: Array<[string, Uint8Array]>): Promise<ScanResult> => ({
      facts: files.map(([path]) => ({
        kind: "file",
        path,
        line: 1,
        name: null,
      })),
      frameworks: [],
      skipped: { excluded: 0, oversized: 0, binary: 0, limit: 0 },
    }),
  )
  const maps = createCodeMaps({ store, listPaths, readFile, scan })
  return { maps, store, listPaths, readFile, scan }
}

describe("code maps", () => {
  it("reads only the files the scanner wants and saves what it finds", async () => {
    const h = harness()

    await h.maps.ensure("account-a", copy)

    expect(h.readFile.mock.calls.map(([, path]) => path)).toEqual([
      "src/a.ts",
      "big.json",
    ])
    expect(h.scan.mock.calls[0][0]).toEqual([
      ["src/a.ts", new TextEncoder().encode("const é = 1")],
    ])
    expect(h.store.save).toHaveBeenCalledWith("account-a", "digest-1", [
      { kind: "file", path: "src/a.ts", line: 1, name: null },
    ])
  })

  it("does not rebuild a map for the same folder contents", async () => {
    const h = harness()

    await h.maps.ensure("account-a", copy)
    await h.maps.ensure("account-a", { ...copy, snapshotId: "snap-2" })

    expect(h.scan).toHaveBeenCalledOnce()
  })

  it("builds once when two calls want the same map together", async () => {
    const h = harness()

    await Promise.all([
      h.maps.ensure("account-a", copy),
      h.maps.ensure("account-a", copy),
    ])

    expect(h.scan).toHaveBeenCalledOnce()
  })

  it("tries again after a build that failed", async () => {
    const h = harness()
    h.scan.mockRejectedValueOnce(new Error("no worker"))

    await expect(h.maps.ensure("account-a", copy)).rejects.toThrow()
    await h.maps.ensure("account-a", copy)

    expect(h.store.save).toHaveBeenCalledOnce()
  })

  it("builds a missing map before answering a query", async () => {
    const h = harness()

    await h.maps.query("account-a", copy, parameters)

    expect(h.store.save).toHaveBeenCalledOnce()
    expect(h.store.query).toHaveBeenCalledWith(
      "account-a",
      "digest-1",
      parameters,
    )
  })
})
