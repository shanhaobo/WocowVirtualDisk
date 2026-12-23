pub mod commands;
pub mod disk_manager;
pub mod helper_client;
pub mod index_db;
pub mod models;
pub mod paths;
pub mod preview_service;
pub mod share_service;
mod smb;
pub mod store;
pub mod transfer_service;
pub mod tray;

use crate::commands::{
    app_get_snapshot, app_list_local_drives, app_open_data_dir, app_open_path, app_refresh,
    app_resolve_close, app_show_ready, apply_window_theme, config_add_manual_disk,
    config_add_watch_dir, config_patch, config_remove_manual_disk, config_remove_watch_dir,
    config_update_disk_meta, dialog_pick_directory, dialog_pick_save_disk_path, disk_cancel_create,
    disk_convert, disk_create, disk_delete, disk_dismount, disk_mount, disk_open_explorer,
    disk_optimize, disk_rename, disk_resize, disk_reveal_image, helper_install, helper_status,
    helper_uninstall, index_cancel, index_start, open_path_in_shell, preview_browse,
    preview_copy_out, preview_open_native, preview_read_file, preview_search_global,
    preview_start_silent, preview_stop_silent, share_remove_saved, share_start, share_stop,
    transfer_cancel, transfer_get_progress, transfer_start, AppState,
};
use crate::disk_manager::DiskManager;
use crate::helper_client::HelperClient;
use crate::index_db::IndexDatabase;
use crate::models::{MountDiskOptions, TransferOptions, TransferProgress};
use crate::paths::{get_config_path, get_helper_dir, get_index_db_path};
use crate::preview_service::PreviewService;
use crate::share_service::ShareService;
use crate::store::ConfigStore;
use crate::transfer_service::TransferService;
use crate::tray::{init_tray, resolve_locale, show_main_window, TrayActionMap, TrayDiskAction};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_minimized = std::env::args().any(|a| a == "--minimized");

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(move |app| {
            let app_handle = app.handle().clone();

            let store = Arc::new(ConfigStore::new(get_config_path()));
            let initial_cfg = store.get();
            apply_window_theme(&app_handle, &initial_cfg.theme);

            let helper = Arc::new(HelperClient::new(get_helper_dir(), get_config_path()));

            let app_for_idx = app_handle.clone();
            let index_db = Arc::new(
                IndexDatabase::new(
                    get_index_db_path(),
                    Arc::new(move |progress| {
                        let _ = app_for_idx.emit("event:indexProgress", &progress);
                    }),
                )
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );

            let tray_actions = Arc::new(TrayActionMap::new());
            let is_quitting = Arc::new(AtomicBool::new(false));
            let share_service = Arc::new(ShareService::new());

            // Deferred snapshot broadcast callback
            let app_for_changed = app_handle.clone();
            let app_for_create = app_handle.clone();
            let disk_manager = Arc::new(DiskManager::new(
                store.clone(),
                helper.clone(),
                index_db.clone(),
                share_service.clone(),
                Arc::new(move || {
                    if let Some(st) = app_for_changed.try_state::<Arc<AppState>>() {
                        st.broadcast_snapshot(&app_for_changed);
                    }
                }),
                Arc::new(move |prog| {
                    let _ = app_for_create.emit("event:createProgress", &prog);
                }),
            ));

            let preview_service = Arc::new(PreviewService::new(index_db.clone(), helper.clone()));

            let app_for_xfer_prog = app_handle.clone();
            let app_for_xfer_done = app_handle.clone();
            let transfer_service = Arc::new(TransferService::new(
                Arc::new(move |progress| {
                    let _ = app_for_xfer_prog.emit("event:transferProgress", &progress);
                }),
                Arc::new(move |options: TransferOptions, progress: TransferProgress| {
                    if progress.status == "completed" || progress.status == "completed-with-errors" {
                        let app_h = app_for_xfer_done.clone();
                        tauri::async_runtime::spawn(async move {
                            let Some(st) = app_h.try_state::<Arc<AppState>>() else {
                                return;
                            };
                            st.disk_manager.refresh().await;
                            st.broadcast_snapshot(&app_h);

                            if st.store.get().auto_index_on_mount {
                                let mut check_paths = vec![options.destination_path.to_lowercase()];
                                if options.mode == "move" {
                                    check_paths.push(options.source_path.to_lowercase());
                                }
                                for d in st.disk_manager.get_cached_disks() {
                                    let mut roots = Vec::new();
                                    if let Some(ref l) = d.primary_drive_letter {
                                        roots.push(format!("{}:\\", l.to_lowercase()));
                                    }
                                    for mp in &d.mount_paths {
                                        roots.push(mp.to_lowercase());
                                    }
                                    let touched = roots.iter().any(|r| {
                                        check_paths.iter().any(|cp| cp.starts_with(r.as_str()))
                                    });
                                    if touched {
                                        let mgr = st.disk_manager.clone();
                                        let id = d.id.clone();
                                        tauri::async_runtime::spawn(async move {
                                            let _ = mgr.trigger_index(&id).await;
                                        });
                                    }
                                }
                            }
                        });
                    }
                }),
            ));

            let state = Arc::new(AppState {
                store: store.clone(),
                helper: helper.clone(),
                index_db: index_db.clone(),
                disk_manager: disk_manager.clone(),
                preview_service,
                transfer_service,
                share_service,
                tray_actions: tray_actions.clone(),
                is_quitting: is_quitting.clone(),
                start_minimized,
            });

            app.manage(state.clone());

            // Setup directory watchers using Tauri's Tokio runtime
            let rt_handle = tauri::async_runtime::handle().inner().clone();
            disk_manager.setup_watchers(rt_handle);

            // Initialize system tray
            let locale = resolve_locale(&initial_cfg.language);
            let state_for_tray = state.clone();
            init_tray(&app_handle, locale, &tray_actions, move |app_h, menu_id| {
                let app_h = app_h.clone();
                let st = state_for_tray.clone();
                match menu_id {
                    "tray:show" => show_main_window(&app_h),
                    "tray:refresh" => {
                        tauri::async_runtime::spawn(async move {
                            let (_, _) =
                                tokio::join!(st.disk_manager.refresh(), st.helper.get_status());
                            st.broadcast_snapshot(&app_h);
                        });
                    }
                    "tray:quit" => {
                        tauri::async_runtime::spawn(async move {
                            st.quit_app(&app_h).await;
                        });
                    }
                    other => {
                        if let Some(action) = st.tray_actions.get(other) {
                            match action {
                                TrayDiskAction::OpenExplorer(target) => {
                                    let _ = open_path_in_shell(&target);
                                }
                                TrayDiskAction::Unmount(disk_path) => {
                                    tauri::async_runtime::spawn(async move {
                                        if st.disk_manager.dismount_disk(&disk_path).await.is_err()
                                        {
                                            show_main_window(&app_h);
                                        }
                                        st.broadcast_snapshot(&app_h);
                                    });
                                }
                                TrayDiskAction::Mount { path, read_only } => {
                                    tauri::async_runtime::spawn(async move {
                                        let opts = MountDiskOptions {
                                            path,
                                            drive_letter: None,
                                            mount_path: None,
                                            no_drive_letter: None,
                                            read_only: Some(read_only),
                                        };
                                        if st.disk_manager.mount_disk(opts).await.is_err() {
                                            show_main_window(&app_h);
                                        }
                                        st.broadcast_snapshot(&app_h);
                                    });
                                }
                            }
                        }
                    }
                }
            })?;

            // Handle main window close behavior (ask / tray / exit)
            if let Some(win) = app.get_webview_window("main") {
                let win_clone = win.clone();
                let app_for_close = app_handle.clone();
                let state_for_close = state.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        if state_for_close.is_quitting.load(Ordering::SeqCst) {
                            return;
                        }
                        api.prevent_close();
                        let behavior = state_for_close.store.get().close_behavior;
                        if behavior == "tray" {
                            let _ = win_clone.hide();
                        } else if behavior == "exit" {
                            let app_q = app_for_close.clone();
                            let st_q = state_for_close.clone();
                            tauri::async_runtime::spawn(async move {
                                st_q.quit_app(&app_q).await;
                            });
                        } else {
                            show_main_window(&app_for_close);
                            let _ = app_for_close.emit("event:closeRequested", ());
                        }
                    }
                });
            }

            // Kick off async live WMI inspect + helper status check immediately in parallel
            // without blocking window startup!
            let app_for_boot = app_handle.clone();
            let state_for_boot = state.clone();
            tauri::async_runtime::spawn(async move {
                let (_, _) = tokio::join!(
                    state_for_boot.disk_manager.refresh(),
                    state_for_boot.helper.get_status()
                );
                state_for_boot.disk_manager.restore_auto_shares().await;
                state_for_boot.broadcast_snapshot(&app_for_boot);
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_get_snapshot,
            app_refresh,
            app_show_ready,
            disk_mount,
            disk_dismount,
            disk_create,
            disk_cancel_create,
            disk_optimize,
            disk_resize,
            disk_convert,
            disk_rename,
            disk_delete,
            config_update_disk_meta,
            config_patch,
            config_add_watch_dir,
            config_remove_watch_dir,
            config_add_manual_disk,
            config_remove_manual_disk,
            index_start,
            index_cancel,
            preview_start_silent,
            preview_stop_silent,
            preview_browse,
            preview_read_file,
            preview_search_global,
            preview_copy_out,
            preview_open_native,
            disk_open_explorer,
            disk_reveal_image,
            helper_status,
            helper_install,
            helper_uninstall,
            dialog_pick_directory,
            dialog_pick_save_disk_path,
            app_open_data_dir,
            app_open_path,
            app_list_local_drives,
            app_resolve_close,
            transfer_start,
            transfer_cancel,
            transfer_get_progress,
            share_start,
            share_stop,
            share_remove_saved,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WocowVirtualDisk");
}
