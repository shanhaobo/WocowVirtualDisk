use crate::helper_client::call_pipe_sync;
use crate::models::{normalize_rel_path, BrowseEntry, IndexProgress, IndexSummary};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

struct RawFileRow {
    rel_path: String,
    parent_path: String,
    name: String,
    name_lower: String,
    is_dir: i32,
    size_bytes: i64,
    mtime_ms: i64,
    ext: String,
}

#[derive(Debug, Deserialize)]
struct HelperFsListResponse {
    #[serde(default)]
    entries: Vec<BrowseEntry>,
}

struct ActiveIndexJob {
    cancel: Arc<AtomicBool>,
    progress: IndexProgress,
}

pub struct IndexBrowseResult {
    pub entries: Vec<BrowseEntry>,
    pub parent_total_bytes: u64,
    pub last_indexed_at: Option<String>,
}

pub struct GlobalSearchHit {
    pub disk_id: String,
    pub entry: BrowseEntry,
}

pub struct IndexDatabase {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    active_jobs: Arc<Mutex<HashMap<String, ActiveIndexJob>>>,
    on_progress: Arc<dyn Fn(IndexProgress) + Send + Sync>,
}

impl IndexDatabase {
    pub fn new(
        db_path: PathBuf,
        on_progress: Arc<dyn Fn(IndexProgress) + Send + Sync>,
    ) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open SQLite database: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA busy_timeout = 10000;

            CREATE TABLE IF NOT EXISTS disk_index_meta (
              disk_id TEXT PRIMARY KEY,
              disk_path TEXT NOT NULL,
              last_indexed_at TEXT NOT NULL,
              file_count INTEGER NOT NULL,
              dir_count INTEGER NOT NULL,
              total_bytes INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS file_entries (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              disk_id TEXT NOT NULL,
              rel_path TEXT NOT NULL,
              parent_path TEXT NOT NULL,
              name TEXT NOT NULL,
              name_lower TEXT NOT NULL,
              is_dir INTEGER NOT NULL,
              size_bytes INTEGER NOT NULL,
              mtime_ms INTEGER NOT NULL,
              ext TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_entries_disk_parent
              ON file_entries(disk_id, parent_path, is_dir DESC, size_bytes DESC);

            CREATE INDEX IF NOT EXISTS idx_entries_name_lower
              ON file_entries(name_lower);
            ",
        )
        .map_err(|e| format!("Failed to initialize SQLite schema: {e}"))?;

        Ok(Self {
            db_path,
            conn: Mutex::new(conn),
            active_jobs: Arc::new(Mutex::new(HashMap::new())),
            on_progress,
        })
    }

    pub fn close_all_jobs(&self) {
        let jobs = self.active_jobs.lock().unwrap();
        for job in jobs.values() {
            job.cancel.store(true, Ordering::SeqCst);
        }
    }

    pub fn get_active_jobs(&self) -> Vec<IndexProgress> {
        self.active_jobs
            .lock()
            .unwrap()
            .values()
            .map(|j| j.progress.clone())
            .collect()
    }

    pub fn cancel_indexing(&self, disk_id: &str) {
        if let Some(job) = self.active_jobs.lock().unwrap().get(disk_id) {
            job.cancel.store(true, Ordering::SeqCst);
        }
    }

    pub fn get_all_summaries(&self) -> HashMap<String, IndexSummary> {
        let conn = self.conn.lock().unwrap();
        let mut map = HashMap::new();
        let Ok(mut stmt) = conn.prepare(
            "SELECT disk_id, last_indexed_at, file_count, dir_count, total_bytes FROM disk_index_meta",
        ) else {
            return map;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok(IndexSummary {
                disk_id: row.get(0)?,
                last_indexed_at: Some(row.get(1)?),
                file_count: row.get::<_, i64>(2)?.max(0) as u64,
                dir_count: row.get::<_, i64>(3)?.max(0) as u64,
                total_bytes: row.get::<_, i64>(4)?.max(0) as u64,
            })
        }) else {
            return map;
        };
        for r in rows.flatten() {
            map.insert(r.disk_id.clone(), r);
        }
        map
    }

    pub fn get_summary(&self, disk_id: &str) -> Option<IndexSummary> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT disk_id, last_indexed_at, file_count, dir_count, total_bytes FROM disk_index_meta WHERE disk_id = ?1",
            params![disk_id],
            |row| {
                Ok(IndexSummary {
                    disk_id: row.get(0)?,
                    last_indexed_at: Some(row.get(1)?),
                    file_count: row.get::<_, i64>(2)?.max(0) as u64,
                    dir_count: row.get::<_, i64>(3)?.max(0) as u64,
                    total_bytes: row.get::<_, i64>(4)?.max(0) as u64,
                })
            },
        )
        .ok()
    }

    pub fn browse(&self, disk_id: &str, parent_path: &str) -> IndexBrowseResult {
        let clean_parent = normalize_rel_path(parent_path);
        let entries = {
            let conn = self.conn.lock().unwrap();
            let mut out = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT rel_path, parent_path, name, is_dir, size_bytes, mtime_ms, ext
                 FROM file_entries
                 WHERE disk_id = ?1 AND parent_path = ?2
                 ORDER BY is_dir DESC, size_bytes DESC, name_lower ASC
                 LIMIT 5000",
            ) {
                if let Ok(rows) = stmt.query_map(params![disk_id, clean_parent], |row| {
                    Ok(BrowseEntry {
                        rel_path: row.get(0)?,
                        parent_path: row.get(1)?,
                        name: row.get(2)?,
                        is_dir: row.get::<_, i32>(3)? == 1,
                        size_bytes: row.get::<_, i64>(4)?.max(0) as u64,
                        mtime_ms: row.get(5)?,
                        ext: row.get(6)?,
                    })
                }) {
                    for r in rows.flatten() {
                        out.push(r);
                    }
                }
            }
            out
        };

        let parent_total_bytes: u64 = entries.iter().map(|e| e.size_bytes).sum();
        let last_indexed_at = self.get_summary(disk_id).and_then(|s| s.last_indexed_at);

        IndexBrowseResult {
            entries,
            parent_total_bytes,
            last_indexed_at,
        }
    }

    pub fn get_folder_size_map(&self, disk_id: &str, parent_path: &str) -> HashMap<String, u64> {
        let clean_parent = normalize_rel_path(parent_path);
        let conn = self.conn.lock().unwrap();
        let mut map = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT name_lower, size_bytes FROM file_entries WHERE disk_id = ?1 AND parent_path = ?2 AND is_dir = 1",
        ) {
            if let Ok(rows) = stmt.query_map(params![disk_id, clean_parent], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as u64))
            }) {
                for (name_lower, size) in rows.flatten() {
                    map.insert(name_lower, size);
                }
            }
        }
        map
    }

    pub fn search_global(
        &self,
        query: &str,
        disk_id: Option<&str>,
        limit: usize,
    ) -> Vec<GlobalSearchHit> {
        let trimmed = query.trim().to_lowercase();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let limit = limit.clamp(1, 1000) as i64;
        let tokens: Vec<String> = trimmed
            .split_whitespace()
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{s}%"))
            .collect();
        if tokens.is_empty() {
            return Vec::new();
        }

        let mut clauses: Vec<String> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(id) = disk_id {
            if !id.is_empty() {
                clauses.push("disk_id = ?".to_string());
                values.push(rusqlite::types::Value::Text(id.to_string()));
            }
        }
        for tok in tokens {
            clauses.push("name_lower LIKE ?".to_string());
            values.push(rusqlite::types::Value::Text(tok));
        }
        values.push(rusqlite::types::Value::Integer(limit));

        let sql = format!(
            "SELECT disk_id, rel_path, parent_path, name, is_dir, size_bytes, mtime_ms, ext
             FROM file_entries
             WHERE {}
             ORDER BY is_dir DESC, size_bytes DESC, name_lower ASC
             LIMIT ?",
            clauses.join(" AND ")
        );

        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            let params_ref = rusqlite::params_from_iter(values.iter());
            if let Ok(rows) = stmt.query_map(params_ref, |row| {
                Ok(GlobalSearchHit {
                    disk_id: row.get(0)?,
                    entry: BrowseEntry {
                        rel_path: row.get(1)?,
                        parent_path: row.get(2)?,
                        name: row.get(3)?,
                        is_dir: row.get::<_, i32>(4)? == 1,
                        size_bytes: row.get::<_, i64>(5)?.max(0) as u64,
                        mtime_ms: row.get(6)?,
                        ext: row.get(7)?,
                    },
                })
            }) {
                for r in rows.flatten() {
                    out.push(r);
                }
            }
        }
        out
    }

    pub fn rename_disk(&self, old_id: &str, new_id: &str, new_path: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE disk_index_meta SET disk_id = ?1, disk_path = ?2 WHERE disk_id = ?3",
            params![new_id, new_path, old_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE file_entries SET disk_id = ?1 WHERE disk_id = ?2",
            params![new_id, old_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_disk(&self, disk_id: &str) -> Result<(), String> {
        self.cancel_indexing(disk_id);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM file_entries WHERE disk_id = ?1", params![disk_id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM disk_index_meta WHERE disk_id = ?1",
            params![disk_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn index_root(
        &self,
        disk_id: String,
        disk_path: String,
        root_path: String,
        ignore_patterns: Vec<String>,
        allow_helper_fallback: bool,
    ) -> Result<Option<IndexSummary>, String> {
        let cancel = Arc::new(AtomicBool::new(false));
        let initial_progress = IndexProgress {
            disk_id: disk_id.clone(),
            disk_path: disk_path.clone(),
            status: "running".to_string(),
            scanned_files: 0,
            scanned_dirs: 0,
            scanned_bytes: 0,
            current_path: String::new(),
            error: None,
        };

        {
            let mut jobs = self.active_jobs.lock().unwrap();
            if jobs.contains_key(&disk_id) {
                return Ok(None);
            }
            jobs.insert(
                disk_id.clone(),
                ActiveIndexJob {
                    cancel: cancel.clone(),
                    progress: initial_progress.clone(),
                },
            );
        }

        (self.on_progress)(initial_progress);

        let db_path = self.db_path.clone();
        let active_jobs = self.active_jobs.clone();
        let on_progress = self.on_progress.clone();
        let disk_id_clone = disk_id.clone();

        let res = tokio::task::spawn_blocking(move || {
            run_index_worker(
                &db_path,
                &disk_id_clone,
                &disk_path,
                &root_path,
                &ignore_patterns,
                allow_helper_fallback,
                &cancel,
                &active_jobs,
                &on_progress,
            )
        })
        .await
        .map_err(|e| format!("Index worker panicked: {e}"))?;

        self.active_jobs.lock().unwrap().remove(&disk_id);
        res
    }
}

fn should_ignore(name: &str, rel_path: &str, ignore_set: &HashSet<String>) -> bool {
    let lower_name = name.to_lowercase();
    if ignore_set.contains(&lower_name) {
        return true;
    }
    let lower_rel = rel_path.replace('\\', "/").to_lowercase();
    for pat in ignore_set {
        if pat.contains('/') && lower_rel.ends_with(pat) {
            return true;
        }
    }
    false
}

fn accumulate_ancestors(parent_rel: &str, bytes: u64, dir_sizes: &mut HashMap<String, u64>) {
    if parent_rel.is_empty() || bytes == 0 {
        return;
    }
    let mut cur = parent_rel;
    while !cur.is_empty() {
        *dir_sizes.entry(cur.to_string()).or_insert(0) += bytes;
        match cur.rfind('\\') {
            Some(idx) => cur = &cur[..idx],
            None => break,
        }
    }
}

fn file_ext_lower(name: &str) -> String {
    match Path::new(name).extension().and_then(|e| e.to_str()) {
        Some(ext) if !ext.is_empty() => format!(".{}", ext.to_lowercase()),
        _ => String::new(),
    }
}

fn mtime_to_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
fn run_index_worker(
    db_path: &Path,
    disk_id: &str,
    disk_path: &str,
    root_path: &str,
    ignore_patterns: &[String],
    allow_helper_fallback: bool,
    cancel: &AtomicBool,
    active_jobs: &Mutex<HashMap<String, ActiveIndexJob>>,
    on_progress: &Arc<dyn Fn(IndexProgress) + Send + Sync>,
) -> Result<Option<IndexSummary>, String> {
    let ignore_set: HashSet<String> = ignore_patterns
        .iter()
        .map(|p| p.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let normalized_root = if root_path.ends_with('\\') {
        root_path.to_string()
    } else {
        format!("{root_path}\\")
    };

    let mut progress = IndexProgress {
        disk_id: disk_id.to_string(),
        disk_path: disk_path.to_string(),
        status: "running".to_string(),
        scanned_files: 0,
        scanned_dirs: 0,
        scanned_bytes: 0,
        current_path: String::new(),
        error: None,
    };

    let emit = |p: &IndexProgress| {
        if let Some(job) = active_jobs.lock().unwrap().get_mut(disk_id) {
            job.progress = p.clone();
        }
        on_progress(p.clone());
    };

    let use_helper_fs = match fs::read_dir(&normalized_root) {
        Ok(_) => false,
        Err(_) => {
            if allow_helper_fallback {
                true
            } else {
                progress.status = "error".to_string();
                progress.error = Some("无法访问虚拟磁盘根目录".to_string());
                emit(&progress);
                return Err("无法访问虚拟磁盘根目录".to_string());
            }
        }
    };

    let mut rows: Vec<RawFileRow> = Vec::with_capacity(4096);
    let mut dir_sizes: HashMap<String, u64> = HashMap::new();
    let mut file_count: u64 = 0;
    let mut dir_count: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut last_emit = Instant::now();

    let mut stack: Vec<String> = vec![String::new()];

    while let Some(rel_dir) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            progress.status = "cancelled".to_string();
            emit(&progress);
            return Ok(None);
        }

        if last_emit.elapsed() >= Duration::from_millis(250) {
            last_emit = Instant::now();
            progress.scanned_files = file_count;
            progress.scanned_dirs = dir_count;
            progress.scanned_bytes = total_bytes;
            progress.current_path = if rel_dir.is_empty() {
                "\\".to_string()
            } else {
                rel_dir.clone()
            };
            emit(&progress);
        }

        if use_helper_fs {
            if let Ok(res) = call_pipe_sync::<HelperFsListResponse>(
                "fsListDir",
                json!({ "rootPath": normalized_root, "relPath": rel_dir }),
            ) {
                for item in res.entries {
                    if should_ignore(&item.name, &item.rel_path, &ignore_set) {
                        continue;
                    }
                    let rel = normalize_rel_path(&item.rel_path);
                    let parent = normalize_rel_path(&item.parent_path);
                    if item.is_dir {
                        dir_count += 1;
                        rows.push(RawFileRow {
                            rel_path: rel.clone(),
                            parent_path: parent,
                            name_lower: item.name.to_lowercase(),
                            name: item.name,
                            is_dir: 1,
                            size_bytes: 0,
                            mtime_ms: item.mtime_ms,
                            ext: String::new(),
                        });
                        stack.push(rel);
                    } else {
                        file_count += 1;
                        total_bytes += item.size_bytes;
                        rows.push(RawFileRow {
                            rel_path: rel,
                            parent_path: parent.clone(),
                            name_lower: item.name.to_lowercase(),
                            name: item.name,
                            is_dir: 0,
                            size_bytes: item.size_bytes as i64,
                            mtime_ms: item.mtime_ms,
                            ext: item.ext,
                        });
                        accumulate_ancestors(&parent, item.size_bytes, &mut dir_sizes);
                    }
                }
            }
            continue;
        }

        let abs_dir = if rel_dir.is_empty() {
            PathBuf::from(&normalized_root)
        } else {
            PathBuf::from(&normalized_root).join(&rel_dir)
        };

        let Ok(read_dir) = fs::read_dir(&abs_dir) else {
            continue;
        };

        for entry_res in read_dir {
            if cancel.load(Ordering::Relaxed) {
                progress.status = "cancelled".to_string();
                emit(&progress);
                return Ok(None);
            }

            let Ok(entry) = entry_res else {
                continue;
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let is_dir = ft.is_dir();
            if !is_dir && !ft.is_file() {
                continue;
            }

            let name = entry.file_name().to_string_lossy().to_string();
            let child_rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}\\{name}")
            };

            if should_ignore(&name, &child_rel, &ignore_set) {
                continue;
            }

            let meta = entry.metadata().ok();
            let mtime_ms = meta.as_ref().map(mtime_to_ms).unwrap_or(0);

            if is_dir {
                dir_count += 1;
                rows.push(RawFileRow {
                    rel_path: child_rel.clone(),
                    parent_path: rel_dir.clone(),
                    name_lower: name.to_lowercase(),
                    name,
                    is_dir: 1,
                    size_bytes: 0,
                    mtime_ms,
                    ext: String::new(),
                });
                stack.push(child_rel);
            } else if let Some(m) = meta {
                let sz = m.len();
                file_count += 1;
                total_bytes += sz;
                let ext = file_ext_lower(&name);
                rows.push(RawFileRow {
                    rel_path: child_rel,
                    parent_path: rel_dir.clone(),
                    name_lower: name.to_lowercase(),
                    name,
                    is_dir: 0,
                    size_bytes: sz as i64,
                    mtime_ms,
                    ext,
                });
                accumulate_ancestors(&rel_dir, sz, &mut dir_sizes);
            }
        }
    }

    if cancel.load(Ordering::Relaxed) {
        progress.status = "cancelled".to_string();
        emit(&progress);
        return Ok(None);
    }

    for row in &mut rows {
        if row.is_dir == 1 {
            row.size_bytes = *dir_sizes.get(&row.rel_path).unwrap_or(&0) as i64;
        }
    }

    progress.scanned_files = file_count;
    progress.scanned_dirs = dir_count;
    progress.scanned_bytes = total_bytes;
    progress.current_path = "SQLite...".to_string();
    emit(&progress);

    let indexed_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let write_res: Result<(), String> = (|| {
        let mut conn = Connection::open(db_path).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA busy_timeout = 15000;
            PRAGMA cache_size = -32000;
            ",
        )
        .map_err(|e| e.to_string())?;

        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM file_entries WHERE disk_id = ?1", params![disk_id])
            .map_err(|e| e.to_string())?;

        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO file_entries (disk_id, rel_path, parent_path, name, name_lower, is_dir, size_bytes, mtime_ms, ext)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                )
                .map_err(|e| e.to_string())?;

            for (i, r) in rows.iter().enumerate() {
                if (i & 4095) == 0 && cancel.load(Ordering::Relaxed) {
                    return Err("__CANCELLED__".to_string());
                }
                ins.execute(params![
                    disk_id,
                    r.rel_path,
                    r.parent_path,
                    r.name,
                    r.name_lower,
                    r.is_dir,
                    r.size_bytes,
                    r.mtime_ms,
                    r.ext
                ])
                .map_err(|e| e.to_string())?;
            }
        }

        tx.execute(
            "INSERT INTO disk_index_meta (disk_id, disk_path, last_indexed_at, file_count, dir_count, total_bytes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(disk_id) DO UPDATE SET
               disk_path = excluded.disk_path,
               last_indexed_at = excluded.last_indexed_at,
               file_count = excluded.file_count,
               dir_count = excluded.dir_count,
               total_bytes = excluded.total_bytes",
            params![
                disk_id,
                disk_path,
                indexed_at,
                file_count as i64,
                dir_count as i64,
                total_bytes as i64
            ],
        )
        .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(e) = write_res {
        if e == "__CANCELLED__" {
            progress.status = "cancelled".to_string();
            emit(&progress);
            return Ok(None);
        }
        progress.status = "error".to_string();
        progress.error = Some(e.clone());
        emit(&progress);
        return Err(e);
    }

    let summary = IndexSummary {
        disk_id: disk_id.to_string(),
        last_indexed_at: Some(indexed_at),
        file_count,
        dir_count,
        total_bytes,
    };

    progress.status = "completed".to_string();
    progress.scanned_files = file_count;
    progress.scanned_dirs = dir_count;
    progress.scanned_bytes = total_bytes;
    progress.current_path = String::new();
    emit(&progress);

    Ok(Some(summary))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    async fn index_database_indexes_rolls_up_sizes_searches_renames_and_deletes() {
        let temp_root = std::env::temp_dir().join(format!("wvd-idx-{}", Uuid::new_v4()));
        let sample_dir = temp_root.join("sample-disk");
        fs::create_dir_all(sample_dir.join("src").join("components")).unwrap();
        fs::create_dir_all(sample_dir.join("assets")).unwrap();
        fs::create_dir_all(sample_dir.join("node_modules").join("ignored-pkg")).unwrap();

        fs::write(sample_dir.join("README.md"), "hello world").unwrap(); // 11 bytes
        fs::write(sample_dir.join("src").join("app.ts"), "export const answer = 42\n").unwrap(); // 25 bytes
        fs::write(
            sample_dir.join("src").join("components").join("Panel.tsx"),
            "export const Panel = () => null\n",
        )
        .unwrap(); // 32 bytes
        fs::write(sample_dir.join("assets").join("logo.txt"), "0123456789").unwrap(); // 10 bytes
        fs::write(
            sample_dir
                .join("node_modules")
                .join("ignored-pkg")
                .join("secret.js"),
            "should be ignored",
        )
        .unwrap();

        let db_path = temp_root.join("index.sqlite");
        let db = IndexDatabase::new(db_path, Arc::new(|_| {})).unwrap();

        let disk_id = r"c:\virtualdisks\sample.vhdx";
        let summary = db
            .index_root(
                disk_id.to_string(),
                r"C:\VirtualDisks\sample.vhdx".to_string(),
                sample_dir.to_string_lossy().to_string(),
                vec!["node_modules".to_string(), ".git".to_string()],
                false,
            )
            .await
            .unwrap()
            .expect("expected summary");

        assert_eq!(summary.file_count, 4);
        assert_eq!(summary.dir_count, 3);
        assert_eq!(summary.total_bytes, 11 + 25 + 32 + 10);

        let root_browse = db.browse(disk_id, "");
        let src_entry = root_browse.entries.iter().find(|e| e.name == "src").unwrap();
        assert!(src_entry.is_dir);
        assert_eq!(src_entry.size_bytes, 25 + 32);
        assert!(root_browse
            .entries
            .iter()
            .find(|e| e.name == "node_modules")
            .is_none());

        let panel_hits = db.search_global("panel", None, 200);
        assert_eq!(panel_hits.len(), 1);
        assert_eq!(panel_hits[0].entry.rel_path, r"src\components\Panel.tsx");
        assert!(db.search_global("secret", None, 200).is_empty());

        let renamed_id = r"c:\virtualdisks\renamed.vhdx";
        db.rename_disk(disk_id, renamed_id, r"C:\VirtualDisks\renamed.vhdx")
            .unwrap();
        assert!(db.get_summary(disk_id).is_none());
        assert_eq!(db.get_summary(renamed_id).unwrap().file_count, 4);

        db.delete_disk(renamed_id).unwrap();
        assert!(db.get_summary(renamed_id).is_none());
        assert!(db.search_global("panel", None, 200).is_empty());

        drop(db);
        let _ = fs::remove_dir_all(&temp_root);
    }
}
