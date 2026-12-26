use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const DEFAULT_IGNORE_PATTERNS: &[&str] = &[
    "$RECYCLE.BIN",
    "System Volume Information",
    ".git",
    "node_modules",
    "__pycache__",
];

pub fn normalize_disk_id(file_path: &str) -> String {
    file_path
        .trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub fn normalize_rel_path(p: &str) -> String {
    p.trim()
        .replace('/', "\\")
        .trim_start_matches('\\')
        .trim_end_matches('\\')
        .to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition_number: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_letter: Option<String>,
    #[serde(default)]
    pub mount_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guid_path: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub file_system: String,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub free_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShareProtocols {
    #[serde(default = "default_true")]
    pub webdav: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smb_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smb_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smb_password: Option<String>,
}

impl Default for ShareProtocols {
    fn default() -> Self {
        Self {
            webdav: true,
            smb_name: None,
            smb_username: None,
            smb_password: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskShareConfig {
    #[serde(flatten)]
    pub protocols: ShareProtocols,
    #[serde(default = "default_share_port")]
    pub port: u16,
    #[serde(default = "default_true")]
    pub read_only: bool,
    #[serde(default = "default_share_user")]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub auto_share_on_mount: bool,
}

fn default_share_port() -> u16 {
    18080
}
fn default_true() -> bool {
    true
}
fn default_share_user() -> String {
    "wocow".to_string()
}

impl Default for DiskShareConfig {
    fn default() -> Self {
        Self {
            protocols: ShareProtocols::default(),
            port: 18080,
            read_only: true,
            username: "wocow".to_string(),
            password: String::new(),
            auto_share_on_mount: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPathShare {
    #[serde(flatten)]
    pub protocols: ShareProtocols,
    pub id: String,
    pub name: String,
    pub root_path: String,
    #[serde(default = "default_share_port")]
    pub port: u16,
    #[serde(default = "default_true")]
    pub read_only: bool,
    #[serde(default = "default_share_user")]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveShareInfo {
    #[serde(flatten)]
    pub protocols: ShareProtocols,
    pub id: String,
    pub name: String,
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_id: Option<String>,
    pub port: u16,
    pub read_only: bool,
    pub auth_enabled: bool,
    pub username: String,
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smb_account: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartShareOptions {
    #[serde(flatten)]
    pub protocols: ShareProtocols,
    #[serde(default)]
    pub disk_id: Option<String>,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    pub port: u16,
    pub read_only: bool,
    pub username: String,
    pub password: String,
    pub auto_share_on_mount: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_drive_letter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_mount_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mount_on_boot: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_config: Option<DiskShareConfig>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetadataPatch {
    pub preferred_drive_letter: Option<String>,
    pub preferred_mount_path: Option<String>,
    pub auto_mount_on_boot: Option<bool>,
    pub tags: Option<Vec<String>>,
    pub notes: Option<String>,
    pub share_config: Option<DiskShareConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSummary {
    pub disk_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_indexed_at: Option<String>,
    pub file_count: u64,
    pub dir_count: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub disk_id: String,
    pub disk_path: String,
    pub status: String, // "running" | "completed" | "cancelled" | "error"
    pub scanned_files: u64,
    pub scanned_dirs: u64,
    pub scanned_bytes: u64,
    pub current_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskEntry {
    pub id: String,
    pub path: String,
    pub name: String,
    pub directory: String,
    pub format: String, // "vhdx" | "vhd" | "iso"
    pub source: String, // "watched" | "manual" | "attached"
    pub exists: bool,
    pub host_file_size_bytes: u64,
    pub logical_size_bytes: u64,
    pub vhd_type: String, // "Dynamic" | "Fixed" | "Differencing" | "ISO" | "Unknown"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_path: Option<String>,
    pub attached: bool,
    pub is_offline: bool,
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_number: Option<i64>,
    pub volumes: Vec<VolumeInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_drive_letter: Option<String>,
    pub mount_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_drive_letter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_mount_path: Option<String>,
    pub auto_mount_on_boot: bool,
    pub tags: Vec<String>,
    pub notes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_summary: Option<IndexSummary>,
    pub silent_preview_active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silent_preview_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_config: Option<DiskShareConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_share: Option<ActiveShareInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_modified_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub watch_dirs: Vec<String>,
    pub manual_paths: Vec<String>,
    pub disk_meta: HashMap<String, DiskMetadata>,
    pub index_ignore_patterns: Vec<String>,
    pub auto_index_on_mount: bool,
    pub theme: String,          // "system" | "light" | "dark"
    pub language: String,       // "auto" | "zh-CN" | "en" | "ja" | "fr" | "es"
    pub minimize_to_tray: bool,
    pub close_behavior: String, // "ask" | "tray" | "exit"
    pub start_with_windows: bool,
    #[serde(default)]
    pub custom_shares: Vec<SavedPathShare>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            watch_dirs: Vec::new(),
            manual_paths: Vec::new(),
            disk_meta: HashMap::new(),
            index_ignore_patterns: DEFAULT_IGNORE_PATTERNS.iter().map(|s| s.to_string()).collect(),
            auto_index_on_mount: true,
            theme: "system".to_string(),
            language: "auto".to_string(),
            minimize_to_tray: true,
            close_behavior: "ask".to_string(),
            start_with_windows: false,
            custom_shares: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfigPatch {
    pub watch_dirs: Option<Vec<String>>,
    pub manual_paths: Option<Vec<String>>,
    pub disk_meta: Option<HashMap<String, DiskMetadata>>,
    pub index_ignore_patterns: Option<Vec<String>>,
    pub auto_index_on_mount: Option<bool>,
    pub theme: Option<String>,
    pub language: Option<String>,
    pub minimize_to_tray: Option<bool>,
    pub close_behavior: Option<String>,
    pub start_with_windows: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperStatus {
    pub installed: bool,
    pub running: bool,
    pub mode: String, // "service" | "uac-fallback"
    pub task_name: String,
    pub helper_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registered_helper_dir: Option<String>,
    pub path_mismatch: bool,
    pub pipe_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDiskOptions {
    pub name: String,
    pub directory: String,
    #[serde(rename = "sizeGB")]
    pub size_gb: f64,
    pub format: String,         // "vhdx" | "vhd"
    pub vhd_type: String,       // "Dynamic" | "Fixed"
    pub partition_style: String, // "GPT" | "MBR"
    pub file_system: String,    // "NTFS" | "ReFS" | "exFAT"
    pub volume_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_letter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_drive_letter: Option<bool>,
    pub mount_after_create: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDiskProgress {
    pub phase: String,
    pub percent: f64,
    pub written_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: f64,
    pub elapsed_seconds: f64,
    pub eta_seconds: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountDiskOptions {
    pub path: String,
    #[serde(default)]
    pub drive_letter: Option<String>,
    #[serde(default)]
    pub mount_path: Option<String>,
    #[serde(default)]
    pub no_drive_letter: Option<bool>,
    #[serde(default)]
    pub read_only: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeDiskOptions {
    pub path: String,
    #[serde(rename = "newSizeGB")]
    pub new_size_gb: f64,
    pub extend_partition: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptimizeDiskOptions {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptimizeDiskResult {
    pub saved_bytes: i64,
    pub before_bytes: u64,
    pub after_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertDiskOptions {
    pub source_path: String,
    pub destination_path: String,
    pub target_format: String,
    pub target_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameDiskOptions {
    pub path: String,
    pub new_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntry {
    pub rel_path: String,
    pub parent_path: String,
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseResult {
    pub disk_id: String,
    pub mode: String, // "indexed" | "live"
    pub current_path: String,
    pub parent_total_bytes: u64,
    pub entries: Vec<BrowseEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_indexed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchResult {
    pub disk_id: String,
    pub disk_name: String,
    pub disk_path: String,
    pub format: String,
    pub attached: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_letter: Option<String>,
    pub rel_path: String,
    pub parent_path: String,
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewContent {
    pub kind: String, // "text" | "image" | "binary" | "too-large" | "unavailable"
    pub name: String,
    pub rel_path: String,
    pub size_bytes: u64,
    pub mtime_ms: i64,
    pub ext: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub can_open_native: bool,
    pub can_copy_out: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferOptions {
    pub source_path: String,
    pub destination_path: String,
    #[serde(default)]
    pub include_source_folder: Option<bool>,
    pub mode: String,   // "diff" | "copy" | "move" | "mirror"
    pub preset: String, // "small-files" | "smb-nas" | "large-hdd"
    pub threads: u32,
    pub unbuffered_io: bool,
    pub smb_compress: bool,
    pub restartable: bool,
    pub fat_time_tolerance: bool,
    pub skip_acl: bool,
    pub quiet_file_log: bool,
    pub retry_count: u32,
    pub retry_wait_sec: u32,
    #[serde(default)]
    pub exclude_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub job_id: String,
    pub status: String, // "running" | "completed" | "completed-with-errors" | "cancelled" | "error"
    pub scanning_total: bool,
    pub total_files: u64,
    pub total_bytes: u64,
    pub copied_files: u64,
    pub copied_bytes: u64,
    pub failed_files: u64,
    pub percent: Option<f64>,
    pub speed_bytes_per_sec: u64,
    pub files_per_sec: u64,
    pub elapsed_seconds: f64,
    pub eta_seconds: Option<u64>,
    pub current_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub errors: Vec<String>,
    pub command_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDriveInfo {
    pub letter: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub disks: Vec<DiskEntry>,
    pub config: AppConfig,
    pub helper: HelperStatus,
    pub available_drive_letters: Vec<String>,
    pub data_dir: String,
    pub default_create_dir: String,
    pub active_index_jobs: Vec<IndexProgress>,
    pub active_shares: Vec<ActiveShareInfo>,
}
