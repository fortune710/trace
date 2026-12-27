import { invoke } from "@tauri-apps/api/core"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { QueryCacheDatabase } from "@/lib/query-cache-database"
import { CACHE_MAX_AGE_MS, CACHE_MAX_ROWS } from "@/lib/query-cache-policy"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

const mockedInvoke = vi.mocked(invoke)

const entry = {
  queryHash: '["reviews","review-a"]',
  queryKey: ["reviews", "review-a"],
  data: { id: "review-a" },
  dataUpdatedAt: 1_000,
}

function fakeDatabase(rows: unknown[] = []) {
  const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 })
  const select = vi.fn().mockResolvedValue(rows)
  const database = new QueryCacheDatabase(
    Promise.resolve({ execute, select, transaction: vi.fn() }),
  )
  return { database, execute, select }
}

function statements(execute: ReturnType<typeof vi.fn>) {
  return execute.mock.calls as Array<[string, unknown[]]>
}

beforeEach(() => {
  mockedInvoke.mockReset()
})

describe("QueryCacheDatabase", () => {
  it("scopes every read, write and delete by account", async () => {
    const { database, execute, select } = fakeDatabase()

    await database.read("account-a", { appVersion: "1.0.0", now: 5_000 })
    await database.write("account-a", entry, "1.0.0")
    await database.remove("account-a", entry.queryHash)

    for (const [query, values] of [
      ...statements(execute),
      ...statements(select),
    ]) {
      expect(query).toContain("account_id")
      expect(values).toContain("account-a")
    }
  })

  it("keeps one row per key", async () => {
    const { database, execute } = fakeDatabase()

    await database.write("account-a", entry, "1.0.0")

    const [query, values] = statements(execute)[0]
    expect(query).toContain("ON CONFLICT (account_id, query_hash) DO UPDATE")
    expect(values).toEqual([
      "account-a",
      entry.queryHash,
      JSON.stringify(entry.queryKey),
      JSON.stringify(entry.data),
      entry.dataUpdatedAt,
      "1.0.0",
    ])
  })

  it("deletes rows that are too old or from another app version before reading", async () => {
    const { database, execute, select } = fakeDatabase()
    const now = 10 * CACHE_MAX_AGE_MS

    await database.read("account-a", { appVersion: "2.0.0", now })

    const [query, values] = statements(execute)[0]
    expect(query).toContain("DELETE FROM query_cache")
    expect(values).toEqual(["account-a", now - CACHE_MAX_AGE_MS, "2.0.0"])
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(
      select.mock.invocationCallOrder[0],
    )
  })

  it("returns stored entries and drops unreadable ones", async () => {
    const { database, execute } = fakeDatabase([
      {
        query_hash: entry.queryHash,
        query_key: JSON.stringify(entry.queryKey),
        data: JSON.stringify(entry.data),
        data_updated_at: entry.dataUpdatedAt,
      },
      {
        query_hash: "broken",
        query_key: '["reviews","broken"]',
        data: "{",
        data_updated_at: 1,
      },
    ])

    await expect(
      database.read("account-a", { appVersion: "1.0.0", now: 5_000 }),
    ).resolves.toEqual([entry])
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM query_cache"),
      ["account-a", "broken"],
    )
  })

  it("drops the oldest rows past the limit after a write", async () => {
    const { database, execute } = fakeDatabase()

    await database.write("account-a", entry, "1.0.0")

    const [query, values] = statements(execute)[1]
    expect(query).toContain("ORDER BY data_updated_at DESC")
    expect(values).toEqual(["account-a", CACHE_MAX_ROWS])
  })

  it("measures an entry in bytes, not characters", async () => {
    const { database, execute } = fakeDatabase()

    // Under a million characters, but three bytes each.
    await database.write(
      "account-a",
      { ...entry, data: { body: "\u754c".repeat(400_000) } },
      "1.0.0",
    )

    expect(statements(execute)).toHaveLength(1)
    expect(statements(execute)[0][0]).toContain("DELETE")
  })

  it("does not keep an entry that is too large, or an older copy of it", async () => {
    const { database, execute } = fakeDatabase()

    await database.write(
      "account-a",
      { ...entry, data: { body: "x".repeat(1_000_001) } },
      "1.0.0",
    )

    expect(statements(execute)).toHaveLength(1)
    expect(statements(execute)[0][0]).toContain("DELETE FROM query_cache")
    expect(statements(execute)[0][1]).toEqual(["account-a", entry.queryHash])
  })

  it("remembers the last account and no other identity", async () => {
    const { database, select, execute } = fakeDatabase([
      { account_id: "account-a", projects_synced_at: null },
    ])

    await expect(database.account()).resolves.toEqual({
      accountId: "account-a",
      projectsSyncedAt: null,
    })
    expect(select.mock.calls[0][0]).toContain("query_cache_account")

    await database.setAccount("account-b")
    expect(statements(execute)[0][1]).toEqual(["account-b"])

    await database.markProjectsSynced("account-b", "2026-12-26T00:00:00Z")
    expect(statements(execute)[1][1]).toEqual([
      "2026-12-26T00:00:00Z",
      "account-b",
    ])
  })

  it("wipes through the native command, which also rebuilds the file", async () => {
    const { database, execute } = fakeDatabase()

    await database.wipe()

    expect(mockedInvoke).toHaveBeenCalledWith("wipe_local_cache")
    expect(execute).not.toHaveBeenCalled()
  })
})
