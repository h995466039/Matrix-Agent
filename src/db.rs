//! Durable state for the control plane.
//!
//! The whole `Data` aggregate lives in a local SQLite file (`state.db`): one
//! JSON document per row for every collection, a key/value table for `config`
//! and the event sequence, and an append-only `events` index. Every domain
//! mutation is one SQLite transaction (see `Store::mutate`), so a mutation
//! either lands completely on disk or not at all, and other connections only
//! ever observe committed state. A fresh database is seeded with the default
//! config.

use crate::model::{Config, Data, StoredEvent};
use rusqlite::Connection;
use std::borrow::Borrow;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

const SCHEMA_VERSION: i64 = 1;
const EVENT_CAP: usize = 5_000;

/// The tables that hold one JSON document per row, and the `Data` field that
/// owns them.
const TABLES: &[(&str, &str)] = &[
    ("projects", "projects"),
    ("missions", "missions"),
    ("threads", "threads"),
    ("edges", "edges"),
    ("messages", "messages"),
    ("runs", "runs"),
    ("artifacts", "artifacts"),
    ("approvals", "approvals"),
];

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS missions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS edges (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        event_type TEXT NOT NULL,
        run_id TEXT,
        mission_id TEXT,
        project_id TEXT,
        created_at TEXT NOT NULL,
        body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_run ON events(run_id);
    CREATE INDEX IF NOT EXISTS events_mission ON events(mission_id);
    CREATE INDEX IF NOT EXISTS events_project ON events(project_id);
";

fn connect(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|error| error.to_string())?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    Ok(conn)
}

/// Open a connection, make sure the schema exists, and seed the default
/// config and sequence on first use.
fn open(path: &Path) -> Result<Connection, String> {
    let conn = connect(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|error| error.to_string())?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|error| error.to_string())?;
    conn.execute_batch(SCHEMA)
        .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [SCHEMA_VERSION.to_string()],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT OR IGNORE INTO kv (key, value) VALUES ('config', ?1)",
        [serde_json::to_string(&Config::default()).map_err(|error| error.to_string())?],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT OR IGNORE INTO kv (key, value) VALUES ('seq', '0')",
        [],
    )
    .map_err(|error| error.to_string())?;
    Ok(conn)
}

fn kv_get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM kv WHERE key = ?1", [key], |row| {
        row.get(0)
    })
    .map(Some)
    .or_else(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other.to_string()),
    })
}

fn kv_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO kv (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// Read the whole aggregate back from disk.
fn load(conn: &Connection) -> Result<Data, String> {
    let mut data = Data::default();
    if let Some(raw) = kv_get(conn, "config")? {
        data.config = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    }
    if let Some(raw) = kv_get(conn, "seq")? {
        data.seq = raw
            .parse()
            .map_err(|_| "invalid event sequence".to_string())?;
    }
    for (table, _) in TABLES {
        let mut statement = conn
            .prepare(&format!("SELECT body FROM {table} ORDER BY id"))
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        for row in rows {
            let body = row.map_err(|error| error.to_string())?;
            macro_rules! insert {
                ($map:ident, $kind:ty) => {{
                    let item: $kind =
                        serde_json::from_str(&body).map_err(|error| error.to_string())?;
                    data.$map.insert(item.id.clone(), item);
                }};
            }
            match *table {
                "projects" => insert!(projects, crate::model::Project),
                "missions" => insert!(missions, crate::model::Mission),
                "threads" => insert!(threads, crate::model::Thread),
                "edges" => insert!(edges, crate::model::Edge),
                "messages" => insert!(messages, crate::model::Message),
                "runs" => insert!(runs, crate::model::Run),
                "artifacts" => insert!(artifacts, crate::model::Artifact),
                "approvals" => insert!(approvals, crate::model::Approval),
                other => return Err(format!("unknown collection {other}")),
            }
        }
    }
    let mut statement = conn
        .prepare("SELECT seq, body FROM events ORDER BY seq")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?;
    for row in rows {
        let (seq, body) = row.map_err(|error| error.to_string())?;
        let mut event: StoredEvent =
            serde_json::from_str(&body).map_err(|error| error.to_string())?;
        event.seq = seq as u64;
        data.events.push(event);
    }
    Ok(data)
}

/// Collect only the rows a mutation changed: `Some(body)` writes, `None` deletes.
#[derive(Default)]
struct WriteSet {
    rows: BTreeMap<&'static str, BTreeMap<String, Option<String>>>,
}

impl WriteSet {
    fn put(&mut self, table: &'static str, id: &str, body: Option<String>) {
        self.rows
            .entry(table)
            .or_default()
            .insert(id.to_string(), body);
    }

    fn diff<M, T>(&mut self, table: &'static str, before: &M, after: &M) -> Result<(), String>
    where
        M: Borrow<BTreeMap<String, T>>,
        T: serde::Serialize + PartialEq,
    {
        let before = before.borrow();
        let after = after.borrow();
        for (id, item) in after {
            if before.get(id) == Some(item) {
                continue;
            }
            let body = serde_json::to_string(item).map_err(|error| error.to_string())?;
            self.put(table, id, Some(body));
        }
        for id in before.keys() {
            if !after.contains_key(id) {
                self.put(table, id, None);
            }
        }
        Ok(())
    }
}

fn diff_all(set: &mut WriteSet, before: &Data, after: &Data) -> Result<(), String> {
    set.diff("projects", &before.projects, &after.projects)?;
    set.diff("missions", &before.missions, &after.missions)?;
    set.diff("threads", &before.threads, &after.threads)?;
    set.diff("edges", &before.edges, &after.edges)?;
    set.diff("messages", &before.messages, &after.messages)?;
    set.diff("runs", &before.runs, &after.runs)?;
    set.diff("artifacts", &before.artifacts, &after.artifacts)?;
    set.diff("approvals", &before.approvals, &after.approvals)
}

fn write_rows(conn: &Connection, set: &WriteSet) -> rusqlite::Result<()> {
    for (table, rows) in &set.rows {
        for (id, body) in rows {
            match body {
                Some(body) => {
                    conn.execute(
                        &format!(
                            "INSERT INTO {table} (id, body) VALUES (?1, ?2)
                             ON CONFLICT(id) DO UPDATE SET body = excluded.body"
                        ),
                        rusqlite::params![id, body],
                    )?;
                }
                None => {
                    conn.execute(&format!("DELETE FROM {table} WHERE id = ?1"), [id])?;
                }
            }
        }
    }
    Ok(())
}

fn write_kv(conn: &Connection, data: &Data) -> Result<(), String> {
    let config = serde_json::to_string(&data.config).map_err(|error| error.to_string())?;
    kv_set(conn, "config", &config)?;
    kv_set(conn, "seq", &data.seq.to_string())
}

/// Append events the database has not seen yet, then trim to the ring cap.
fn write_events(conn: &Connection, data: &Data) -> Result<(), String> {
    let stored: i64 = conn
        .query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())?;
    {
        let mut statement = conn
            .prepare(
                "INSERT INTO events (seq, event_type, run_id, mission_id, project_id, created_at, body)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(seq) DO UPDATE SET body = excluded.body",
            )
            .map_err(|error| error.to_string())?;
        for event in data.events.iter().filter(|event| event.seq as i64 > stored) {
            let body = serde_json::to_string(event).map_err(|error| error.to_string())?;
            statement
                .execute(rusqlite::params![
                    event.seq as i64,
                    event.event_type,
                    event.run_id,
                    event.mission_id,
                    event.project_id,
                    event.created_at,
                    body,
                ])
                .map_err(|error| error.to_string())?;
        }
    }
    if data.events.len() >= EVENT_CAP {
        let cutoff = data.seq as i64 - EVENT_CAP as i64;
        conn.execute("DELETE FROM events WHERE seq <= ?1", [cutoff])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Replace the whole aggregate in one transaction (bulk import or restore).
fn replace_all(conn: &Connection, data: &Data) -> Result<(), String> {
    let mut set = WriteSet::default();
    diff_all(&mut set, &Data::default(), data)?;
    let result = (|| -> Result<(), String> {
        for (table, _) in TABLES {
            conn.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|error| error.to_string())?;
        }
        conn.execute("DELETE FROM events", [])
            .map_err(|error| error.to_string())?;
        write_rows(conn, &set).map_err(|error| error.to_string())?;
        write_kv(conn, data)?;
        write_events(conn, data)
    })();
    result
}

/// Run `work` inside one `BEGIN IMMEDIATE` transaction on a blocking thread.
/// Commits on success, rolls back on any error.
async fn transaction<T, F>(path: &Path, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
{
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<T, String> {
        let conn = connect(&path)?;
        conn.execute_batch("BEGIN IMMEDIATE")
            .map_err(|error| error.to_string())?;
        match work(&conn) {
            Ok(value) => {
                conn.execute_batch("COMMIT")
                    .map_err(|error| error.to_string())?;
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

pub struct Store {
    path: PathBuf,
    inner: RwLock<Data>,
}

impl Store {
    /// Open (or create) the SQLite database at `path` and load its state.
    pub fn open(path: &Path) -> Result<Arc<Self>, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let conn = open(path)?;
        let data = load(&conn)?;
        Ok(Arc::new(Self {
            path: path.to_path_buf(),
            inner: RwLock::new(data),
        }))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Read the committed state under the shared read lock.
    pub async fn read<R>(&self, f: impl FnOnce(&Data) -> R) -> R {
        let guard = self.inner.read().await;
        f(&guard)
    }

    /// Confirm the database file is reachable and answers a query.
    pub fn probe(&self) -> Result<(), String> {
        let conn = connect(&self.path)?;
        conn.query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |row| row.get::<_, String>(0),
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    }

    /// Run a mutation under the exclusive in-process write lock and commit its
    /// result as one SQLite transaction. If the database refuses the write, the
    /// in-memory state is left untouched.
    pub async fn mutate<R>(&self, f: impl FnOnce(&mut Data) -> R) -> Result<R, String>
    where
        R: Send,
    {
        let mut guard = self.inner.write().await;
        let mut next = guard.clone();
        let result = f(&mut next);
        let mut set = WriteSet::default();
        diff_all(&mut set, &guard, &next)?;
        let persisted = next.clone();
        transaction(&self.path.clone(), move |conn| {
            write_rows(conn, &set).map_err(|error| error.to_string())?;
            write_kv(conn, &persisted)?;
            write_events(conn, &persisted)
        })
        .await?;
        *guard = next;
        Ok(result)
    }

    /// Import a full aggregate, e.g. the legacy JSON snapshot.
    pub async fn replace_all(&self, data: Data) -> Result<(), String> {
        let mut guard = self.inner.write().await;
        let imported = data.clone();
        transaction(&self.path.clone(), move |conn| replace_all(conn, &imported)).await?;
        *guard = data;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Project;

    fn sample() -> Project {
        Project {
            id: "PRJ-TEST0001".into(),
            code: "CHK".into(),
            name: "Checkout".into(),
            ..Project::default()
        }
    }

    #[test]
    fn state_file_is_a_real_sqlite_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let _store = Store::open(&path).expect("open store");
        let header = std::fs::read(&path).expect("read database");
        assert!(
            header.starts_with(b"SQLite format 3\0"),
            "expected SQLite header, got {:?}",
            &header[..header.len().min(16)]
        );
        assert!(!dir.path().join("state.json").exists());
    }

    #[tokio::test]
    async fn fresh_database_seeds_default_config() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let config = store.read(|data| data.config.clone()).await;
        assert!(config.one_writer_per_repo);
        assert_eq!(config.harnesses.len(), 3);
    }

    #[tokio::test]
    async fn mutation_commits_and_reloads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let store = Store::open(&path).unwrap();
        store
            .mutate(|data| {
                data.projects.insert("PRJ-TEST0001".into(), sample());
            })
            .await
            .unwrap();
        let reopened = Store::open(&path).unwrap();
        let loaded = reopened
            .read(|data| data.projects.get("PRJ-TEST0001").cloned())
            .await
            .unwrap();
        assert_eq!(loaded.code, "CHK");
        assert_eq!(loaded.name, "Checkout");
    }

    #[tokio::test]
    async fn events_are_persisted_with_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let store = Store::open(&path).unwrap();
        store
            .mutate(|data| {
                let mut event = StoredEvent {
                    event_type: "project.created".into(),
                    payload: serde_json::json!({ "id": "PRJ-TEST0001" }),
                    ..StoredEvent::default()
                };
                data.push_event(&mut event);
            })
            .await
            .unwrap();
        let reopened = Store::open(&path).unwrap();
        let events = reopened.read(|data| data.events.clone()).await;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].seq, 1);
        assert_eq!(events[0].event_type, "project.created");
        // A later event continues from the stored sequence instead of reusing 1.
        store
            .mutate(|data| {
                let mut event = StoredEvent::default();
                data.push_event(&mut event);
            })
            .await
            .unwrap();
        let events = Store::open(&path)
            .unwrap()
            .read(|data| data.events.clone())
            .await;
        assert_eq!(events.last().map(|event| event.seq), Some(2));
    }

    #[tokio::test]
    async fn deletions_are_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let store = Store::open(&path).unwrap();
        store
            .mutate(|data| {
                data.projects.insert("PRJ-TEST0001".into(), sample());
            })
            .await
            .unwrap();
        store
            .mutate(|data| data.projects.remove("PRJ-TEST0001"))
            .await
            .unwrap();
        let reopened = Store::open(&path).unwrap();
        assert!(reopened.read(|data| data.projects.is_empty()).await);
    }

    #[tokio::test]
    async fn replace_all_imports_an_aggregate() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let mut data = Data {
            seq: 7,
            ..Data::default()
        };
        data.projects.insert("PRJ-TEST0001".into(), sample());
        store.replace_all(data).await.unwrap();
        let mut event = StoredEvent::default();
        store
            .mutate(|data| data.push_event(&mut event))
            .await
            .unwrap();
        let reloaded = Store::open(&dir.path().join("state.db")).unwrap();
        let (projects, seq) = reloaded.read(|data| (data.projects.len(), data.seq)).await;
        assert_eq!(projects, 1);
        assert_eq!(seq, 8);
    }
}
