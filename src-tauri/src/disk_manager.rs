use crate::helper_client::HelperClient;
use crate::index_db::IndexDatabase;
use crate::models::{
    normalize_disk_id, ActiveShareInfo, ConvertDiskOptions, CreateDiskOptions, CreateDiskProgress,
    DiskEntry, DiskMetadataPatch, DiskShareConfig, GlobalSearchResult, MountDiskOptions,
    OptimizeDiskOptions, OptimizeDiskResult, RenameDiskOptions, ResizeDiskOptions, SavedPathShare,
    StartShareOptions, VolumeInfo,
};
use crate::preview_service::resolve_live_root;
use crate::share_service::ShareService;
use crate::store::ConfigStore;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawInspectDisk {
    path: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    exists: bool,
    #[serde(default)]
    host_file_size_bytes: u64,
    #[serde(default)]
    logical_size_bytes: u64,
    #[serde(default)]
    vhd_type: String,
    #[serde(default)]
    parent_path: Option<String>,
    #[serde(default)]
    attached: bool,
    #[serde(default)]
    is_offline: bool,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    disk_number: Option<i64>,
    #[serde(default)]
    volumes: Vec<VolumeInfo>,
    #[serde(default)]
    last_modified_ms: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectAllResult {
    #[serde(default)]
    disks: Vec<RawInspectDisk>,
    #[serde(default)]
    available_drive_letters: Vec<String>,
    #[serde(default)]
    #[allow(dead_code)]
    has_hyper_v: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MountResp {
    guid_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DiskResultResp {
    disk: RawInspectDisk,
}

#[derive(Clone)]
struct SilentSession {
    path: String,
    guid_path: String,
}

fn format_from_ext(file_path: &str) -> Option<&'static str> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())?;
    match ext.as_str() {
        "vhdx" => Some("vhdx"),
        "vhd" => Some("vhd"),
        "iso" => Some("iso"),
        _ => None,
    }
}

fn scan_directory_for_images(dir_path: &str, max_depth: usize) -> Vec<String> {
    let mut results = Vec::new();
    let root = Path::new(dir_path);
    if !root.exists() {
        return results;
    }

    fn walk(current: &Path, depth: usize, max_depth: usize, results: &mut Vec<String>) {
        let Ok(entries) = fs::read_dir(current) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let full = entry.path();
            if ft.is_file() {
                let s = full.to_string_lossy().to_string();
                if format_from_ext(&s).is_some() {
                    results.push(s);
                }
            } else if ft.is_dir() && depth < max_depth {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('$') || name == "System Volume Information" {
                    continue;
                }
                walk(&full, depth + 1, max_depth, results);
            }
        }
    }

    walk(root, 0, max_depth, &mut results);
    results
}

fn stat_fallback(file_path: &str) -> RawInspectDisk {
    let format = format_from_ext(file_path).unwrap_or("vhdx").to_string();
    let (exists, size, mtime_ms) = match fs::metadata(file_path) {
        Ok(st) => {
            let m = st
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            (true, st.len(), m)
        }
        Err(_) => (false, 0, None),
    };
    RawInspectDisk {
        path: file_path.to_string(),
        vhd_type: if format == "iso" {
            "ISO".to_string()
        } else {
            "Unknown".to_string()
        },
        read_only: format == "iso",
        format,
        exists,
        host_file_size_bytes: size,
        logical_size_bytes: size,
        parent_path: None,
        attached: false,
        is_offline: false,
        disk_number: None,
        volumes: Vec::new(),
        last_modified_ms: mtime_ms,
    }
}

pub struct DiskManager {
    store: Arc<ConfigStore>,
    helper: Arc<HelperClient>,
    index_db: Arc<IndexDatabase>,
    share_service: Arc<ShareService>,
    disks: RwLock<Vec<DiskEntry>>,
    available_drive_letters: RwLock<Vec<String>>,
    silent_sessions: RwLock<HashMap<String, SilentSession>>,
    active_create_cancel_file: Mutex<Option<PathBuf>>,
    watchers: Mutex<Vec<RecommendedWatcher>>,
    on_changed: Arc<dyn Fn() + Send + Sync>,
    on_create_progress: Arc<dyn Fn(CreateDiskProgress) + Send + Sync>,
}

impl DiskManager {
    pub fn new(
        store: Arc<ConfigStore>,
        helper: Arc<HelperClient>,
        index_db: Arc<IndexDatabase>,
        share_service: Arc<ShareService>,
        on_changed: Arc<dyn Fn() + Send + Sync>,
        on_create_progress: Arc<dyn Fn(CreateDiskProgress) + Send + Sync>,
    ) -> Self {
        let mgr = Self {
            store,
            helper,
            index_db,
            share_service,
            disks: RwLock::new(Vec::new()),
            available_drive_letters: RwLock::new(Vec::new()),
            silent_sessions: RwLock::new(HashMap::new()),
            active_create_cancel_file: Mutex::new(None),
            watchers: Mutex::new(Vec::new()),
            on_changed,
            on_create_progress,
        };
        mgr.prime_initial_disks();
        mgr
    }

    /// Fast, zero-subprocess initial disk list from watched directories & manual paths
    /// so the UI renders immediately while the async WMI/virtdisk inspect runs in background.
    fn prime_initial_disks(&self) {
        let cfg = self.store.get();
        let mut source_map: HashMap<String, (String, String)> = HashMap::new();
        for dir in &cfg.watch_dirs {
            for file in scan_directory_for_images(dir, 2) {
                let id = normalize_disk_id(&file);
                source_map
                    .entry(id)
                    .or_insert_with(|| (file, "watched".to_string()));
            }
        }
        for file in &cfg.manual_paths {
            let id = normalize_disk_id(file);
            if !source_map.contains_key(&id) && format_from_ext(file).is_some() {
                source_map.insert(id, (file.clone(), "manual".to_string()));
            }
        }

        let summaries = self.index_db.get_all_summaries();
        let mut merged: Vec<DiskEntry> = Vec::with_capacity(source_map.len());
        for (id, (path, source)) in source_map {
            let raw = stat_fallback(&path);
            let meta = self.store.get_disk_meta(&path);
            let p = Path::new(&path);
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path)
                .to_string();
            let directory = p
                .parent()
                .map(|d| d.to_string_lossy().to_string())
                .unwrap_or_default();

            merged.push(DiskEntry {
                id: id.clone(),
                path,
                name,
                directory,
                format: raw.format,
                source,
                exists: raw.exists,
                host_file_size_bytes: raw.host_file_size_bytes,
                logical_size_bytes: raw.logical_size_bytes,
                vhd_type: raw.vhd_type,
                parent_path: None,
                attached: false,
                is_offline: false,
                read_only: raw.read_only,
                disk_number: None,
                volumes: Vec::new(),
                primary_drive_letter: None,
                mount_paths: Vec::new(),
                preferred_drive_letter: meta.preferred_drive_letter,
                preferred_mount_path: meta.preferred_mount_path,
                auto_mount_on_boot: meta.auto_mount_on_boot.unwrap_or(false),
                tags: meta.tags.unwrap_or_default(),
                notes: meta.notes.unwrap_or_default(),
                index_summary: summaries.get(&id).cloned(),
                silent_preview_active: false,
                silent_preview_root: None,
                share_config: meta.share_config,
                active_share: self.share_service.get_active_share(&id),
                last_modified_ms: raw.last_modified_ms,
            });
        }
        merged.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        *self.disks.write().unwrap() = merged;
    }

    pub fn dispose_watchers(&self) {
        self.watchers.lock().unwrap().clear();
    }

    pub fn setup_watchers(self: &Arc<Self>, runtime_handle: tokio::runtime::Handle) {
        self.dispose_watchers();
        let cfg = self.store.get();
        let mut new_watchers = Vec::new();
        let debounce_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

        for dir in cfg.watch_dirs {
            let path = PathBuf::from(&dir);
            if !path.exists() {
                continue;
            }
            let mgr_weak = Arc::downgrade(self);
            let rt = runtime_handle.clone();
            let flag = debounce_flag.clone();

            let watcher_res = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
                let Ok(evt) = res else {
                    return;
                };
                let relevant = evt.paths.is_empty()
                    || evt
                        .paths
                        .iter()
                        .any(|p| format_from_ext(&p.to_string_lossy()).is_some());
                if !relevant {
                    return;
                }
                if flag
                    .compare_exchange(
                        false,
                        true,
                        std::sync::atomic::Ordering::SeqCst,
                        std::sync::atomic::Ordering::SeqCst,
                    )
                    .is_ok()
                {
                    let mgr_weak2 = mgr_weak.clone();
                    let flag2 = flag.clone();
                    rt.spawn(async move {
                        tokio::time::sleep(Duration::from_millis(800)).await;
                        flag2.store(false, std::sync::atomic::Ordering::SeqCst);
                        if let Some(mgr) = mgr_weak2.upgrade() {
                            let _ = mgr.refresh().await;
                            (mgr.on_changed)();
                        }
                    });
                }
            });

            if let Ok(mut w) = watcher_res {
                if w.watch(&path, RecursiveMode::NonRecursive).is_ok() {
                    new_watchers.push(w);
                }
            }
        }

        *self.watchers.lock().unwrap() = new_watchers;
    }

    pub fn get_cached_disks(&self) -> Vec<DiskEntry> {
        self.disks.read().unwrap().clone()
    }

    pub fn get_available_drive_letters(&self) -> Vec<String> {
        self.available_drive_letters.read().unwrap().clone()
    }

    pub fn get_disk_by_id(&self, disk_id: &str) -> Option<DiskEntry> {
        let norm = normalize_disk_id(disk_id);
        self.disks
            .read()
            .unwrap()
            .iter()
            .find(|d| d.id == norm)
            .cloned()
    }

    pub async fn refresh(&self) -> Vec<DiskEntry> {
        let cfg = self.store.get();

        // Scan watched directories on blocking thread
        let watch_dirs = cfg.watch_dirs.clone();
        let manual_paths = cfg.manual_paths.clone();
        let source_map = tokio::task::spawn_blocking(move || {
            let mut map: HashMap<String, (String, String)> = HashMap::new();
            for dir in &watch_dirs {
                for file in scan_directory_for_images(dir, 2) {
                    let id = normalize_disk_id(&file);
                    map.entry(id)
                        .or_insert_with(|| (file, "watched".to_string()));
                }
            }
            for file in &manual_paths {
                let id = normalize_disk_id(file);
                if !map.contains_key(&id) && format_from_ext(file).is_some() {
                    map.insert(id, (file.clone(), "manual".to_string()));
                }
            }
            map
        })
        .await
        .unwrap_or_default();

        let known_paths: Vec<String> = source_map.values().map(|(p, _)| p.clone()).collect();

        let inspected = match self
            .helper
            .invoke::<InspectAllResult, _>(
                "inspectAll",
                &json!({ "knownPaths": known_paths }),
                false,
                30_000,
            )
            .await
        {
            Ok(res) => res,
            Err(_) => {
                let fallback_disks = known_paths.iter().map(|p| stat_fallback(p)).collect();
                InspectAllResult {
                    disks: fallback_disks,
                    available_drive_letters: Vec::new(),
                    has_hyper_v: false,
                }
            }
        };

        *self.available_drive_letters.write().unwrap() = inspected.available_drive_letters;
        let summaries = self.index_db.get_all_summaries();

        let mut merged: Vec<DiskEntry> = Vec::with_capacity(inspected.disks.len());
        let mut seen_ids: HashSet<String> = HashSet::new();

        for raw in inspected.disks {
            let format = format_from_ext(&raw.path)
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    if raw.format.is_empty() {
                        "vhdx".to_string()
                    } else {
                        raw.format.clone()
                    }
                });
            let id = normalize_disk_id(&raw.path);
            if !seen_ids.insert(id.clone()) {
                continue;
            }

            let source = source_map
                .get(&id)
                .map(|(_, s)| s.clone())
                .unwrap_or_else(|| "attached".to_string());
            let meta = self.store.get_disk_meta(&raw.path);

            let mut primary_drive_letter: Option<String> = None;
            let mut mount_paths: Vec<String> = Vec::new();
            for v in &raw.volumes {
                if primary_drive_letter.is_none() {
                    if let Some(l) = &v.drive_letter {
                        if !l.is_empty() {
                            primary_drive_letter = Some(l.to_uppercase());
                        }
                    }
                }
                for mp in &v.mount_paths {
                    if !mp.is_empty() && !mount_paths.contains(mp) {
                        mount_paths.push(mp.clone());
                    }
                }
            }

            let silent_root = {
                let mut sessions = self.silent_sessions.write().unwrap();
                if sessions.contains_key(&id) && !raw.attached {
                    sessions.remove(&id);
                }
                let is_silent = sessions.contains_key(&id)
                    && primary_drive_letter.is_none()
                    && mount_paths.is_empty();
                if is_silent {
                    sessions.get(&id).map(|s| s.guid_path.clone())
                } else {
                    None
                }
            };

            let p = Path::new(&raw.path);
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&raw.path)
                .to_string();
            let directory = p
                .parent()
                .map(|d| d.to_string_lossy().to_string())
                .unwrap_or_default();

            let logical_size = if raw.logical_size_bytes > 0 {
                raw.logical_size_bytes
            } else {
                raw.host_file_size_bytes
            };
            let vhd_type = if !raw.vhd_type.is_empty() {
                raw.vhd_type
            } else if format == "iso" {
                "ISO".to_string()
            } else {
                "Unknown".to_string()
            };

            merged.push(DiskEntry {
                id: id.clone(),
                path: raw.path,
                name,
                directory,
                format,
                source,
                exists: raw.exists,
                host_file_size_bytes: raw.host_file_size_bytes,
                logical_size_bytes: logical_size,
                vhd_type,
                parent_path: raw.parent_path.filter(|s| !s.is_empty()),
                attached: raw.attached,
                is_offline: raw.is_offline,
                read_only: raw.read_only,
                disk_number: raw.disk_number,
                volumes: raw.volumes,
                primary_drive_letter,
                mount_paths,
                preferred_drive_letter: meta.preferred_drive_letter,
                preferred_mount_path: meta.preferred_mount_path,
                auto_mount_on_boot: meta.auto_mount_on_boot.unwrap_or(false),
                tags: meta.tags.unwrap_or_default(),
                notes: meta.notes.unwrap_or_default(),
                index_summary: summaries.get(&id).cloned(),
                silent_preview_active: silent_root.is_some(),
                silent_preview_root: silent_root,
                share_config: meta.share_config,
                active_share: None,
                last_modified_ms: raw.last_modified_ms,
            });
        }

        // A detached external image can also disappear from the inspection result entirely.
        for share in self.share_service.get_all_active_list() {
            if let Some(disk_id) = &share.disk_id {
                let still_mounted = merged.iter().any(|d| {
                    d.id == *disk_id
                        && d.attached
                        && Self::resolve_share_root(d).is_some_and(|root| {
                            normalize_disk_id(&root) == normalize_disk_id(&share.root_path)
                        })
                });
                if !still_mounted {
                    if let Err(e) = self.share_service.stop_share(&share.id).await {
                        eprintln!("Share cleanup: {e}");
                    }
                }
            }
        }
        let active = self.share_service.get_all_active();
        for d in &mut merged {
            d.active_share = active.get(&d.id).cloned();
        }
        merged.sort_by(|a, b| {
            b.attached
                .cmp(&a.attached)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        *self.disks.write().unwrap() = merged.clone();
        merged
    }

    pub async fn mount_disk(self: &Arc<Self>, options: MountDiskOptions) -> Result<DiskEntry, String> {
        let id = normalize_disk_id(&options.path);
        if self.silent_sessions.read().unwrap().contains_key(&id) {
            self.stop_silent_preview(&options.path).await?;
        }

        let meta = self.store.get_disk_meta(&options.path);
        let no_letter = options.no_drive_letter.unwrap_or(false);
        let drive_letter = if no_letter {
            None
        } else if let Some(ref l) = options.drive_letter {
            if l.is_empty() {
                None
            } else {
                Some(l.clone())
            }
        } else {
            meta.preferred_drive_letter
        };
        let mount_path = if let Some(ref mp) = options.mount_path {
            if mp.is_empty() {
                None
            } else {
                Some(mp.clone())
            }
        } else {
            meta.preferred_mount_path
        };

        let mut payload = json!({
            "path": options.path,
            "noDriveLetter": no_letter,
            "readOnly": options.read_only.unwrap_or(false),
            "silentPreview": false,
        });
        if let Some(ref l) = drive_letter {
            payload["driveLetter"] = json!(l);
        }
        if let Some(ref mp) = mount_path {
            payload["mountPath"] = json!(mp);
        }

        let _: Value = self
            .helper
            .invoke("mountDisk", &payload, true, 60_000)
            .await?;

        if let Some(ref l) = options.drive_letter {
            if !l.is_empty() {
                self.store.update_disk_meta(
                    &options.path,
                    DiskMetadataPatch {
                        preferred_drive_letter: Some(l.to_uppercase()),
                        ..Default::default()
                    },
                );
            }
        }
        if let Some(ref mp) = options.mount_path {
            if !mp.is_empty() {
                self.store.update_disk_meta(
                    &options.path,
                    DiskMetadataPatch {
                        preferred_mount_path: Some(mp.clone()),
                        ..Default::default()
                    },
                );
            }
        }

        self.refresh().await;
        (self.on_changed)();

        let updated = self
            .get_disk_by_id(&id)
            .ok_or_else(|| "挂载完成但未找到磁盘条目".to_string())?;

        if self.store.get().auto_index_on_mount {
            let mgr = self.clone();
            let disk_id = updated.id.clone();
            tokio::spawn(async move {
                let _ = mgr.trigger_index(&disk_id).await;
            });
        }

        if let Some(ref sc) = updated.share_config {
            if sc.auto_share_on_mount {
                let _ = self.try_auto_share_disk(&updated, sc).await;
                self.sync_active_shares_into_cache();
                (self.on_changed)();
            }
        }

        Ok(self.get_disk_by_id(&id).unwrap_or(updated))
    }

    pub async fn dismount_disk(&self, disk_path: &str) -> Result<(), String> {
        let id = normalize_disk_id(disk_path);
        self.share_service.stop_share(&id).await?;
        self.index_db.cancel_indexing(&id);
        self.silent_sessions.write().unwrap().remove(&id);
        let _: Value = self
            .helper
            .invoke("dismountDisk", &json!({ "path": disk_path }), true, 45_000)
            .await?;
        self.refresh().await;
        (self.on_changed)();
        Ok(())
    }

    pub async fn start_silent_preview(&self, disk_path: &str) -> Result<DiskEntry, String> {
        let id = normalize_disk_id(disk_path);
        if let Some(existing) = self.get_disk_by_id(&id) {
            if existing.attached
                && (existing.primary_drive_letter.is_some() || !existing.mount_paths.is_empty())
            {
                return Ok(existing);
            }
        }

        let res: MountResp = self
            .helper
            .invoke(
                "mountDisk",
                &json!({ "path": disk_path, "readOnly": true, "silentPreview": true }),
                true,
                60_000,
            )
            .await?;

        let guid_path = res
            .guid_path
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "静默只读挂载成功，但未获取到卷路径（磁盘可能未初始化或无可用分区）".to_string()
            })?;

        self.silent_sessions.write().unwrap().insert(
            id.clone(),
            SilentSession {
                path: disk_path.to_string(),
                guid_path,
            },
        );

        self.refresh().await;
        (self.on_changed)();

        self.get_disk_by_id(&id)
            .ok_or_else(|| "未能定位预览中的虚拟磁盘".to_string())
    }

    pub async fn stop_silent_preview(&self, disk_path: &str) -> Result<(), String> {
        let id = normalize_disk_id(disk_path);
        let existed = self.silent_sessions.write().unwrap().remove(&id).is_some();
        if !existed {
            return Ok(());
        }
        self.index_db.cancel_indexing(&id);
        let _ = self
            .helper
            .invoke::<Value, _>("dismountDisk", &json!({ "path": disk_path }), true, 30_000)
            .await;
        self.refresh().await;
        (self.on_changed)();
        Ok(())
    }

    pub async fn stop_all_silent_previews(&self) {
        let sessions: Vec<SilentSession> = {
            let mut guard = self.silent_sessions.write().unwrap();
            guard.drain().map(|(_, v)| v).collect()
        };
        for s in sessions {
            let _ = self
                .helper
                .invoke::<Value, _>("dismountDisk", &json!({ "path": s.path }), true, 15_000)
                .await;
        }
    }

    pub fn cancel_create_disk(&self) {
        if let Some(cancel_file) = self.active_create_cancel_file.lock().unwrap().as_ref() {
            let _ = fs::write(cancel_file, b"cancel");
        }
    }

    pub async fn create_disk(&self, options: CreateDiskOptions) -> Result<DiskEntry, String> {
        let id_token = Uuid::new_v4();
        let progress_file = std::env::temp_dir().join(format!("wvd-create-prog-{id_token}.json"));
        let cancel_file = std::env::temp_dir().join(format!("wvd-create-cancel-{id_token}.flag"));
        *self.active_create_cancel_file.lock().unwrap() = Some(cancel_file.clone());

        let stop_poll = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_poll_clone = stop_poll.clone();
        let prog_path_clone = progress_file.clone();
        let on_prog = self.on_create_progress.clone();

        let poll_handle = tokio::spawn(async move {
            let mut last_raw = String::new();
            while !stop_poll_clone.load(std::sync::atomic::Ordering::Relaxed) {
                if let Ok(raw) = fs::read_to_string(&prog_path_clone) {
                    if !raw.is_empty() && raw != last_raw {
                        last_raw = raw.clone();
                        if let Ok(prog) = serde_json::from_str::<CreateDiskProgress>(&raw) {
                            on_prog(prog);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });

        let mut payload = serde_json::to_value(&options).map_err(|e| e.to_string())?;
        payload["progressFile"] = json!(progress_file.to_string_lossy().to_string());
        payload["cancelFile"] = json!(cancel_file.to_string_lossy().to_string());

        let timeout_ms = if options.vhd_type == "Fixed" {
            43_200_000
        } else {
            600_000
        };

        let invoke_res = self
            .helper
            .invoke::<DiskResultResp, _>("createDisk", &payload, true, timeout_ms)
            .await;

        stop_poll.store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = poll_handle.await;
        *self.active_create_cancel_file.lock().unwrap() = None;
        let _ = fs::remove_file(&progress_file);
        let _ = fs::remove_file(format!("{}.tmp", progress_file.display()));
        let _ = fs::remove_file(&cancel_file);

        let res = invoke_res?;
        let created_path = res.disk.path;

        if options.drive_letter.is_some() || options.mount_path.is_some() {
            self.store.update_disk_meta(
                &created_path,
                DiskMetadataPatch {
                    preferred_drive_letter: options
                        .drive_letter
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_uppercase()),
                    preferred_mount_path: options.mount_path.filter(|s| !s.is_empty()),
                    ..Default::default()
                },
            );
        }

        let cfg = self.store.get();
        let parent_norm = Path::new(&created_path)
            .parent()
            .map(|p| normalize_disk_id(&p.to_string_lossy()))
            .unwrap_or_default();
        let in_watch = cfg
            .watch_dirs
            .iter()
            .any(|d| parent_norm.starts_with(&normalize_disk_id(d)));
        if !in_watch {
            self.store.add_manual_path(&created_path);
        }

        self.refresh().await;
        (self.on_changed)();
        self.get_disk_by_id(&created_path)
            .ok_or_else(|| "Virtual disk created, but failed to refresh list".to_string())
    }

    pub async fn optimize_disk(
        &self,
        options: OptimizeDiskOptions,
    ) -> Result<OptimizeDiskResult, String> {
        let id = normalize_disk_id(&options.path);
        if self.silent_sessions.read().unwrap().contains_key(&id) {
            self.stop_silent_preview(&options.path).await?;
        }
        let res: OptimizeDiskResult = self
            .helper
            .invoke("optimizeDisk", &options, true, 1_800_000)
            .await?;
        self.refresh().await;
        (self.on_changed)();
        Ok(res)
    }

    pub async fn resize_disk(&self, options: ResizeDiskOptions) -> Result<DiskEntry, String> {
        let id = normalize_disk_id(&options.path);
        if self.silent_sessions.read().unwrap().contains_key(&id) {
            self.stop_silent_preview(&options.path).await?;
        }
        let _: Value = self
            .helper
            .invoke("resizeDisk", &options, true, 300_000)
            .await?;
        self.refresh().await;
        (self.on_changed)();
        self.get_disk_by_id(&id)
            .ok_or_else(|| "扩容完成但未找到磁盘条目".to_string())
    }

    pub async fn convert_disk(&self, options: ConvertDiskOptions) -> Result<DiskEntry, String> {
        let id = normalize_disk_id(&options.source_path);
        if self.silent_sessions.read().unwrap().contains_key(&id) {
            self.stop_silent_preview(&options.source_path).await?;
        }
        let res: DiskResultResp = self
            .helper
            .invoke("convertDisk", &options, true, 3_600_000)
            .await?;
        let dst_path = res.disk.path;
        let cfg = self.store.get();
        let parent_norm = Path::new(&dst_path)
            .parent()
            .map(|p| normalize_disk_id(&p.to_string_lossy()))
            .unwrap_or_default();
        let in_watch = cfg
            .watch_dirs
            .iter()
            .any(|d| parent_norm.starts_with(&normalize_disk_id(d)));
        if !in_watch {
            self.store.add_manual_path(&dst_path);
        }
        self.refresh().await;
        (self.on_changed)();
        self.get_disk_by_id(&dst_path)
            .ok_or_else(|| "转换完成但未找到目标磁盘".to_string())
    }

    pub async fn rename_disk(&self, options: RenameDiskOptions) -> Result<DiskEntry, String> {
        let id = normalize_disk_id(&options.path);
        let disk = self
            .get_disk_by_id(&id)
            .ok_or_else(|| "未找到指定磁盘".to_string())?;
        if disk.attached {
            return Err("请先卸载虚拟磁盘再重命名".to_string());
        }

        let ext = Path::new(&disk.path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| format!(".{s}"))
            .unwrap_or_default();

        let trimmed = options.new_name.trim();
        if trimmed.is_empty()
            || trimmed
                .chars()
                .any(|c| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        {
            return Err("新文件名包含非法字符".to_string());
        }

        let final_name = if !ext.is_empty() && trimmed.to_lowercase().ends_with(&ext.to_lowercase())
        {
            trimmed.to_string()
        } else {
            format!("{trimmed}{ext}")
        };

        let new_path = Path::new(&disk.path)
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(&final_name);
        if new_path.exists() {
            return Err(format!("目标文件已存在: {final_name}"));
        }

        let new_path_str = new_path.to_string_lossy().to_string();
        fs::rename(&disk.path, &new_path).map_err(|e| format!("重命名失败: {e}"))?;
        self.store.rename_disk_meta(&disk.path, &new_path_str);
        self.index_db
            .rename_disk(&id, &normalize_disk_id(&new_path_str), &new_path_str)?;

        self.refresh().await;
        (self.on_changed)();
        self.get_disk_by_id(&new_path_str)
            .ok_or_else(|| "重命名后刷新失败".to_string())
    }

    pub async fn delete_disk(&self, disk_path: &str, delete_file: bool) -> Result<(), String> {
        let id = normalize_disk_id(disk_path);
        if let Some(disk) = self.get_disk_by_id(&id) {
            if disk.attached {
                return Err("请先卸载虚拟磁盘后再执行删除".to_string());
            }
        }
        if delete_file && Path::new(disk_path).exists() {
            fs::remove_file(disk_path).map_err(|e| format!("删除文件失败: {e}"))?;
        }
        self.store.delete_disk_meta(disk_path);
        self.index_db.delete_disk(&id)?;
        self.refresh().await;
        (self.on_changed)();
        Ok(())
    }

    pub async fn trigger_index(&self, disk_id: &str) -> Result<(), String> {
        let disk = self
            .get_disk_by_id(disk_id)
            .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
        let root = resolve_live_root(&disk)
            .ok_or_else(|| "磁盘未挂载且未处于静默预览模式，无法扫描索引".to_string())?;
        let cfg = self.store.get();
        self.index_db
            .index_root(
                disk.id,
                disk.path,
                root,
                cfg.index_ignore_patterns,
                true,
            )
            .await?;
        self.refresh().await;
        (self.on_changed)();
        Ok(())
    }

    pub fn search_global(&self, query: &str, disk_id: Option<&str>) -> Vec<GlobalSearchResult> {
        let hits = self.index_db.search_global(query, disk_id, 250);
        let disks = self.disks.read().unwrap();
        let disk_map: HashMap<&str, &DiskEntry> = disks.iter().map(|d| (d.id.as_str(), d)).collect();

        hits.into_iter()
            .map(|h| {
                let disk = disk_map.get(h.disk_id.as_str()).copied();
                let fallback_name = Path::new(&h.disk_id)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&h.disk_id)
                    .to_string();
                GlobalSearchResult {
                    disk_id: h.disk_id.clone(),
                    disk_name: disk.map(|d| d.name.clone()).unwrap_or(fallback_name),
                    disk_path: disk.map(|d| d.path.clone()).unwrap_or(h.disk_id),
                    format: disk
                        .map(|d| d.format.clone())
                        .unwrap_or_else(|| "vhdx".to_string()),
                    attached: disk.map(|d| d.attached).unwrap_or(false),
                    drive_letter: disk.and_then(|d| d.primary_drive_letter.clone()),
                    rel_path: h.entry.rel_path,
                    parent_path: h.entry.parent_path,
                    name: h.entry.name,
                    is_dir: h.entry.is_dir,
                    size_bytes: h.entry.size_bytes,
                    mtime_ms: h.entry.mtime_ms,
                    ext: h.entry.ext,
                }
            })
            .collect()
    }

    fn resolve_share_root(disk: &DiskEntry) -> Option<String> {
        if let Some(ref l) = disk.primary_drive_letter {
            if !l.is_empty() {
                return Some(format!("{l}:\\"));
            }
        }
        disk.mount_paths.first().cloned()
    }

    pub(crate) fn sync_active_shares_into_cache(&self) {
        let active_map = self.share_service.get_all_active();
        let mut guard = self.disks.write().unwrap();
        for d in guard.iter_mut() {
            d.active_share = active_map.get(&d.id).cloned();
            let meta = self.store.get_disk_meta(&d.path);
            d.share_config = meta.share_config;
        }
    }

    async fn try_auto_share_disk(
        &self,
        disk: &DiskEntry,
        sc: &DiskShareConfig,
    ) -> Result<ActiveShareInfo, String> {
        let root = Self::resolve_share_root(disk)
            .ok_or_else(|| "磁盘未分配盘符或目录挂载点".to_string())?;
        let effective_ro = sc.read_only || disk.read_only || disk.format == "iso";
        self.share_service
            .start_share(
                disk.id.clone(),
                Some(disk.id.clone()),
                disk.name.clone(),
                root,
                sc.port,
                effective_ro,
                sc.username.clone(),
                sc.password.clone(),
                sc.protocols.clone(),
                true,
            )
            .await
    }

    pub async fn restore_auto_shares(&self) {
        let snapshot = self.get_cached_disks();
        let mut any_started = false;
        for d in snapshot {
            if d.attached && !d.silent_preview_active && d.active_share.is_none() {
                if let Some(ref sc) = d.share_config {
                    if sc.auto_share_on_mount && self.try_auto_share_disk(&d, sc).await.is_ok() {
                        any_started = true;
                    }
                }
            }
        }

        // Also restore saved custom local drive/folder shares marked with autoStart
        let custom_shares = self.store.get().custom_shares;
        for item in custom_shares {
            if !item.auto_start || self.share_service.get_active_share(&item.id).is_some() {
                continue;
            }
            if !Path::new(&item.root_path).exists() {
                continue;
            }
            let started = self
                .share_service
                .start_share(
                    item.id,
                    None,
                    item.name,
                    item.root_path,
                    item.port,
                    item.read_only,
                    item.username,
                    item.password,
                    item.protocols,
                    true,
                )
                .await
                .is_ok();
            if started {
                any_started = true;
            }
        }

        if any_started {
            self.sync_active_shares_into_cache();
        }
    }

    pub async fn start_share(&self, options: StartShareOptions) -> Result<ActiveShareInfo, String> {
        // Case 1: Linked to a managed virtual disk
        if let Some(ref disk_id) = options.disk_id {
            if !disk_id.trim().is_empty() {
                let disk = self
                    .get_disk_by_id(disk_id)
                    .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
                if !disk.attached || disk.silent_preview_active {
                    return Err("请先正式挂载该虚拟磁盘后再开启网络共享".to_string());
                }
                let root = Self::resolve_share_root(&disk)
                    .ok_or_else(|| "磁盘当前没有可用的盘符或挂载目录，无法开启共享".to_string())?;

                let effective_ro = options.read_only || disk.read_only || disk.format == "iso";
                let display_name = options
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&disk.name)
                    .to_string();

                let info = self
                    .share_service
                    .start_share(
                        disk.id.clone(),
                        Some(disk.id.clone()),
                        display_name,
                        root,
                        options.port,
                        effective_ro,
                        options.username.clone(),
                        options.password.clone(),
                        options.protocols.clone(),
                        false,
                    )
                    .await?;

                let mut persisted_protocols = info.protocols.clone();
                if persisted_protocols.smb_name.is_none() {
                    let prev_sc = disk.share_config.as_ref();
                    persisted_protocols.smb_username = options
                        .protocols
                        .smb_username
                        .or_else(|| prev_sc.and_then(|c| c.protocols.smb_username.clone()));
                    persisted_protocols.smb_password = options
                        .protocols
                        .smb_password
                        .or_else(|| prev_sc.and_then(|c| c.protocols.smb_password.clone()));
                }
                let saved_cfg = DiskShareConfig {
                    protocols: persisted_protocols,
                    port: info.port,
                    read_only: effective_ro,
                    username: info.username.clone(),
                    password: options.password,
                    auto_share_on_mount: options.auto_share_on_mount,
                };
                self.store.update_disk_meta(
                    &disk.path,
                    DiskMetadataPatch {
                        share_config: Some(saved_cfg),
                        ..Default::default()
                    },
                );
                if let (Some(ref smb_user), Some(ref smb_pwd)) = (
                    &info.protocols.smb_username,
                    &info.protocols.smb_password,
                ) {
                    self.sync_saved_smb_password(smb_user, smb_pwd);
                }
                self.sync_active_shares_into_cache();
                (self.on_changed)();
                return Ok(info);
            }
        }

        // Case 2: Arbitrary local drive (e.g. C:\, D:\, USB drive) or folder
        let raw_root = options
            .root_path
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if raw_root.is_empty() {
            return Err("请选择要共享的盘符或文件夹".to_string());
        }
        let clean_root = crate::transfer_service::clean_win_path(raw_root);
        let root_path_obj = Path::new(&clean_root);
        if !root_path_obj.exists() || !root_path_obj.is_dir() {
            return Err(format!("共享路径不存在或不是目录: {clean_root}"));
        }

        let share_id = normalize_disk_id(&clean_root);
        let default_name = root_path_obj
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| clean_root.clone());
        let display_name = options
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or(default_name);

        let info = self
            .share_service
            .start_share(
                share_id.clone(),
                None,
                display_name.clone(),
                clean_root.clone(),
                options.port,
                options.read_only,
                options.username.clone(),
                options.password.clone(),
                options.protocols.clone(),
                false,
            )
            .await?;

        let mut persisted_protocols = info.protocols.clone();
        if persisted_protocols.smb_name.is_none() {
            let existing_custom = self
                .store
                .get()
                .custom_shares
                .into_iter()
                .find(|s| s.id == share_id);
            persisted_protocols.smb_username = options.protocols.smb_username.or_else(|| {
                existing_custom
                    .as_ref()
                    .and_then(|c| c.protocols.smb_username.clone())
            });
            persisted_protocols.smb_password = options.protocols.smb_password.or_else(|| {
                existing_custom
                    .as_ref()
                    .and_then(|c| c.protocols.smb_password.clone())
            });
        }
        self.store.upsert_custom_share(SavedPathShare {
            protocols: persisted_protocols,
            id: share_id,
            name: display_name,
            root_path: clean_root,
            port: info.port,
            read_only: options.read_only,
            username: info.username.clone(),
            password: options.password,
            auto_start: options.auto_share_on_mount,
        });
        if let (Some(ref smb_user), Some(ref smb_pwd)) = (
            &info.protocols.smb_username,
            &info.protocols.smb_password,
        ) {
            self.sync_saved_smb_password(smb_user, smb_pwd);
        }
        self.sync_active_shares_into_cache();
        (self.on_changed)();
        Ok(info)
    }

    fn sync_saved_smb_password(&self, smb_user: &str, smb_pwd: &str) {
        let cfg = self.store.get();
        for (disk_path, meta) in cfg.disk_meta {
            if let Some(mut sc) = meta.share_config {
                if sc
                    .protocols
                    .smb_username
                    .as_deref()
                    .is_some_and(|u| u.eq_ignore_ascii_case(smb_user))
                    && sc.protocols.smb_password.as_deref() != Some(smb_pwd)
                {
                    sc.protocols.smb_password = Some(smb_pwd.to_string());
                    self.store.update_disk_meta(
                        &disk_path,
                        DiskMetadataPatch {
                            share_config: Some(sc),
                            ..Default::default()
                        },
                    );
                }
            }
        }
        for mut item in cfg.custom_shares {
            if item
                .protocols
                .smb_username
                .as_deref()
                .is_some_and(|u| u.eq_ignore_ascii_case(smb_user))
                && item.protocols.smb_password.as_deref() != Some(smb_pwd)
            {
                item.protocols.smb_password = Some(smb_pwd.to_string());
                self.store.upsert_custom_share(item);
            }
        }
    }

    pub async fn stop_share(&self, share_id: &str) -> Result<(), String> {
        self.share_service.stop_share(share_id).await?;
        self.sync_active_shares_into_cache();
        (self.on_changed)();
        Ok(())
    }

    pub async fn remove_saved_share(&self, share_id: &str) -> Result<(), String> {
        self.share_service.stop_share(share_id).await?;
        self.store.remove_custom_share(share_id);
        self.sync_active_shares_into_cache();
        (self.on_changed)();
        Ok(())
    }
}
