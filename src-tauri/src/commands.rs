use crate::disk_manager::DiskManager;
use crate::helper_client::HelperClient;
use crate::index_db::IndexDatabase;
use crate::models::{
    ActiveShareInfo, AppConfig, AppConfigPatch, AppSnapshot, BrowseResult, ConvertDiskOptions,
    CreateDiskOptions, DiskEntry, DiskMetadataPatch, FilePreviewContent, GlobalSearchResult,
    HelperStatus, LocalDriveInfo, MountDiskOptions, OptimizeDiskOptions, OptimizeDiskResult,
    RenameDiskOptions, ResizeDiskOptions, StartShareOptions, TransferOptions, TransferProgress,
};
use crate::paths::{get_data_dir, get_default_create_dir};
use crate::preview_service::{resolve_live_root, PreviewService};
use crate::share_service::ShareService;
use crate::store::ConfigStore;
use crate::transfer_service::TransferService;
use crate::tray::{resolve_locale, show_main_window, update_tray, TrayActionMap};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, Theme};

pub struct AppState {
    pub store: Arc<ConfigStore>,
    pub helper: Arc<HelperClient>,
    pub index_db: Arc<IndexDatabase>,
    pub disk_manager: Arc<DiskManager>,
    pub preview_service: Arc<PreviewService>,
    pub transfer_service: Arc<TransferService>,
    pub share_service: Arc<ShareService>,
    pub tray_actions: Arc<TrayActionMap>,
    pub is_quitting: Arc<AtomicBool>,
    pub start_minimized: bool,
}

impl AppState {
    pub fn build_snapshot_fast(&self) -> AppSnapshot {
        AppSnapshot {
            disks: self.disk_manager.get_cached_disks(),
            config: self.store.get(),
            helper: self.helper.get_cached_status(),
            available_drive_letters: self.disk_manager.get_available_drive_letters(),
            data_dir: get_data_dir().to_string_lossy().to_string(),
            default_create_dir: get_default_create_dir(),
            active_index_jobs: self.index_db.get_active_jobs(),
            active_shares: self.share_service.get_all_active_list(),
        }
    }

    pub fn broadcast_snapshot(&self, app: &AppHandle) -> AppSnapshot {
        let snap = self.build_snapshot_fast();
        let locale = resolve_locale(&snap.config.language);
        update_tray(app, &snap.disks, locale, &self.tray_actions);
        let _ = app.emit("event:snapshot", &snap);
        snap
    }

    pub async fn quit_app(&self, app: &AppHandle) {
        if self
            .is_quitting
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        self.share_service.stop_all().await;
        self.transfer_service.cancel();
        self.disk_manager.stop_all_silent_previews().await;
        self.disk_manager.dispose_watchers();
        self.index_db.close_all_jobs();
        app.exit(0);
    }
}

pub fn apply_window_theme(app: &AppHandle, theme: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let t = match theme {
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => None, // follow system
        };
        let _ = win.set_theme(t);
    }
}

pub fn apply_login_item(start_with_windows: bool) {
    if cfg!(debug_assertions) {
        return;
    }
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(run_key) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        KEY_SET_VALUE,
    ) else {
        return;
    };

    if start_with_windows {
        if let Ok(exe) = std::env::current_exe() {
            let val = format!("\"{}\" --minimized", exe.to_string_lossy());
            let _ = run_key.set_value("WocowVirtualDisk", &val);
        }
    } else {
        let _ = run_key.delete_value("WocowVirtualDisk");
    }
}

pub fn open_path_in_shell(target_path: &str) -> Result<(), String> {
    if target_path.is_empty() {
        return Ok(());
    }
    Command::new("explorer.exe")
        .arg(target_path)
        .spawn()
        .map_err(|e| format!("无法打开路径: {e}"))?;
    Ok(())
}

pub fn reveal_in_explorer(target_path: &str) -> Result<(), String> {
    if target_path.is_empty() {
        return Ok(());
    }
    let escaped = target_path.replace('"', "");
    Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{escaped}\""))
        .spawn()
        .map_err(|e| format!("无法在资源管理器中定位文件: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn app_get_snapshot(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<AppSnapshot, String> {
    let snap = state.build_snapshot_fast();
    let locale = resolve_locale(&snap.config.language);
    update_tray(&app, &snap.disks, locale, &state.tray_actions);
    Ok(snap)
}

#[tauri::command]
pub async fn app_refresh(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<AppSnapshot, String> {
    let (_, _) = tokio::join!(state.disk_manager.refresh(), state.helper.get_status());
    Ok(state.broadcast_snapshot(&app))
}

#[tauri::command]
pub async fn disk_mount(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: MountDiskOptions,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.mount_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_dismount(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    disk_path: String,
) -> Result<(), String> {
    state.disk_manager.dismount_disk(&disk_path).await?;
    state.broadcast_snapshot(&app);
    Ok(())
}

#[tauri::command]
pub async fn disk_create(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: CreateDiskOptions,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.create_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_cancel_create(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.disk_manager.cancel_create_disk();
    Ok(())
}

#[tauri::command]
pub async fn disk_optimize(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: OptimizeDiskOptions,
) -> Result<OptimizeDiskResult, String> {
    let res = state.disk_manager.optimize_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_resize(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: ResizeDiskOptions,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.resize_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_convert(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: ConvertDiskOptions,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.convert_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_rename(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: RenameDiskOptions,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.rename_disk(options).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn disk_delete(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    disk_path: String,
    delete_file: bool,
) -> Result<(), String> {
    state
        .disk_manager
        .delete_disk(&disk_path, delete_file)
        .await?;
    state.broadcast_snapshot(&app);
    Ok(())
}

#[tauri::command]
pub async fn config_update_disk_meta(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    disk_path: String,
    patch: DiskMetadataPatch,
) -> Result<AppSnapshot, String> {
    state.store.update_disk_meta(&disk_path, patch);
    state.disk_manager.refresh().await;
    Ok(state.broadcast_snapshot(&app))
}

#[tauri::command]
pub async fn config_patch(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    patch: AppConfigPatch,
) -> Result<AppSnapshot, String> {
    let had_theme = patch.theme.is_some();
    let had_login = patch.start_with_windows.is_some();
    let had_watch = patch.watch_dirs.is_some();

    let updated: AppConfig = state.store.patch_config(patch);
    if had_theme {
        apply_window_theme(&app, &updated.theme);
    }
    if had_login {
        apply_login_item(updated.start_with_windows);
    }
    if had_watch {
        state
            .disk_manager
            .setup_watchers(tokio::runtime::Handle::current());
        state.disk_manager.refresh().await;
    }
    Ok(state.broadcast_snapshot(&app))
}

#[tauri::command]
pub async fn config_add_watch_dir(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    dir_path: Option<String>,
) -> Result<Option<AppSnapshot>, String> {
    let target = match dir_path {
        Some(p) if !p.trim().is_empty() => p,
        _ => {
            let picked = tokio::task::spawn_blocking(|| {
                rfd::FileDialog::new()
                    .set_title("选择要自动扫描的虚拟磁盘目录")
                    .pick_folder()
            })
            .await
            .map_err(|e| e.to_string())?;
            match picked {
                Some(p) => p.to_string_lossy().to_string(),
                None => return Ok(None),
            }
        }
    };

    state.store.add_watch_dir(&target);
    state
        .disk_manager
        .setup_watchers(tokio::runtime::Handle::current());
    state.disk_manager.refresh().await;
    Ok(Some(state.broadcast_snapshot(&app)))
}

#[tauri::command]
pub async fn config_remove_watch_dir(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    dir_path: String,
) -> Result<AppSnapshot, String> {
    state.store.remove_watch_dir(&dir_path);
    state
        .disk_manager
        .setup_watchers(tokio::runtime::Handle::current());
    state.disk_manager.refresh().await;
    Ok(state.broadcast_snapshot(&app))
}

#[tauri::command]
pub async fn config_add_manual_disk(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_path: Option<String>,
) -> Result<Option<AppSnapshot>, String> {
    let target = match file_path {
        Some(p) if !p.trim().is_empty() => p,
        _ => {
            let picked = tokio::task::spawn_blocking(|| {
                rfd::FileDialog::new()
                    .set_title("添加外部虚拟磁盘镜像")
                    .add_filter("虚拟磁盘镜像", &["vhdx", "vhd", "iso"])
                    .pick_file()
            })
            .await
            .map_err(|e| e.to_string())?;
            match picked {
                Some(p) => p.to_string_lossy().to_string(),
                None => return Ok(None),
            }
        }
    };

    state.store.add_manual_path(&target);
    state.disk_manager.refresh().await;
    Ok(Some(state.broadcast_snapshot(&app)))
}

#[tauri::command]
pub async fn config_remove_manual_disk(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_path: String,
) -> Result<AppSnapshot, String> {
    state.store.remove_manual_path(&file_path);
    state.disk_manager.refresh().await;
    Ok(state.broadcast_snapshot(&app))
}

#[tauri::command]
pub async fn index_start(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
) -> Result<(), String> {
    let mgr = state.disk_manager.clone();
    tokio::spawn(async move {
        let _ = mgr.trigger_index(&disk_id).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn index_cancel(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
) -> Result<(), String> {
    state.index_db.cancel_indexing(&disk_id);
    Ok(())
}

#[tauri::command]
pub async fn preview_start_silent(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    disk_path: String,
) -> Result<DiskEntry, String> {
    let res = state.disk_manager.start_silent_preview(&disk_path).await?;
    state.broadcast_snapshot(&app);
    Ok(res)
}

#[tauri::command]
pub async fn preview_stop_silent(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    disk_path: String,
) -> Result<(), String> {
    state.disk_manager.stop_silent_preview(&disk_path).await?;
    state.broadcast_snapshot(&app);
    Ok(())
}

#[tauri::command]
pub async fn preview_browse(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
    rel_path: String,
    mode: String,
) -> Result<BrowseResult, String> {
    let disk = state
        .disk_manager
        .get_disk_by_id(&disk_id)
        .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
    state.preview_service.browse(&disk, &rel_path, &mode).await
}

#[tauri::command]
pub async fn preview_read_file(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
    rel_path: String,
) -> Result<FilePreviewContent, String> {
    let disk = state
        .disk_manager
        .get_disk_by_id(&disk_id)
        .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
    state
        .preview_service
        .read_file_preview(&disk, &rel_path)
        .await
}

#[tauri::command]
pub async fn preview_search_global(
    state: State<'_, Arc<AppState>>,
    query: String,
    disk_id: Option<String>,
) -> Result<Vec<GlobalSearchResult>, String> {
    Ok(state
        .disk_manager
        .search_global(&query, disk_id.as_deref()))
}

#[tauri::command]
pub async fn preview_copy_out(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
    rel_path: String,
    is_dir: bool,
) -> Result<Option<String>, String> {
    let disk = state
        .disk_manager
        .get_disk_by_id(&disk_id)
        .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
    let base_name = Path::new(&rel_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&rel_path)
        .to_string();

    let dest = if is_dir {
        let title = format!("选择文件夹「{base_name}」的拷出目标目录");
        let picked = tokio::task::spawn_blocking(move || {
            rfd::FileDialog::new().set_title(&title).pick_folder()
        })
        .await
        .map_err(|e| e.to_string())?;
        match picked {
            Some(dir) => dir.join(&base_name).to_string_lossy().to_string(),
            None => return Ok(None),
        }
    } else {
        let title = format!("拷出文件「{base_name}」");
        let fname = base_name.clone();
        let saved = tokio::task::spawn_blocking(move || {
            rfd::FileDialog::new()
                .set_title(&title)
                .set_file_name(&fname)
                .save_file()
        })
        .await
        .map_err(|e| e.to_string())?;
        match saved {
            Some(p) => p.to_string_lossy().to_string(),
            None => return Ok(None),
        }
    };

    let out = state
        .preview_service
        .copy_out(&disk, &rel_path, &dest)
        .await?;
    Ok(Some(out))
}

#[tauri::command]
pub async fn preview_open_native(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
    rel_path: String,
) -> Result<(), String> {
    let disk = state
        .disk_manager
        .get_disk_by_id(&disk_id)
        .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
    let root = resolve_live_root(&disk);
    let Some(root) = root else {
        return Err("静默只读预览模式下无法直接用外部程序打开，请使用「一键拷出」或正式挂载磁盘".to_string());
    };
    if root.starts_with(r"\\?\Volume") {
        return Err("静默只读预览模式下无法直接用外部程序打开，请使用「一键拷出」或正式挂载磁盘".to_string());
    }
    let full = PathBuf::from(&root).join(&rel_path);
    open_path_in_shell(&full.to_string_lossy())
}

#[tauri::command]
pub async fn disk_open_explorer(
    state: State<'_, Arc<AppState>>,
    disk_id: String,
    target_path: Option<String>,
) -> Result<(), String> {
    let disk = state
        .disk_manager
        .get_disk_by_id(&disk_id)
        .ok_or_else(|| "未找到虚拟磁盘".to_string())?;
    let target = target_path
        .filter(|s| !s.is_empty())
        .or_else(|| disk.primary_drive_letter.as_ref().map(|l| format!("{l}:\\")))
        .or_else(|| disk.mount_paths.first().cloned())
        .ok_or_else(|| "磁盘当前没有已分配的盘符或文件夹挂载点".to_string())?;
    open_path_in_shell(&target)
}

#[tauri::command]
pub async fn disk_reveal_image(disk_path: String) -> Result<(), String> {
    reveal_in_explorer(&disk_path)
}

#[tauri::command]
pub async fn helper_status(state: State<'_, Arc<AppState>>) -> Result<HelperStatus, String> {
    Ok(state.helper.get_status().await)
}

#[tauri::command]
pub async fn helper_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<HelperStatus, String> {
    let status = state.helper.install_or_repair_helper().await?;
    state.disk_manager.refresh().await;
    state.broadcast_snapshot(&app);
    Ok(status)
}

#[tauri::command]
pub async fn helper_uninstall(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<HelperStatus, String> {
    let status = state.helper.uninstall_helper().await?;
    state.broadcast_snapshot(&app);
    Ok(status)
}

#[tauri::command]
pub async fn dialog_pick_directory(
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let title = title.unwrap_or_else(|| "选择目录".to_string());
    let picked = tokio::task::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new().set_title(&title);
        if let Some(def) = default_path {
            let cleaned = def.trim().replace('/', "\\");
            if !cleaned.is_empty() {
                let p = PathBuf::from(&cleaned);
                if p.exists() {
                    dlg = dlg.set_directory(&p);
                } else if let Some(parent) = p.parent() {
                    if parent.exists() {
                        dlg = dlg.set_directory(parent);
                    }
                }
            }
        }
        dlg.pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(picked.map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn dialog_pick_save_disk_path(
    default_name: String,
    format: String,
) -> Result<Option<String>, String> {
    let saved = tokio::task::spawn_blocking(move || {
        let upper = format.to_uppercase();
        rfd::FileDialog::new()
            .set_title("选择目标虚拟磁盘路径")
            .set_file_name(&default_name)
            .add_filter(&upper, &[&format])
            .save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(saved.map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn app_open_data_dir() -> Result<(), String> {
    open_path_in_shell(&get_data_dir().to_string_lossy())
}

#[tauri::command]
pub async fn app_open_path(target_path: String) -> Result<(), String> {
    open_path_in_shell(&target_path)
}

#[tauri::command]
pub async fn app_list_local_drives() -> Result<Vec<LocalDriveInfo>, String> {
    let mut drives = Vec::new();
    for code in b'A'..=b'Z' {
        let letter = (code as char).to_string();
        let root = format!("{letter}:\\");
        if Path::new(&root).exists() {
            drives.push(LocalDriveInfo { letter, path: root });
        }
    }
    Ok(drives)
}

#[tauri::command]
pub async fn app_resolve_close(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    action: String,
    remember: bool,
) -> Result<(), String> {
    if remember {
        state.store.patch_config(AppConfigPatch {
            close_behavior: Some(action.clone()),
            minimize_to_tray: Some(action == "tray"),
            ..Default::default()
        });
        state.broadcast_snapshot(&app);
    }
    if action == "tray" {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
        }
    } else {
        state.quit_app(&app).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn app_show_ready(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    if !state.start_minimized {
        show_main_window(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn transfer_start(
    state: State<'_, Arc<AppState>>,
    options: TransferOptions,
) -> Result<String, String> {
    state.transfer_service.start(options).await
}

#[tauri::command]
pub async fn transfer_cancel(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.transfer_service.cancel();
    Ok(())
}

#[tauri::command]
pub async fn transfer_get_progress(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<TransferProgress>, String> {
    Ok(state.transfer_service.get_progress())
}

#[tauri::command]
pub async fn share_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    options: StartShareOptions,
) -> Result<ActiveShareInfo, String> {
    let result = state.disk_manager.start_share(options).await;
    if result.is_err() { state.disk_manager.sync_active_shares_into_cache(); }
    state.broadcast_snapshot(&app);
    result
}

#[tauri::command]
pub async fn share_stop(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    share_id: String,
) -> Result<(), String> {
    state.disk_manager.stop_share(&share_id).await?;
    state.broadcast_snapshot(&app);
    Ok(())
}

#[tauri::command]
pub async fn share_remove_saved(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    share_id: String,
) -> Result<(), String> {
    state.disk_manager.remove_saved_share(&share_id).await?;
    state.broadcast_snapshot(&app);
    Ok(())
}
