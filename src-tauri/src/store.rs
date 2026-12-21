use crate::models::{
    normalize_disk_id, AppConfig, AppConfigPatch, DiskMetadata, DiskMetadataPatch, SavedPathShare,
};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use uuid::Uuid;

fn atomic_write(file_path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {e}"))?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        file_path.file_name().and_then(|s| s.to_str()).unwrap_or("config.json"),
        Uuid::new_v4()
    );
    let tmp = file_path.with_file_name(tmp_name);
    let write_res = fs::write(&tmp, content.as_bytes());
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to write temp config: {e}"));
    }
    if let Err(e) = fs::rename(&tmp, file_path) {
        // On Windows, fs::rename can fail if destination exists and is locked briefly; fallback copy+remove
        if let Err(e2) = fs::copy(&tmp, file_path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed to persist config ({e} / {e2})"));
        }
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

fn dedupe_paths(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let clean = item
            .trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        if clean.is_empty() {
            continue;
        }
        let key = clean.to_lowercase();
        if seen.insert(key) {
            out.push(clean);
        }
    }
    out
}

pub struct ConfigStore {
    config_path: PathBuf,
    config: RwLock<AppConfig>,
}

impl ConfigStore {
    pub fn new(config_path: PathBuf) -> Self {
        let cfg = Self::load(&config_path);
        Self {
            config_path,
            config: RwLock::new(cfg),
        }
    }

    fn load(config_path: &Path) -> AppConfig {
        let defaults = AppConfig::default();
        if !config_path.exists() {
            if let Ok(json) = serde_json::to_string_pretty(&defaults) {
                let _ = atomic_write(config_path, &json);
            }
            return defaults;
        }

        let raw = match fs::read_to_string(config_path) {
            Ok(s) => s.trim_start_matches('\u{FEFF}').to_string(),
            Err(_) => return defaults,
        };

        let parsed: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => return defaults,
        };

        let watch_dirs = parsed
            .get("watchDirs")
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            .map(|v| v.into_iter().filter(|s| !s.is_empty()).collect())
            .unwrap_or_else(|| defaults.watch_dirs.clone());

        let manual_paths = parsed
            .get("manualPaths")
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            .map(|v| v.into_iter().filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();

        let disk_meta = parsed
            .get("diskMeta")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let index_ignore_patterns = parsed
            .get("indexIgnorePatterns")
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            .unwrap_or_else(|| defaults.index_ignore_patterns.clone());

        let auto_index_on_mount = parsed
            .get("autoIndexOnMount")
            .and_then(|v| v.as_bool())
            .unwrap_or(defaults.auto_index_on_mount);

        let theme = match parsed.get("theme").and_then(|v| v.as_str()) {
            Some("light") => "light".to_string(),
            Some("dark") => "dark".to_string(),
            _ => "system".to_string(),
        };

        let language = match parsed.get("language").and_then(|v| v.as_str()) {
            Some(l @ ("zh-CN" | "en" | "ja" | "fr" | "es")) => l.to_string(),
            _ => "auto".to_string(),
        };

        let minimize_to_tray = parsed
            .get("minimizeToTray")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let close_behavior = match parsed.get("closeBehavior").and_then(|v| v.as_str()) {
            Some(c @ ("tray" | "exit" | "ask")) => c.to_string(),
            _ => "ask".to_string(),
        };

        let start_with_windows = parsed
            .get("startWithWindows")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let custom_shares = parsed
            .get("customShares")
            .and_then(|v| serde_json::from_value::<Vec<SavedPathShare>>(v.clone()).ok())
            .unwrap_or_default();

        AppConfig {
            watch_dirs,
            manual_paths,
            disk_meta,
            index_ignore_patterns,
            auto_index_on_mount,
            theme,
            language,
            minimize_to_tray,
            close_behavior,
            start_with_windows,
            custom_shares,
        }
    }

    fn save_locked(&self, cfg: &AppConfig) {
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = atomic_write(&self.config_path, &json);
        }
    }

    pub fn get(&self) -> AppConfig {
        self.config.read().unwrap().clone()
    }

    pub fn patch_config(&self, patch: AppConfigPatch) -> AppConfig {
        let mut cfg = self.config.write().unwrap();
        if let Some(v) = patch.watch_dirs {
            cfg.watch_dirs = dedupe_paths(v);
        }
        if let Some(v) = patch.manual_paths {
            cfg.manual_paths = dedupe_paths(v);
        }
        if let Some(v) = patch.disk_meta {
            cfg.disk_meta = v;
        }
        if let Some(v) = patch.index_ignore_patterns {
            cfg.index_ignore_patterns = v;
        }
        if let Some(v) = patch.auto_index_on_mount {
            cfg.auto_index_on_mount = v;
        }
        if let Some(v) = patch.theme {
            cfg.theme = v;
        }
        if let Some(v) = patch.language {
            cfg.language = v;
        }
        if let Some(v) = patch.minimize_to_tray {
            cfg.minimize_to_tray = v;
        }
        if let Some(v) = patch.close_behavior {
            cfg.close_behavior = v;
        }
        if let Some(v) = patch.start_with_windows {
            cfg.start_with_windows = v;
        }
        self.save_locked(&cfg);
        cfg.clone()
    }

    pub fn add_watch_dir(&self, dir_path: &str) -> AppConfig {
        let clean = dir_path
            .trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        if clean.is_empty() {
            return self.get();
        }
        let mut dirs = self.get().watch_dirs;
        dirs.push(clean);
        self.patch_config(AppConfigPatch {
            watch_dirs: Some(dirs),
            ..Default::default()
        })
    }

    pub fn remove_watch_dir(&self, dir_path: &str) -> AppConfig {
        let target = normalize_disk_id(dir_path);
        let dirs = self
            .get()
            .watch_dirs
            .into_iter()
            .filter(|d| normalize_disk_id(d) != target)
            .collect();
        self.patch_config(AppConfigPatch {
            watch_dirs: Some(dirs),
            ..Default::default()
        })
    }

    pub fn add_manual_path(&self, file_path: &str) -> AppConfig {
        let clean = file_path
            .trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        if clean.is_empty() {
            return self.get();
        }
        let mut paths = self.get().manual_paths;
        paths.push(clean);
        self.patch_config(AppConfigPatch {
            manual_paths: Some(paths),
            ..Default::default()
        })
    }

    pub fn remove_manual_path(&self, file_path: &str) -> AppConfig {
        let target = normalize_disk_id(file_path);
        let paths = self
            .get()
            .manual_paths
            .into_iter()
            .filter(|p| normalize_disk_id(p) != target)
            .collect();
        self.patch_config(AppConfigPatch {
            manual_paths: Some(paths),
            ..Default::default()
        })
    }

    pub fn get_disk_meta(&self, file_path: &str) -> DiskMetadata {
        let key = normalize_disk_id(file_path);
        self.config
            .read()
            .unwrap()
            .disk_meta
            .get(&key)
            .cloned()
            .unwrap_or_default()
    }

    pub fn update_disk_meta(&self, file_path: &str, patch: DiskMetadataPatch) -> DiskMetadata {
        let key = normalize_disk_id(file_path);
        let mut cfg = self.config.write().unwrap();
        let mut merged = cfg.disk_meta.get(&key).cloned().unwrap_or_default();

        if let Some(letter) = patch.preferred_drive_letter {
            if letter.is_empty() {
                merged.preferred_drive_letter = None;
            } else {
                merged.preferred_drive_letter = Some(letter);
            }
        }
        if let Some(mp) = patch.preferred_mount_path {
            if mp.is_empty() {
                merged.preferred_mount_path = None;
            } else {
                merged.preferred_mount_path = Some(mp);
            }
        }
        if let Some(auto) = patch.auto_mount_on_boot {
            merged.auto_mount_on_boot = Some(auto);
        }
        if let Some(tags) = patch.tags {
            merged.tags = Some(tags);
        }
        if let Some(notes) = patch.notes {
            merged.notes = Some(notes);
        }
        if let Some(share_cfg) = patch.share_config {
            merged.share_config = Some(share_cfg);
        }

        cfg.disk_meta.insert(key, merged.clone());
        self.save_locked(&cfg);
        merged
    }

    pub fn rename_disk_meta(&self, old_path: &str, new_path: &str) {
        let old_key = normalize_disk_id(old_path);
        let new_key = normalize_disk_id(new_path);
        let mut cfg = self.config.write().unwrap();
        if let Some(meta) = cfg.disk_meta.remove(&old_key) {
            cfg.disk_meta.insert(new_key, meta);
        }
        for p in &mut cfg.manual_paths {
            if normalize_disk_id(p) == old_key {
                *p = new_path.to_string();
            }
        }
        self.save_locked(&cfg);
    }

    pub fn delete_disk_meta(&self, file_path: &str) {
        let key = normalize_disk_id(file_path);
        let mut cfg = self.config.write().unwrap();
        cfg.disk_meta.remove(&key);
        cfg.manual_paths.retain(|p| normalize_disk_id(p) != key);
        self.save_locked(&cfg);
    }

    pub fn upsert_custom_share(&self, item: SavedPathShare) {
        let mut cfg = self.config.write().unwrap();
        if let Some(existing) = cfg.custom_shares.iter_mut().find(|s| s.id == item.id) {
            *existing = item;
        } else {
            cfg.custom_shares.push(item);
        }
        self.save_locked(&cfg);
    }

    pub fn remove_custom_share(&self, share_id: &str) {
        let key = normalize_disk_id(share_id);
        let mut cfg = self.config.write().unwrap();
        cfg.custom_shares
            .retain(|s| s.id != share_id && normalize_disk_id(&s.id) != key);
        self.save_locked(&cfg);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_store_persists_watch_dirs_and_disk_meta_atomically() {
        let dir = std::env::temp_dir().join(format!("wvd-cfg-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.json");

        let store = ConfigStore::new(cfg_path.clone());
        store.add_watch_dir(r"D:\VirtualDisks");
        store.update_disk_meta(
            r"D:\VirtualDisks\demo.vhdx",
            DiskMetadataPatch {
                preferred_drive_letter: Some("V".to_string()),
                auto_mount_on_boot: Some(true),
                tags: Some(vec!["工作".to_string()]),
                notes: Some("测试备注".to_string()),
                preferred_mount_path: None,
                share_config: None,
            },
        );

        let reloaded = ConfigStore::new(cfg_path);
        assert!(reloaded.get().watch_dirs.contains(&r"D:\VirtualDisks".to_string()));
        let meta = reloaded.get_disk_meta("d:/virtualdisks/demo.vhdx");
        assert_eq!(meta.preferred_drive_letter.as_deref(), Some("V"));
        assert_eq!(meta.auto_mount_on_boot, Some(true));
        assert_eq!(meta.tags, Some(vec!["工作".to_string()]));

        reloaded.rename_disk_meta(r"D:\VirtualDisks\demo.vhdx", r"D:\VirtualDisks\demo2.vhdx");
        assert_eq!(
            reloaded.get_disk_meta(r"D:\VirtualDisks\demo2.vhdx").preferred_drive_letter.as_deref(),
            Some("V")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
