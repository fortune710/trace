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
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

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
