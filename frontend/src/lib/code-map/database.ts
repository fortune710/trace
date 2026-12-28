import type { SqlDatabase, SqlStatement } from "../desktop-database"
import {
  MAX_CODE_MAP_ENTRIES,
  type ToolParameters,
  type ToolResult,
} from "../device-tools/protocol"

import { ANALYZER_VERSION, type CodeFact } from "./facts"

/** Older maps are dropped, one per version of a folder. */
export const MAX_STORED_MAPS = 10
/** The longest name a reply may carry. */
const MAX_NAME_LENGTH = 500
const ROWS_PER_STATEMENT = 200
const FIELDS_PER_ROW = 6

export type CodeMapStore = {
  has(accountId: string, digest: string): Promise<boolean>
  save(accountId: string, digest: string, facts: CodeFact[]): Promise<void>
  query(
    accountId: string,
    digest: string,
    parameters: ToolParameters<"query_code_map">,
  ): Promise<ToolResult<"query_code_map">>
}

function insert(
  accountId: string,
  digest: string,
  facts: CodeFact[],
): SqlStatement {
  const rows = facts.map((_, row) => {
    const fields = Array.from(
      { length: FIELDS_PER_ROW },
      (_, field) => `$${row * FIELDS_PER_ROW + field + 1}`,
    )
    return `(${fields.join(", ")})`
  })
  return {
    query: `INSERT INTO code_map_entries
      (account_id, digest, kind, path, line, name) VALUES ${rows.join(", ")}`,
    values: facts.flatMap((fact) => [
      accountId,
      digest,
      fact.kind,
      fact.path,
      String(fact.line),
      fact.name?.slice(0, MAX_NAME_LENGTH) ?? null,
    ]),
  }
}

export class CodeMapDatabase implements CodeMapStore {
  private readonly database: Promise<SqlDatabase>
  private readonly now: () => Date

  constructor(database: Promise<SqlDatabase>, now: () => Date = () => new Date()) {
    this.database = database
    this.now = now
  }

  async has(accountId: string, digest: string) {
    const database = await this.database
    const rows = await database.select(
      `SELECT 1 FROM code_maps
       WHERE account_id = $1 AND digest = $2 AND analyzer_version = $3`,
      [accountId, digest, ANALYZER_VERSION],
    )
    return rows.length > 0
  }

  async save(accountId: string, digest: string, facts: CodeFact[]) {
    const map = [accountId, digest]
    const statements: SqlStatement[] = [
      {
        query:
          "DELETE FROM code_map_entries WHERE account_id = $1 AND digest = $2",
        values: map,
      },
    ]
    for (let from = 0; from < facts.length; from += ROWS_PER_STATEMENT) {
      statements.push(
        insert(accountId, digest, facts.slice(from, from + ROWS_PER_STATEMENT)),
      )
    }
    const kept = `SELECT digest FROM code_maps WHERE account_id = $1
      ORDER BY built_at DESC LIMIT ${MAX_STORED_MAPS}`
    statements.push(
      {
        query: `INSERT INTO code_maps
            (account_id, digest, analyzer_version, built_at)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (account_id, digest) DO UPDATE SET
            analyzer_version = excluded.analyzer_version,
            built_at = excluded.built_at`,
        values: [...map, ANALYZER_VERSION, this.now().toISOString()],
      },
      {
        query: `DELETE FROM code_map_entries
          WHERE account_id = $1 AND digest NOT IN (${kept})`,
        values: [accountId],
      },
      {
        query: `DELETE FROM code_maps
          WHERE account_id = $1 AND digest NOT IN (${kept})`,
        values: [accountId],
      },
    )
    const database = await this.database
    await database.transaction(statements)
  }

  async query(
    accountId: string,
    digest: string,
    parameters: ToolParameters<"query_code_map">,
  ) {
    const database = await this.database
    const rows = await database.select<CodeFact>(
      `SELECT kind, path, line, name FROM code_map_entries
       WHERE account_id = $1 AND digest = $2
         AND ($3 IS NULL OR kind = $3)
         AND ($4 IS NULL OR path = $4
              OR substr(path, 1, length($4) + 1) = $4 || '/')
       ORDER BY path, line, kind, name
       LIMIT ${MAX_CODE_MAP_ENTRIES + 1}`,
      [accountId, digest, parameters.kind, parameters.path_prefix],
    )
    return {
      entries: rows.slice(0, MAX_CODE_MAP_ENTRIES),
      truncated: rows.length > MAX_CODE_MAP_ENTRIES,
    }
  }
}
