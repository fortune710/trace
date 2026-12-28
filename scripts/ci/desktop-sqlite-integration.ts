import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { Database } from "bun:sqlite"

import { CodeMapDatabase, MAX_STORED_MAPS } from "../../frontend/src/lib/code-map/database"
import { ReviewCopyDatabase } from "../../frontend/src/lib/device-tools/review-copies"
import { QueryCacheDatabase } from "../../frontend/src/lib/query-cache-database"
import {
  CACHE_MAX_AGE_MS,
  CACHE_MAX_ROWS,
} from "../../frontend/src/lib/query-cache-policy"

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "trace-desktop-sqlite-"))
const database = new Database(path.join(temporaryDirectory, "trace.db"))

// The app's own store, run against a real database.
async function checkQueryCache() {
  const cache = new QueryCacheDatabase(
    Promise.resolve({
      execute: async (query: string, values: unknown[] = []) => ({
        rowsAffected: database.query(query).run(...(values as string[])).changes,
      }),
      select: async <T>(query: string, values: unknown[] = []) =>
        database.query(query).all(...(values as string[])) as T[],
      transaction: async () => {
        throw new Error("the query cache does not use transactions")
      },
    }),
  )
  const now = CACHE_MAX_AGE_MS * 10
  const entry = (name: string, dataUpdatedAt = now) => ({
    queryHash: name,
    queryKey: ["reviews", name],
    data: { name },
    dataUpdatedAt,
  })
  const read = async (accountId: string, appVersion = "1.0.0") =>
    (await cache.read(accountId, { appVersion, now }))
      .map((item) => item.queryHash)
      .sort()

  await cache.write("account-a", entry("one"), "1.0.0")
  await cache.write("account-a", { ...entry("one"), data: { name: "newer" } }, "1.0.0")
  await cache.write("account-a", entry("expired", now - CACHE_MAX_AGE_MS - 1), "1.0.0")
  await cache.write("account-b", entry("theirs"), "1.0.0")
  assert.deepEqual(await read("account-a"), ["one"])
  assert.deepEqual(await read("account-b"), ["theirs"])
  assert.deepEqual(
    (await cache.read("account-a", { appVersion: "1.0.0", now }))[0]?.data,
    { name: "newer" },
  )
  assert.deepEqual(await read("account-b", "2.0.0"), [])

  for (let index = 0; index <= CACHE_MAX_ROWS; index += 1) {
    await cache.write("account-a", entry(`row-${index}`, now - 1_000 + index), "1.0.0")
  }
  const kept = await read("account-a")
  assert.equal(kept.length, CACHE_MAX_ROWS)
  assert.equal(kept.includes("row-0"), false, "the oldest row is dropped")

  await cache.remove("account-a", "one")
  assert.equal((await read("account-a")).includes("one"), false)

  await cache.setAccount("account-a")
  await cache.markProjectsSynced("account-a", "synced")
  await cache.setAccount("account-a")
  assert.deepEqual(await cache.account(), {
    accountId: "account-a",
    projectsSyncedAt: "synced",
  })
  await cache.setAccount("account-b")
  assert.deepEqual(await cache.account(), {
    accountId: "account-b",
    projectsSyncedAt: null,
  })
}

async function checkCodeMaps() {
  let now = new Date("2026-01-01T00:00:00.000Z")
  const maps = new CodeMapDatabase(
    Promise.resolve({
      execute: async (query: string, values: unknown[] = []) => ({
        rowsAffected: database.query(query).run(...(values as string[])).changes,
      }),
      select: async <T>(query: string, values: unknown[] = []) =>
        database.query(query).all(...(values as string[])) as T[],
      transaction: async (statements) => {
        database.transaction(() => {
          for (const statement of statements) {
            database.query(statement.query).run(...(statement.values as string[]))
          }
        })()
      },
    }),
    () => now,
  )
  const fact = (kind: "file" | "function", path: string, line = 1, name: string | null = null) =>
    ({ kind, path, line, name })
  const everything = { kind: null, path_prefix: null }

  assert.equal(await maps.has("account-a", "digest-1"), false)
  await maps.save("account-a", "digest-1", [
    fact("function", "src/b.ts", 9, "later"),
    fact("function", "src/b.ts", 2, "x".repeat(900)),
    fact("file", "src/b.ts"),
    fact("file", "src-old/a.ts"),
  ])
  assert.equal(await maps.has("account-a", "digest-1"), true)
  assert.equal(await maps.has("account-b", "digest-1"), false)
  assert.deepEqual(await maps.query("account-b", "digest-1", everything), {
    entries: [],
    truncated: false,
  })

  const functions = await maps.query("account-a", "digest-1", {
    kind: "function",
    path_prefix: "src",
  })
  assert.deepEqual(
    functions.entries.map((entry) => [entry.path, entry.line, entry.name?.length]),
    [["src/b.ts", 2, 500], ["src/b.ts", 9, 5]],
  )
  const oneFile = await maps.query("account-a", "digest-1", {
    kind: "file",
    path_prefix: "src-old/a.ts",
  })
  assert.deepEqual(oneFile.entries, [fact("file", "src-old/a.ts")])

  // Saving again replaces the map, and a large one is cut at the reply limit.
  await maps.save(
    "account-a",
    "digest-1",
    Array.from({ length: 1_000 }, (_, index) => fact("file", `f${String(index).padStart(4, "0")}.ts`)),
  )
  const cut = await maps.query("account-a", "digest-1", everything)
  assert.equal(cut.entries.length, 200)
  assert.equal(cut.truncated, true)
  assert.equal(cut.entries[0].path, "f0000.ts")

  // Only the latest maps are kept.
  for (let index = 2; index <= MAX_STORED_MAPS + 1; index += 1) {
    now = new Date(now.getTime() + 1_000)
    await maps.save("account-a", `digest-${index}`, [fact("file", "a.ts")])
  }
  assert.equal(await maps.has("account-a", "digest-1"), false)
  assert.equal(await maps.has("account-a", "digest-2"), true)
  const left = database
    .query("SELECT COUNT(*) AS count FROM code_map_entries WHERE digest = 'digest-1'")
    .get() as { count: number }
  assert.equal(left.count, 0)
}

async function checkReviewCopies() {
  let now = new Date("2026-01-01T00:00:00.000Z")
  const copies = new ReviewCopyDatabase(
    Promise.resolve({
      execute: async (query: string, values: unknown[] = []) => ({
        rowsAffected: database.query(query).run(...(values as string[])).changes,
      }),
      select: async <T>(query: string, values: unknown[] = []) =>
        database.query(query).all(...(values as string[])) as T[],
      transaction: async () => {
        throw new Error("review copies do not use transactions")
      },
    }),
    () => now,
  )
  const copy = (reviewId: string, snapshotId: string) => ({
    reviewId,
    projectId: "project-1",
    snapshotId,
    digest: "digest",
  })
  const first = { reviewId: "review-1", snapshotId: "snapshot-1", digest: "digest" }

  await copies.add("account-a", copy("review-1", "snapshot-1"))
  await copies.add("account-b", copy("review-2", "snapshot-2"))
  assert.deepEqual(await copies.find("account-a", "review-1"), first)
  assert.equal(await copies.find("account-b", "review-1"), null)
  assert.deepEqual(await copies.unfinished("account-a"), [first])
  assert.deepEqual((await copies.activeSnapshotIds()).sort(), [
    "snapshot-1",
    "snapshot-2",
  ])

  // Starting the same review again moves it to the new copy.
  await copies.add("account-a", copy("review-1", "snapshot-3"))
  assert.equal(
    (await copies.find("account-a", "review-1"))?.snapshotId,
    "snapshot-3",
  )

  await copies.finish("account-b", "review-1", "failed")
  assert.equal((await copies.unfinished("account-a")).length, 1)
  await copies.finish("account-a", "review-1", "completed")
  assert.equal(await copies.find("account-a", "review-1"), null)
  assert.deepEqual(await copies.activeSnapshotIds(), ["snapshot-2"])

  // A copy nobody closed stops counting after a week.
  now = new Date("2026-01-09T00:00:00.000Z")
  assert.equal(await copies.find("account-b", "review-2"), null)
  assert.deepEqual(await copies.activeSnapshotIds(), [])
}

try {
  const migrationFiles = [
    "../../frontend/src-tauri/migrations/001_desktop_projects.sql",
    "../../frontend/src-tauri/migrations/002_local_project_uniqueness.sql",
    "../../frontend/src-tauri/migrations/003_local_project_api_identity.sql",
    "../../frontend/src-tauri/migrations/004_local_review_state.sql",
    "../../frontend/src-tauri/migrations/005_local_desktop_telemetry.sql",
    "../../frontend/src-tauri/migrations/006_desktop_telemetry_retention.sql",
    "../../frontend/src-tauri/migrations/007_query_cache.sql",
    "../../frontend/src-tauri/migrations/008_code_maps.sql",
  ]

  for (const migrationFile of migrationFiles) {
    const migrationUrl = new URL(migrationFile, import.meta.url)
    database.exec(await Bun.file(migrationUrl).text())
  }

  function count(table: "local_sources" | "desktop_projects", accountId: string) {
    const row = database
      .query(`SELECT COUNT(*) AS count FROM ${table} WHERE account_id = ?1`)
      .get(accountId) as { count: number }

    return row.count
  }

  database.exec(`
    INSERT INTO local_sources
      (account_id, source_id, display_name, canonical_path, availability, last_validated_at, created_at, updated_at)
    VALUES ('account-a', 'source-a', 'Trace project', '/tmp/trace-project', 'available', NULL, 'now', 'now');

    INSERT INTO desktop_projects
      (id, account_id, persistence, name, category, source_kind, local_source_id,
       created_at, updated_at, api_cache_status, local_canonical_path)
    VALUES ('local:a', 'account-a', 'local', 'Trace project', 'productivity', 'local', 'source-a',
            'now', 'now', 'not_applicable', '/tmp/trace-project');
  `)

  assert.equal(count("local_sources", "account-a"), 1)
  assert.equal(count("desktop_projects", "account-a"), 1)

  database.exec(
    "UPDATE desktop_projects SET api_project_id = 'backend-local-a' WHERE id = 'local:a'",
  )
  assert.equal(
    database
      .query("SELECT api_project_id FROM desktop_projects WHERE id = 'local:a'")
      .get()?.api_project_id,
    "backend-local-a",
  )
  assert.equal(count("local_sources", "account-b"), 0)
  assert.equal(count("desktop_projects", "account-b"), 0)

  database.exec(`
    INSERT INTO desktop_projects
      (id, account_id, persistence, name, category, source_kind, api_project_id,
       created_at, updated_at, api_cache_status)
    VALUES ('api:a', 'account-a', 'api_cache', 'API project', 'productivity', 'github', 'remote-a',
            'now', 'now', 'fresh');
  `)

  database.exec("BEGIN IMMEDIATE")
  database.exec("DELETE FROM desktop_projects WHERE account_id = 'account-a' AND persistence = 'api_cache'")
  database.exec(`
    INSERT INTO desktop_projects
      (id, account_id, persistence, name, category, source_kind, api_project_id,
       created_at, updated_at, api_cache_status)
    VALUES ('api:b', 'account-a', 'api_cache', 'Refreshed API project', 'productivity', 'github', 'remote-b',
            'now', 'now', 'fresh');
  `)
  database.exec("COMMIT")

  assert.equal(count("desktop_projects", "account-a"), 2)

  const telemetryColumns = database
    .query("PRAGMA table_info(desktop_telemetry)")
    .all() as Array<{ name: string; type: string; pk: number }>
  assert.deepEqual(
    telemetryColumns.map((column) => ({
      name: column.name,
      type: column.type,
      pk: column.pk,
    })),
    [
      { name: "id", type: "INTEGER", pk: 1 },
      { name: "log_data", type: "JSON", pk: 0 },
    ],
  )
  database
    .query("INSERT INTO desktop_telemetry (log_data) VALUES (?1)")
    .run('{"v":1,"codec":"gzip+base64","data":"fixture"}')
  assert.equal(
    database
      .query("SELECT json_valid(log_data) AS valid FROM desktop_telemetry")
      .get()?.valid,
    1,
  )
  assert.throws(
    () => database.query("INSERT INTO desktop_telemetry (log_data) VALUES (?1)").run("not-json"),
    /CHECK constraint failed/i,
  )
  const telemetryInsert = database.query(
    "INSERT INTO desktop_telemetry (log_data) VALUES (?1)",
  )
  for (let index = 0; index < 10_001; index += 1) {
    telemetryInsert.run(`{"v":1,"codec":"gzip+base64","data":"fixture-${index}"}`)
  }
  database.exec(`
    DELETE FROM desktop_telemetry
    WHERE id <= (SELECT MAX(id) - 10000 FROM desktop_telemetry)
  `)
  assert.equal(
    database
      .query("SELECT COUNT(*) AS count FROM desktop_telemetry")
      .get()?.count,
    10_000,
  )
  assert.equal(
    database
      .query("SELECT COUNT(*) AS count FROM desktop_projects WHERE account_id = 'account-a' AND persistence = 'local'")
      .get()?.count,
    1,
  )

  let duplicateRejected = false
  try {
    database
      .query(`
        INSERT INTO desktop_projects
          (id, account_id, persistence, name, category, source_kind, local_source_id,
           created_at, updated_at, api_cache_status, local_canonical_path)
        VALUES ('local:duplicate', 'account-a', 'local', 'Duplicate', 'productivity', 'local', 'source-a',
                'now', 'now', 'not_applicable', '/tmp/trace-project');
      `)
      .run()
  } catch (error) {
    duplicateRejected = /UNIQUE/i.test(String(error))
  }
  assert.equal(duplicateRejected, true)

  database.exec("BEGIN IMMEDIATE")
  database.exec(`
    INSERT INTO local_sources
      (account_id, source_id, display_name, canonical_path, availability, last_validated_at, created_at, updated_at)
    VALUES ('account-a', 'source-rollback', 'Rollback project', '/tmp/rollback', 'available', NULL, 'now', 'now');

    INSERT INTO desktop_projects
      (id, account_id, persistence, name, category, source_kind, local_source_id,
       created_at, updated_at, api_cache_status, local_canonical_path)
    VALUES ('local:rollback', 'account-a', 'local', 'Rollback project', 'productivity', 'local', 'source-rollback',
            'now', 'now', 'not_applicable', '/tmp/rollback');
  `)
  database.exec("ROLLBACK")

  assert.equal(count("local_sources", "account-a"), 1)
  assert.equal(count("desktop_projects", "account-a"), 2)

  await checkQueryCache()
  await checkReviewCopies()
  await checkCodeMaps()
  console.log("desktop SQLite integration checks passed")
} finally {
  database.close()
  await rm(temporaryDirectory, { recursive: true, force: true })
}
