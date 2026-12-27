//! Transactions for the desktop project database.
//!
//! The SQL plugin runs every `execute` call on whichever pooled connection is
//! free, so `BEGIN`, the writes and `COMMIT` sent separately from the webview
//! can each land on a different connection and fail with "database is locked".

use serde::Deserialize;
use sqlx::{Sqlite, SqlitePool};
use tauri::State;
use tauri_plugin_sql::{DbInstances, DbPool};

const DATABASE: &str = "sqlite:trace.db";

#[derive(Debug, Deserialize)]
pub struct Statement {
    query: String,
    values: Vec<Option<String>>,
}

/// Runs every statement on one connection, committing all of them or none.
async fn run_transaction(pool: &SqlitePool, statements: Vec<Statement>) -> Result<(), sqlx::Error> {
    // Dropping the transaction on an early return rolls it back.
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    for Statement { query: sql, values } in statements {
        let mut query = sqlx::query::<Sqlite>(&sql);
        for value in values {
            query = query.bind(value);
        }
        query.execute(&mut *transaction).await?;
    }
    transaction.commit().await
}

/// Everything fetched from the API, for every account. Local projects stay.
const WIPE: [&str; 3] = [
    "DELETE FROM query_cache",
    "DELETE FROM query_cache_account",
    "DELETE FROM desktop_projects WHERE persistence = 'api_cache'",
];

/// How often to try to empty the write-ahead log while something else reads it.
const CHECKPOINT_ATTEMPTS: u32 = 3;

async fn wipe(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let statements = WIPE.map(|query| Statement {
        query: query.to_string(),
        values: Vec::new(),
    });
    run_transaction(pool, statements.into()).await?;
    // Deleted and replaced rows stay readable in the file until it is rebuilt,
    // and in the write-ahead log until that is emptied.
    let mut connection = pool.acquire().await?;
    sqlx::query("VACUUM").execute(&mut *connection).await?;
    for _ in 0..CHECKPOINT_ATTEMPTS {
        // A log still in use is reported in the row, not as an error. Each try
        // waits as long as the connection's busy timeout.
        let (busy, _, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&mut *connection)
            .await?;
        if busy == 0 {
            return Ok(());
        }
    }
    Err(sqlx::Error::Protocol(
        "the write-ahead log is still in use".to_string(),
    ))
}

#[tauri::command]
pub async fn wipe_local_cache(instances: State<'_, DbInstances>) -> Result<(), String> {
    let instances = instances.0.read().await;
    let Some(DbPool::Sqlite(pool)) = instances.get(DATABASE) else {
        return Err("the local database is not loaded".to_string());
    };
    wipe(pool).await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn execute_local_transaction(
    instances: State<'_, DbInstances>,
    statements: Vec<Statement>,
) -> Result<(), String> {
    let instances = instances.0.read().await;
    let Some(DbPool::Sqlite(pool)) = instances.get(DATABASE) else {
        return Err("the local database is not loaded".to_string());
    };
    run_transaction(pool, statements)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};

    use super::*;

    fn statement(query: &str, value: &str) -> Statement {
        Statement {
            query: query.to_string(),
            values: vec![Some(value.to_string())],
        }
    }

    /// A pool with several idle connections, which is what the app runs with.
    async fn pool(name: &str) -> (SqlitePool, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!("trace-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::query("CREATE TABLE items (name TEXT PRIMARY KEY)")
            .execute(&pool)
            .await
            .unwrap();
        let mut connections = Vec::new();
        for _ in 0..4 {
            connections.push(pool.acquire().await.unwrap());
        }
        drop(connections);
        (pool, path)
    }

    async fn names(pool: &SqlitePool) -> Vec<String> {
        sqlx::query_scalar("SELECT name FROM items ORDER BY name")
            .fetch_all(pool)
            .await
            .unwrap()
    }

    const MARKER: &str = "finding-text-that-must-not-survive-a-wipe";

    const MIGRATIONS: [&str; 7] = [
        include_str!("../migrations/001_desktop_projects.sql"),
        include_str!("../migrations/002_local_project_uniqueness.sql"),
        include_str!("../migrations/003_local_project_api_identity.sql"),
        include_str!("../migrations/004_local_review_state.sql"),
        include_str!("../migrations/005_local_desktop_telemetry.sql"),
        include_str!("../migrations/006_desktop_telemetry_retention.sql"),
        include_str!("../migrations/007_query_cache.sql"),
    ];

    async fn count(pool: &SqlitePool, from: &str) -> i64 {
        sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {from}"))
            .fetch_one(pool)
            .await
            .unwrap()
    }

    /// A migrated database with a write-ahead log, like the app's.
    async fn app_pool(name: &str) -> (SqlitePool, [std::path::PathBuf; 2]) {
        let path = std::env::temp_dir().join(format!("trace-{name}-{}.db", std::process::id()));
        let log = path.with_extension("db-wal");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&log);
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true)
                    .journal_mode(SqliteJournalMode::Wal)
                    // Short, so that a test does not sit out the real wait.
                    .busy_timeout(std::time::Duration::from_millis(20)),
            )
            .await
            .unwrap();
        for migration in MIGRATIONS {
            sqlx::raw_sql(migration).execute(&pool).await.unwrap();
        }
        (pool, [path, log])
    }

    fn holds_marker(file: &std::path::Path) -> bool {
        std::fs::read(file)
            .unwrap_or_default()
            .windows(MARKER.len())
            .any(|window| window == MARKER.as_bytes())
    }

    #[test]
    fn wiping_fails_while_a_reader_keeps_the_log_from_emptying() {
        tauri::async_runtime::block_on(async {
            let (pool, files) = app_pool("wipe-busy").await;
            sqlx::query("INSERT INTO query_cache VALUES ('a', 'hash', '[]', $1, 1, '1.0.0')")
                .bind(MARKER)
                .execute(&pool)
                .await
                .unwrap();
            let mut reader = pool.acquire().await.unwrap();
            sqlx::query("BEGIN").execute(&mut *reader).await.unwrap();
            sqlx::query("SELECT data FROM query_cache")
                .fetch_all(&mut *reader)
                .await
                .unwrap();

            assert!(wipe(&pool).await.is_err());

            sqlx::query("COMMIT").execute(&mut *reader).await.unwrap();
            drop(reader);
            wipe(&pool).await.unwrap();
            for file in &files {
                assert!(!holds_marker(file), "{}", file.display());
            }
            pool.close().await;
            for file in files {
                let _ = std::fs::remove_file(file);
            }
        });
    }

    #[test]
    fn wiping_leaves_no_cached_text_and_keeps_local_projects() {
        tauri::async_runtime::block_on(async {
            let (pool, files) = app_pool("wipe").await;
            let body = MARKER.repeat(200);
            sqlx::raw_sql(&format!(
                "INSERT INTO local_sources
                   VALUES ('a', 'source', 'Folder', '/tmp/folder', 'available', NULL, 'now', 'now');
                 INSERT INTO desktop_projects
                   (id, account_id, persistence, name, category, source_kind, local_source_id,
                    created_at, updated_at, api_cache_status, local_canonical_path)
                   VALUES ('local:a', 'a', 'local', 'Folder', 'other', 'local', 'source',
                    'now', 'now', 'not_applicable', '/tmp/folder');
                 INSERT INTO desktop_projects
                   (id, account_id, persistence, name, category, source_kind, api_project_id,
                    created_at, updated_at, api_cache_status)
                   VALUES ('api:a', 'a', 'api_cache', '{MARKER}', 'other', 'github', 'remote',
                    'now', 'now', 'fresh');
                 INSERT INTO query_cache_account VALUES (1, 'a', NULL);
                 INSERT INTO query_cache VALUES ('a', 'hash', '[]', '{body}', 1, '1.0.0');
                 UPDATE query_cache SET data = '{body}-updated';"
            ))
            .execute(&pool)
            .await
            .unwrap();

            wipe(&pool).await.unwrap();

            for file in &files {
                assert!(
                    !holds_marker(file),
                    "cached text is still in {}",
                    file.display()
                );
            }
            assert_eq!(count(&pool, "query_cache").await, 0);
            assert_eq!(count(&pool, "query_cache_account").await, 0);
            assert_eq!(count(&pool, "desktop_projects").await, 1);
            assert_eq!(count(&pool, "local_sources").await, 1);
            pool.close().await;
            for file in files {
                let _ = std::fs::remove_file(file);
            }
        });
    }

    #[test]
    fn commits_every_statement_on_one_connection() {
        tauri::async_runtime::block_on(async {
            let (pool, path) = pool("commit").await;
            let insert = "INSERT INTO items (name) VALUES ($1)";

            run_transaction(&pool, vec![statement(insert, "a"), statement(insert, "b")])
                .await
                .unwrap();

            assert_eq!(names(&pool).await, ["a", "b"]);
            pool.close().await;
            let _ = std::fs::remove_file(path);
        });
    }

    #[test]
    fn rolls_back_every_statement_when_one_fails() {
        tauri::async_runtime::block_on(async {
            let (pool, path) = pool("rollback").await;
            let insert = "INSERT INTO items (name) VALUES ($1)";

            let error =
                run_transaction(&pool, vec![statement(insert, "a"), statement(insert, "a")])
                    .await
                    .unwrap_err();

            assert!(error.to_string().contains("UNIQUE constraint failed"));
            assert!(names(&pool).await.is_empty());
            run_transaction(&pool, vec![statement(insert, "b")])
                .await
                .unwrap();
            assert_eq!(names(&pool).await, ["b"]);
            pool.close().await;
            let _ = std::fs::remove_file(path);
        });
    }
}
