import { invoke } from "@tauri-apps/api/core"

export type SqlStatement = {
  query: string
  values: Array<string | null>
}

export type SqlDatabase = {
  execute(query: string, bindValues?: unknown[]): Promise<{ rowsAffected: number }>
  select<T>(query: string, bindValues?: unknown[]): Promise<T[]>
  transaction(statements: SqlStatement[]): Promise<void>
}

const databasePath = "sqlite:trace.db"
const busyTimeoutMilliseconds = 5000
let databasePromise: Promise<SqlDatabase> | undefined

async function openDatabase(): Promise<SqlDatabase> {
  const { default: Database } = await import("@tauri-apps/plugin-sql")
  const database = await Database.load(databasePath)
  await database.execute(`PRAGMA busy_timeout = ${busyTimeoutMilliseconds}`)
  return {
    execute: (query, bindValues) => database.execute(query, bindValues),
    select: <T>(query: string, bindValues?: unknown[]) => database.select<T[]>(query, bindValues),
    // The plugin may run each execute call on a different pooled connection, so
    // transactions go through a command that holds one connection throughout.
    transaction: (statements) => invoke<void>("execute_local_transaction", { statements }),
  }
}

/**
 * Loading the database again replaces its pool, possibly before the first load
 * has migrated it, so the whole app shares one load.
 */
export function loadDesktopDatabase(): Promise<SqlDatabase> {
  databasePromise ??= openDatabase().catch((error) => {
    databasePromise = undefined
    throw error
  })
  return databasePromise
}
