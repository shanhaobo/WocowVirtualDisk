use crate::models::DiskEntry;
use std::collections::HashMap;
use std::sync::RwLock;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const TRAY_ID: &str = "wvd-main-tray";

/// Embedded 32/64px PNG icon for system tray
const TRAY_ICON_PNG: &[u8] = include_bytes!("../../resources/icon.png");

#[derive(Clone)]
pub enum TrayDiskAction {
    OpenExplorer(String),
    Unmount(String),
    Mount { path: String, read_only: bool },
}

pub struct TrayActionMap {
    actions: RwLock<HashMap<String, TrayDiskAction>>,
}

impl TrayActionMap {
    pub fn new() -> Self {
        Self {
            actions: RwLock::new(HashMap::new()),
        }
    }

    pub fn set(&self, map: HashMap<String, TrayDiskAction>) {
        *self.actions.write().unwrap() = map;
    }

    pub fn get(&self, id: &str) -> Option<TrayDiskAction> {
        self.actions.read().unwrap().get(id).cloned()
    }
}

pub fn resolve_locale(setting: &str) -> &'static str {
    match setting {
        "zh-CN" => "zh-CN",
        "en" => "en",
        "ja" => "ja",
        "fr" => "fr",
        "es" => "es",
        _ => {
            let sys = sys_locale::get_locale().unwrap_or_else(|| "en".to_string()).to_lowercase();
            if sys.starts_with("zh") {
                "zh-CN"
            } else if sys.starts_with("ja") {
                "ja"
            } else if sys.starts_with("fr") {
                "fr"
            } else if sys.starts_with("es") {
                "es"
            } else {
                "en"
            }
        }
    }
}

struct TrayStrings {
    tooltip: String,
    show_window: &'static str,
    refresh: &'static str,
    no_disks: &'static str,
    open_explorer: &'static str,
    unmount: &'static str,
    mount_to: &'static str,
    quick_mount: &'static str,
    mount_read_only: &'static str,
    preferred: &'static str,
    quit: &'static str,
}

fn tray_strings(locale: &str, total: usize, mounted: usize) -> TrayStrings {
    match locale {
        "zh-CN" => TrayStrings {
            tooltip: format!("WocowVirtualDisk · 共 {total} 个磁盘（已挂载 {mounted}）"),
            show_window: "显示主界面",
            refresh: "刷新磁盘状态",
            no_disks: "暂无发现的虚拟磁盘",
            open_explorer: "在资源管理器中打开 ({target})",
            unmount: "卸载磁盘",
            mount_to: "挂载到 {l}:",
            quick_mount: "快速挂载",
            mount_read_only: "以只读方式挂载",
            preferred: "偏好 {l}:",
            quit: "退出（保持已挂载磁盘不变）",
        },
        "ja" => TrayStrings {
            tooltip: format!("WocowVirtualDisk · 全 {total} ディスク（マウント中 {mounted}）"),
            show_window: "メイン画面を表示",
            refresh: "ディスク状態を更新",
            no_disks: "仮想ディスクが見つかりません",
            open_explorer: "エクスプローラーで開く ({target})",
            unmount: "マウント解除",
            mount_to: "{l}: にマウント",
            quick_mount: "クイックマウント",
            mount_read_only: "読み取り専用でマウント",
            preferred: "優先 {l}:",
            quit: "終了（マウント済みディスクは維持）",
        },
        "fr" => TrayStrings {
            tooltip: format!("WocowVirtualDisk · {total} disques ({mounted} montés)"),
            show_window: "Afficher la fenêtre",
            refresh: "Actualiser les disques",
            no_disks: "Aucun disque virtuel",
            open_explorer: "Ouvrir dans l’Explorateur ({target})",
            unmount: "Démonter",
            mount_to: "Monter sur {l}:",
            quick_mount: "Monter",
            mount_read_only: "Monter en lecture seule",
            preferred: "Préf {l}:",
            quit: "Quitter (garder les disques montés)",
        },
        "es" => TrayStrings {
            tooltip: format!("WocowVirtualDisk · {total} discos ({mounted} montados)"),
            show_window: "Mostrar ventana",
            refresh: "Actualizar estado",
            no_disks: "Sin discos virtuales",
            open_explorer: "Abrir en Explorador ({target})",
            unmount: "Desmontar disco",
            mount_to: "Montar en {l}:",
            quick_mount: "Montar rápido",
            mount_read_only: "Montar solo lectura",
            preferred: "Pref {l}:",
            quit: "Salir (mantener discos montados)",
        },
        _ => TrayStrings {
            tooltip: format!("WocowVirtualDisk · {total} disks ({mounted} mounted)"),
            show_window: "Show Window",
            refresh: "Refresh Disk Status",
            no_disks: "No virtual disks found",
            open_explorer: "Open in Explorer ({target})",
            unmount: "Dismount Disk",
            mount_to: "Mount to {l}:",
            quick_mount: "Quick Mount",
            mount_read_only: "Mount Read-Only",
            preferred: "Pref {l}:",
            quit: "Quit (Keep Mounted Disks)",
        },
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn build_tray_menu(
    app: &AppHandle,
    disks: &[DiskEntry],
    locale: &str,
    action_map: &TrayActionMap,
) -> Result<(Menu<tauri::Wry>, String), tauri::Error> {
    let mounted = disks
        .iter()
        .filter(|d| d.attached && !d.silent_preview_active)
        .count();
    let s = tray_strings(locale, disks.len(), mounted);

    let mut actions = HashMap::new();
    let menu = Menu::new(app)?;

    menu.append(&MenuItem::with_id(app, "tray:show", s.show_window, true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "tray:refresh", s.refresh, true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    if disks.is_empty() {
        menu.append(&MenuItem::with_id(app, "tray:empty", s.no_disks, false, None::<&str>)?)?;
    } else {
        for (idx, disk) in disks.iter().take(18).enumerate() {
            let is_user_mounted = disk.attached && !disk.silent_preview_active;
            let letter_label = if let Some(ref l) = disk.primary_drive_letter {
                format!("{l}:")
            } else if let Some(ref pref) = disk.preferred_drive_letter {
                s.preferred.replace("{l}", pref)
            } else {
                disk.format.to_uppercase()
            };
            let prefix = if is_user_mounted { "● " } else { "○ " };
            let title = format!("{prefix}{}  [{letter_label}]", disk.name);

            let sub = Submenu::new(app, &title, true)?;
            if is_user_mounted {
                let target = disk
                    .primary_drive_letter
                    .as_ref()
                    .map(|l| format!("{l}:\\"))
                    .or_else(|| disk.mount_paths.first().cloned())
                    .unwrap_or_default();

                let open_id = format!("tray:disk:{idx}:open");
                let open_label = s.open_explorer.replace("{target}", &target);
                sub.append(&MenuItem::with_id(
                    app,
                    &open_id,
                    &open_label,
                    !target.is_empty(),
                    None::<&str>,
                )?)?;
                if !target.is_empty() {
                    actions.insert(open_id, TrayDiskAction::OpenExplorer(target));
                }

                let unmount_id = format!("tray:disk:{idx}:unmount");
                sub.append(&MenuItem::with_id(
                    app,
                    &unmount_id,
                    s.unmount,
                    true,
                    None::<&str>,
                )?)?;
                actions.insert(unmount_id, TrayDiskAction::Unmount(disk.path.clone()));
            } else {
                let mount_id = format!("tray:disk:{idx}:mount");
                let mount_label = match &disk.preferred_drive_letter {
                    Some(l) => s.mount_to.replace("{l}", l),
                    None => s.quick_mount.to_string(),
                };
                sub.append(&MenuItem::with_id(
                    app,
                    &mount_id,
                    &mount_label,
                    true,
                    None::<&str>,
                )?)?;
                actions.insert(
                    mount_id,
                    TrayDiskAction::Mount {
                        path: disk.path.clone(),
                        read_only: false,
                    },
                );

                let ro_id = format!("tray:disk:{idx}:mount-ro");
                sub.append(&MenuItem::with_id(
                    app,
                    &ro_id,
                    s.mount_read_only,
                    true,
                    None::<&str>,
                )?)?;
                actions.insert(
                    ro_id,
                    TrayDiskAction::Mount {
                        path: disk.path.clone(),
                        read_only: true,
                    },
                );
            }
            menu.append(&sub)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "tray:quit", s.quit, true, None::<&str>)?)?;

    action_map.set(actions);
    Ok((menu, s.tooltip))
}

pub fn init_tray<F>(
    app: &AppHandle,
    locale: &str,
    action_map: &TrayActionMap,
    on_menu_event: F,
) -> Result<(), tauri::Error>
where
    F: Fn(&AppHandle, &str) + Send + Sync + 'static,
{
    let icon = Image::from_bytes(TRAY_ICON_PNG)?;
    let (menu, tooltip) = build_tray_menu(app, &[], locale, action_map)?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(&tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(move |app_handle, event| {
            on_menu_event(app_handle, event.id.as_ref());
        })
        .build(app)?;

    Ok(())
}

pub fn update_tray(
    app: &AppHandle,
    disks: &[DiskEntry],
    locale: &str,
    action_map: &TrayActionMap,
) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    if let Ok((menu, tooltip)) = build_tray_menu(app, disks, locale, action_map) {
        let _ = tray.set_menu(Some(menu));
        let _ = tray.set_tooltip(Some(tooltip));
    }
}
