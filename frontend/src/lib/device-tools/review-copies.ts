import type { SqlDatabase } from "../desktop-database"

import type { NewReviewCopy, ReviewCopy, ReviewCopyStore } from "./service"

/** Longer than a review can wait, so an open review never loses its copy. */
const COPY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

type Row = {
  review_id: string
  snapshot_id: string
  snapshot_digest: string
}

function toCopy(row: Row): ReviewCopy {
  return {
    reviewId: row.review_id,
    snapshotId: row.snapshot_id,
    digest: row.snapshot_digest,
  }
}

export class ReviewCopyDatabase implements ReviewCopyStore {
  private readonly database: Promise<SqlDatabase>
  private readonly now: () => Date

  constructor(database: Promise<SqlDatabase>, now: () => Date = () => new Date()) {
    this.database = database
    this.now = now
  }

  async add(accountId: string, copy: NewReviewCopy) {
    const createdAt = this.now()
    const expiresAt = new Date(createdAt.getTime() + COPY_LIFETIME_MS)
    const database = await this.database
    await database.execute(
      `INSERT INTO local_review_sessions
        (review_id, account_id, local_project_id, snapshot_id, snapshot_digest,
         status, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7)
       ON CONFLICT (review_id) DO UPDATE SET
         snapshot_id = excluded.snapshot_id,
         snapshot_digest = excluded.snapshot_digest,
         status = 'active',
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      [
        copy.reviewId,
        accountId,
        copy.projectId,
        copy.snapshotId,
        copy.digest,
        expiresAt.toISOString(),
        createdAt.toISOString(),
      ],
    )
  }

  async find(accountId: string, reviewId: string) {
    const database = await this.database
    const rows = await database.select<Row>(
      `SELECT review_id, snapshot_id, snapshot_digest
       FROM local_review_sessions
       WHERE account_id = $1 AND review_id = $2
         AND status = 'active' AND expires_at > $3`,
      [accountId, reviewId, this.now().toISOString()],
    )
    return rows[0] ? toCopy(rows[0]) : null
  }

  async unfinished(accountId: string) {
    const database = await this.database
    const rows = await database.select<Row>(
      `SELECT review_id, snapshot_id, snapshot_digest
       FROM local_review_sessions
       WHERE account_id = $1 AND status = 'active' AND expires_at > $2
       ORDER BY created_at`,
      [accountId, this.now().toISOString()],
    )
    return rows.map(toCopy)
  }

  /** Every account's, so that clearing old copies never takes a live one. */
  async activeSnapshotIds() {
    const database = await this.database
    const rows = await database.select<{ snapshot_id: string }>(
      `SELECT snapshot_id FROM local_review_sessions
       WHERE status = 'active' AND expires_at > $1`,
      [this.now().toISOString()],
    )
    return rows.map((row) => row.snapshot_id)
  }

  async finish(
    accountId: string,
    reviewId: string,
    status: "completed" | "failed",
  ) {
    const database = await this.database
    await database.execute(
      `UPDATE local_review_sessions SET status = $1, updated_at = $2
       WHERE account_id = $3 AND review_id = $4`,
      [status, this.now().toISOString(), accountId, reviewId],
    )
  }
}
