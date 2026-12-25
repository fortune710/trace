import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"

import { LocalProjectCreationError, LocalSourceValidationError, type DesktopProjectRecord } from "@/lib/desktop-projects"
import { LocalProjectsDatabase } from "@/lib/local-projects-database"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

const mockedInvoke = vi.mocked(invoke)

beforeEach(() => {
  mockedInvoke.mockReset()
})

describe("LocalProjectsDatabase", () => {
  const localProject: DesktopProjectRecord = {
    id: "local:project-a",
    accountId: "account-a",
    persistence: "local",
    name: "Device project",
    category: "productivity",
    source: {
      kind: "local",
      sourceId: "source-a",
      displayName: "Device project",
      canonicalPath: "/Users/example/Device project",
      availability: "available",
      lastValidatedAt: "2026-10-16T00:00:00.000Z",
    },
    createdAt: "2026-10-16T00:00:00.000Z",
    updatedAt: "2026-10-16T00:00:00.000Z",
    apiLastFetchedAt: null,
    apiCacheStatus: "not_applicable",
  }

  it("always scopes reads by account", async () => {
    const select = vi.fn().mockResolvedValue([])
    const database = new LocalProjectsDatabase(Promise.resolve({
      execute: vi.fn(),
      select,
      transaction: vi.fn(),
    }))

    await database.list("account-a")
    await database.get("account-b", "project-b")
    expect(select.mock.calls[0][1]).toEqual(["account-a"])
    expect(select.mock.calls[1][1]).toEqual(["account-b", "project-b"])
  })

  it("does not resolve or revalidate another account's source mapping", async () => {
    const select = vi.fn().mockResolvedValue([])
    const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 })
    const database = new LocalProjectsDatabase(Promise.resolve({ execute, select, transaction: vi.fn() }))

    await expect(database.resolve("account-b", "source-a")).resolves.toBeNull()
    await expect(database.revalidate("account-b", "source-a")).rejects.toEqual(
      expect.objectContaining({ code: "missing", message: "missing" }) as LocalSourceValidationError,
    )

    expect(mockedInvoke).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledWith(expect.stringContaining("local_sources"), ["account-b", "source-a"])
  })

  it("revalidates a source within its account and updates its safe status", async () => {
    mockedInvoke.mockResolvedValue({ displayName: "Device project" })
    const select = vi.fn().mockResolvedValue([{
      source_id: "source-a",
      display_name: "Device project",
      canonical_path: "/Users/example/Device project",
      availability: "available",
      last_validated_at: null,
    }])
    const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 })
    const database = new LocalProjectsDatabase(Promise.resolve({ execute, select, transaction: vi.fn() }))

    const result = await database.revalidate("account-a", "source-a")

    expect(result).toMatchObject({ sourceId: "source-a", availability: "available" })
    expect(mockedInvoke).toHaveBeenCalledWith("validate_local_folder", { canonicalPath: "/Users/example/Device project" })
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE local_sources"), expect.arrayContaining(["account-a", "source-a"]))
  })

  it("records a missing source and returns a path-free validation error", async () => {
    mockedInvoke.mockRejectedValue({ code: "missing" })
    const select = vi.fn().mockResolvedValue([{
      source_id: "source-a",
      display_name: "Device project",
      canonical_path: "/Users/example/Device project",
      availability: "available",
      last_validated_at: null,
    }])
    const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 })
    const database = new LocalProjectsDatabase(Promise.resolve({ execute, select, transaction: vi.fn() }))

    await expect(database.revalidate("account-a", "source-a")).rejects.toEqual(
      expect.objectContaining({ code: "missing", message: "missing" }) as LocalSourceValidationError,
    )
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE local_sources"), expect.arrayContaining(["missing", "account-a", "source-a"]))
  })

  it.each(["not_directory", "permission_denied", "unreadable", "validation_failed"] as const)(
    "records a %s source validation failure without exposing its path",
    async (code) => {
      mockedInvoke.mockRejectedValue({ code, path: "/Users/private/secret" })
      const select = vi.fn().mockResolvedValue([{
        source_id: "source-a",
        display_name: "Device project",
        canonical_path: "/Users/example/Device project",
        availability: "available",
        last_validated_at: null,
      }])
      const execute = vi.fn().mockResolvedValue({ rowsAffected: 1 })
      const database = new LocalProjectsDatabase(Promise.resolve({ execute, select, transaction: vi.fn() }))

      await expect(database.revalidate("account-a", "source-a")).rejects.toEqual(
        expect.objectContaining({ code, message: code }) as LocalSourceValidationError,
      )
      expect(execute.mock.calls.some(([, values]) =>
        Array.isArray(values) && values.includes("/Users/private/secret"),
      )).toBe(false)
    },
  )

  it("rejects an existing local project by account and path without writing", async () => {
    const select = vi.fn().mockResolvedValue([{ id: "local:existing" }])
    const transaction = vi.fn()
    const database = new LocalProjectsDatabase(Promise.resolve({ execute: vi.fn(), select, transaction }))

    await expect(database.insertLocal(localProject)).rejects.toEqual(
      expect.objectContaining({ code: "already_exists", message: "already_exists" }) as LocalProjectCreationError,
    )

    expect(transaction).not.toHaveBeenCalled()
  })

  it("writes a new local project and its source in one transaction", async () => {
    const execute = vi.fn()
    const select = vi.fn().mockResolvedValue([])
    const transaction = vi.fn().mockResolvedValue(undefined)
    const database = new LocalProjectsDatabase(Promise.resolve({ execute, select, transaction }))

    await database.insertLocal(localProject)

    expect(execute).not.toHaveBeenCalled()
    expect(transaction).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ query: expect.stringContaining("INSERT INTO local_sources") }),
      expect.objectContaining({
        query: expect.stringContaining("local_canonical_path"),
        values: expect.arrayContaining(["/Users/example/Device project"]),
      }),
    ])
  })

  it("maps the database uniqueness constraint to a stable duplicate error", async () => {
    const select = vi.fn().mockResolvedValue([])
    // Tauri rejects with the command's error string, not an Error instance.
    const transaction = vi.fn().mockRejectedValue(
      "error returned from database: (code: 2067) UNIQUE constraint failed: desktop_projects.account_id, desktop_projects.local_canonical_path",
    )
    const database = new LocalProjectsDatabase(Promise.resolve({ execute: vi.fn(), select, transaction }))

    await expect(database.insertLocal(localProject)).rejects.toEqual(
      expect.objectContaining({ code: "already_exists", message: "already_exists" }) as LocalProjectCreationError,
    )
  })

  function databaseWithSource(pathStillUsed: boolean, usageQueryFails = false) {
    const select = vi.fn(async (query: string) => {
      if (query.startsWith("SELECT canonical_path FROM local_sources")) {
        return [{ canonical_path: "/Users/example/Device project" }]
      }
      if (query.startsWith("SELECT source_id FROM local_sources WHERE canonical_path")) {
        if (usageQueryFails) throw new Error("database is locked")
        return pathStillUsed ? [{ source_id: "source-b" }] : []
      }
      return []
    })

    return new LocalProjectsDatabase(Promise.resolve({
      execute: vi.fn(),
      select: select as never,
      transaction: vi.fn(),
    }))
  }

  it("stops restoring a folder that nothing uses any more", async () => {
    await databaseWithSource(false).disconnect("account-a", "source-a")

    expect(mockedInvoke).toHaveBeenCalledWith("forget_local_folder", {
      canonicalPath: "/Users/example/Device project",
    })
  })

  it("still disconnects when the folder's use cannot be checked", async () => {
    await databaseWithSource(false, true).disconnect("account-a", "source-a")

    expect(mockedInvoke).not.toHaveBeenCalled()
  })

  it("keeps restoring a folder that another project still uses", async () => {
    await databaseWithSource(true).disconnect("account-a", "source-a")

    expect(mockedInvoke).not.toHaveBeenCalled()
  })
})
