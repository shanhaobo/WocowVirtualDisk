use std::fs;
use std::path::PathBuf;

/// Embedded native C# virtual disk helper binary (~60 KB), materialized to `data/helper/` on demand.
pub const EMBEDDED_HELPER_EXE: &[u8] = include_bytes!("../../resources/WocowDiskHelper.exe");

/// Base directory for portable data:
/// - In release/packaged mode: the directory containing the running `.exe`
/// - In debug/dev mode (`target/debug`): workspace root (current working directory or parent of `src-tauri`)
pub fn get_portable_base_dir() -> PathBuf {
    if cfg!(debug_assertions) {
        if let Ok(cwd) = std::env::current_dir() {
            if cwd.file_name().and_then(|n| n.to_str()) == Some("src-tauri") {
                if let Some(parent) = cwd.parent() {
                    return parent.to_path_buf();
                }
            }
            return cwd;
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

pub fn get_data_dir() -> PathBuf {
    let dir = get_portable_base_dir().join("data");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn get_helper_dir() -> PathBuf {
    let dir = get_data_dir().join("helper");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn get_config_path() -> PathBuf {
    get_data_dir().join("config.json")
}

pub fn get_index_db_path() -> PathBuf {
    get_data_dir().join("index.sqlite")
}

pub fn get_default_create_dir() -> String {
    let docs = dirs::document_dir().unwrap_or_else(get_portable_base_dir);
    docs.join("VirtualDisks").to_string_lossy().to_string()
}

/// Ensures `data/helper/WocowDiskHelper.exe` exists and matches the embedded binary.
/// If the file is locked because the background service is currently running, keeps the existing one.
pub fn ensure_helper_binary(helper_dir: &PathBuf) -> PathBuf {
    let _ = fs::create_dir_all(helper_dir);
    let dst = helper_dir.join("WocowDiskHelper.exe");

    let need_write = match fs::read(&dst) {
        Ok(existing) => existing.len() != EMBEDDED_HELPER_EXE.len() || existing != EMBEDDED_HELPER_EXE,
        Err(_) => true,
    };

    if need_write {
        let _ = fs::write(&dst, EMBEDDED_HELPER_EXE);
    }

    dst
}
