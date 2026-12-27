import type { QueryKey } from "@tanstack/react-query"
import { invoke } from "@tauri-apps/api/core"

import { loadDesktopDatabase, type SqlDatabase } from "@/lib/desktop-database"
import {
  CACHE_MAX_AGE_MS,
  CACHE_MAX_ENTRY_BYTES,
  CACHE_MAX_ROWS,
} from "@/lib/query-cache-policy"

export type CachedQuery = {
  queryHash: string
  queryKey: QueryKey
  data: unknown
  dataUpdatedAt: number
}

export type CacheAccount = {
  accountId: string
  projectsSyncedAt: string | null
}

export interface QueryCacheStore {
  /** The account whose data may be shown before the session is confirmed. */
  account(): Promise<CacheAccount | null>
  setAccount(accountId: string): Promise<void>
  markProjectsSynced(accountId: string, syncedAt: string): Promise<void>
  read(
    accountId: string,
    options: { appVersion: string; now: number },
  ): Promise<CachedQuery[]>
  write(accountId: string, entry: CachedQuery, appVersion: string): Promise<void>
  remove(accountId: string, queryHash: string): Promise<void>
  /** Removes everything fetched from the API, for every account. */
  wipe(): Promise<void>
}

type CacheRow = {
  query_hash: string
  query_key: string
  data: string
  data_updated_at: number
}

export class QueryCacheDatabase implements QueryCacheStore {
  private readonly database: () => Promise<SqlDatabase>

  constructor(database?: Promise<SqlDatabase>) {
    this.database = database ? () => database : loadDesktopDatabase
  }

  async account(): Promise<CacheAccount | null> {
    const database = await this.database()
    const rows = await database.select<{
      account_id: string
      projects_synced_at: string | null
    }>("SELECT account_id, projects_synced_at FROM query_cache_account WHERE id = 1")
    return rows[0]
      ? {
          accountId: rows[0].account_id,
          projectsSyncedAt: rows[0].projects_synced_at,
        }
      : null
  }

  async setAccount(accountId: string): Promise<void> {
    const database = await this.database()
    await database.execute(
      `INSERT INTO query_cache_account (id, account_id, projects_synced_at)
       VALUES (1, $1, NULL)
       ON CONFLICT (id) DO UPDATE SET
         account_id = excluded.account_id,
         projects_synced_at = CASE
           WHEN query_cache_account.account_id = excluded.account_id
           THEN query_cache_account.projects_synced_at
         END`,
      [accountId],
    )
  }

  async markProjectsSynced(accountId: string, syncedAt: string): Promise<void> {
    const database = await this.database()
    await database.execute(
      "UPDATE query_cache_account SET projects_synced_at = $1 WHERE id = 1 AND account_id = $2",
      [syncedAt, accountId],
    )
  }

  async read(
    accountId: string,
    { appVersion, now }: { appVersion: string; now: number },
  ): Promise<CachedQuery[]> {
    const database = await this.database()
    await database.execute(
      "DELETE FROM query_cache WHERE account_id = $1 AND (data_updated_at < $2 OR app_version <> $3)",
      [accountId, now - CACHE_MAX_AGE_MS, appVersion],
    )
    const rows = await database.select<CacheRow>(
      "SELECT query_hash, query_key, data, data_updated_at FROM query_cache WHERE account_id = $1",
      [accountId],
    )

    const entries: CachedQuery[] = []
    for (const row of rows) {
      try {
        entries.push({
          queryHash: row.query_hash,
          queryKey: JSON.parse(row.query_key) as QueryKey,
          data: JSON.parse(row.data) as unknown,
          dataUpdatedAt: row.data_updated_at,
        })
      } catch {
        await this.remove(accountId, row.query_hash)
      }
    }
    return entries
  }

  async write(
    accountId: string,
    entry: CachedQuery,
    appVersion: string,
  ): Promise<void> {
    const data = JSON.stringify(entry.data)
    if (new TextEncoder().encode(data).byteLength > CACHE_MAX_ENTRY_BYTES) {
      await this.remove(accountId, entry.queryHash)
      return
    }

    const database = await this.database()
    await database.execute(
      `INSERT INTO query_cache
         (account_id, query_hash, query_key, data, data_updated_at, app_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account_id, query_hash) DO UPDATE SET
         data = excluded.data,
         data_updated_at = excluded.data_updated_at,
         app_version = excluded.app_version`,
      [
        accountId,
        entry.queryHash,
        JSON.stringify(entry.queryKey),
        data,
        entry.dataUpdatedAt,
        appVersion,
      ],
    )
    await database.execute(
      `DELETE FROM query_cache
       WHERE account_id = $1 AND query_hash NOT IN (
         SELECT query_hash FROM query_cache
         WHERE account_id = $1
         ORDER BY data_updated_at DESC
         LIMIT $2
       )`,
      [accountId, CACHE_MAX_ROWS],
    )
  }

  async remove(accountId: string, queryHash: string): Promise<void> {
    const database = await this.database()
    await database.execute(
      "DELETE FROM query_cache WHERE account_id = $1 AND query_hash = $2",
      [accountId, queryHash],
    )
  }

  async wipe(): Promise<void> {
    // The command uses the database this loads.
    await this.database()
    await invoke("wipe_local_cache")
  }
}
