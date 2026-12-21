use crate::helper_client::HelperClient;
use crate::index_db::IndexDatabase;
use crate::models::{normalize_rel_path, BrowseEntry, BrowseResult, DiskEntry, FilePreviewContent};
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

const MAX_TEXT_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_IMAGE_PREVIEW_BYTES: usize = 15 * 1024 * 1024;

const TEXT_EXTENSIONS: &[&str] = &[
    ".txt", ".md", ".markdown", ".json", ".jsonc", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".py", ".ps1", ".psm1", ".psd1", ".bat", ".cmd", ".sh", ".bash", ".zsh",
    ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env", ".properties",
    ".xml", ".html", ".htm", ".css", ".scss", ".less", ".svg", ".csv", ".tsv", ".log",
    ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cs", ".java", ".kt", ".go", ".rs",
    ".rb", ".php", ".lua", ".sql", ".gradle", ".cmake", ".dockerfile", ".gitignore",
    ".uproject", ".uplugin", ".uprojectdirs", ".usf", ".ush", ".hlsl", ".glsl",
];

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".gif" => Some("image/gif"),
        ".webp" => Some("image/webp"),
        ".bmp" => Some("image/bmp"),
        ".ico" => Some("image/x-icon"),
        ".svg" => Some("image/svg+xml"),
        _ => None,
    }
}

pub fn resolve_live_root(disk: &DiskEntry) -> Option<String> {
    if let Some(letter) = &disk.primary_drive_letter {
        if !letter.is_empty() {
            return Some(format!("{letter}:\\"));
        }
    }
    if let Some(p) = disk.mount_paths.first() {
        return Some(if p.ends_with('\\') {
            p.clone()
        } else {
            format!("{p}\\")
        });
    }
    if disk.silent_preview_active {
        if let Some(p) = &disk.silent_preview_root {
            return Some(if p.ends_with('\\') {
                p.clone()
            } else {
                format!("{p}\\")
            });
        }
    }
    if disk.attached {
        if let Some(v) = disk.volumes.first() {
            if let Some(p) = &v.guid_path {
                if !p.is_empty() {
                    return Some(if p.ends_with('\\') {
                        p.clone()
                    } else {
                        format!("{p}\\")
                    });
                }
            }
        }
    }
    None
}

fn assert_safe_rel_path(rel_path: &str) -> Result<String, String> {
    let clean = normalize_rel_path(rel_path);
    let parts: Vec<&str> = clean.split('\\').filter(|p| !p.is_empty()).collect();
    if parts.iter().any(|p| *p == "..") {
        return Err("非法的相对路径".to_string());
    }
    Ok(parts.join("\\"))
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

fn detect_binary(buf: &[u8]) -> bool {
    let len = buf.len().min(4096);
    if len == 0 {
        return false;
    }
    let mut suspicious = 0usize;
    for &b in &buf[..len] {
        if b == 0 {
            return true;
        }
        if b < 7 || (b > 14 && b < 32) {
            suspicious += 1;
        }
    }
    (suspicious as f64) / (len as f64) > 0.2
}

#[derive(Deserialize)]
struct FsListResp {
    #[serde(default)]
    entries: Vec<BrowseEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsReadResp {
    #[serde(default)]
    base64: String,
    #[serde(default)]
    size_bytes: u64,
    #[serde(default)]
    truncated: bool,
    #[serde(default)]
    mtime_ms: i64,
}

fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(src)?;
    if meta.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            copy_recursive(&child_src, &child_dst)?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }
    Ok(())
}

pub struct PreviewService {
    index_db: Arc<IndexDatabase>,
    helper_client: Arc<HelperClient>,
}

impl PreviewService {
    pub fn new(index_db: Arc<IndexDatabase>, helper_client: Arc<HelperClient>) -> Self {
        Self {
            index_db,
            helper_client,
        }
    }

    pub async fn browse(
        &self,
        disk: &DiskEntry,
        rel_path: &str,
        mode: &str,
    ) -> Result<BrowseResult, String> {
        let clean_rel = assert_safe_rel_path(rel_path)?;

        if mode == "indexed" {
            let res = self.index_db.browse(&disk.id, &clean_rel);
            return Ok(BrowseResult {
                disk_id: disk.id.clone(),
                mode: "indexed".to_string(),
                current_path: clean_rel,
                parent_total_bytes: res.parent_total_bytes,
                entries: res.entries,
                last_indexed_at: res.last_indexed_at,
                root_path: None,
            });
        }

        let root = resolve_live_root(disk).ok_or_else(|| {
            "磁盘当前未挂载，无法实时浏览；可切换到「离线索引」或开启「静默只读预览」".to_string()
        })?;

        let mut entries = self.list_dir_live(&root, &clean_rel).await?;
        let cached_dir_sizes = self.index_db.get_folder_size_map(&disk.id, &clean_rel);

        let mut parent_total_bytes: u64 = 0;
        for e in &mut entries {
            if e.is_dir && e.size_bytes == 0 {
                if let Some(&cached) = cached_dir_sizes.get(&e.name.to_lowercase()) {
                    e.size_bytes = cached;
                }
            }
            parent_total_bytes += e.size_bytes;
        }

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| b.size_bytes.cmp(&a.size_bytes))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(BrowseResult {
            disk_id: disk.id.clone(),
            mode: "live".to_string(),
            current_path: clean_rel,
            parent_total_bytes,
            entries,
            last_indexed_at: None,
            root_path: Some(root),
        })
    }

    async fn list_dir_live(&self, root_path: &str, rel_path: &str) -> Result<Vec<BrowseEntry>, String> {
        let target_dir = if rel_path.is_empty() {
            PathBuf::from(root_path)
        } else {
            PathBuf::from(root_path).join(rel_path)
        };
        let rel_owned = rel_path.to_string();

        let direct = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<BrowseEntry>> {
            let rd = fs::read_dir(&target_dir)?;
            let mut out = Vec::new();
            for item in rd.flatten() {
                let name = item.file_name().to_string_lossy().to_string();
                let child_rel = if rel_owned.is_empty() {
                    name.clone()
                } else {
                    format!("{rel_owned}\\{name}")
                };
                let is_dir = item.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
                let (size_bytes, mtime_ms) = match item.metadata() {
                    Ok(st) => (if is_dir { 0 } else { st.len() }, mtime_to_ms(&st)),
                    Err(_) => (0, 0),
                };
                out.push(BrowseEntry {
                    rel_path: child_rel,
                    parent_path: rel_owned.clone(),
                    ext: if is_dir {
                        String::new()
                    } else {
                        file_ext_lower(&name)
                    },
                    name,
                    is_dir,
                    size_bytes,
                    mtime_ms,
                });
            }
            Ok(out)
        })
        .await
        .map_err(|e| e.to_string())?;

        match direct {
            Ok(list) => Ok(list),
            Err(_) => {
                let res: FsListResp = self
                    .helper_client
                    .invoke(
                        "fsListDir",
                        &json!({ "rootPath": root_path, "relPath": rel_path }),
                        false,
                        30_000,
                    )
                    .await?;
                Ok(res.entries)
            }
        }
    }

    pub async fn read_file_preview(
        &self,
        disk: &DiskEntry,
        rel_path: &str,
    ) -> Result<FilePreviewContent, String> {
        let clean_rel = assert_safe_rel_path(rel_path)?;
        let name = Path::new(&clean_rel)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&clean_rel)
            .to_string();
        let ext = file_ext_lower(&name);
        let root = resolve_live_root(disk);
        let can_open_native =
            disk.primary_drive_letter.is_some() || !disk.mount_paths.is_empty();

        let Some(root) = root else {
            return Ok(FilePreviewContent {
                kind: "unavailable".to_string(),
                name,
                rel_path: clean_rel,
                size_bytes: 0,
                mtime_ms: 0,
                ext,
                mime_type: None,
                text: None,
                truncated: None,
                data_url: None,
                message: Some(
                    "磁盘当前处于离线索引模式。点击上方「静默只读预览」或挂载磁盘后，即可内嵌查看内容或拷出文件。"
                        .to_string(),
                ),
                can_open_native: false,
                can_copy_out: false,
            });
        };

        let mime = image_mime(&ext);
        let name_lower = name.to_lowercase();
        let is_text_like = TEXT_EXTENSIONS.contains(&ext.as_str())
            || ext.is_empty()
            || name_lower == "dockerfile"
            || name_lower == "makefile";
        let max_bytes = if mime.is_some() {
            MAX_IMAGE_PREVIEW_BYTES
        } else {
            MAX_TEXT_PREVIEW_BYTES
        };

        let (buf, size_bytes, mtime_ms, truncated) =
            self.read_bytes_live(&root, &clean_rel, max_bytes).await?;

        if let Some(mime_str) = mime {
            if size_bytes as usize > MAX_IMAGE_PREVIEW_BYTES {
                return Ok(FilePreviewContent {
                    kind: "too-large".to_string(),
                    name,
                    rel_path: clean_rel,
                    size_bytes,
                    mtime_ms,
                    ext,
                    mime_type: Some(mime_str.to_string()),
                    text: None,
                    truncated: None,
                    data_url: None,
                    message: Some(
                        "图片超过 15 MB 预览上限，请使用「一键拷出」或系统程序查看。".to_string(),
                    ),
                    can_open_native,
                    can_copy_out: true,
                });
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
            return Ok(FilePreviewContent {
                kind: "image".to_string(),
                name,
                rel_path: clean_rel,
                size_bytes,
                mtime_ms,
                ext,
                mime_type: Some(mime_str.to_string()),
                text: None,
                truncated: None,
                data_url: Some(format!("data:{mime_str};base64,{b64}")),
                message: None,
                can_open_native,
                can_copy_out: true,
            });
        }

        let looks_binary = detect_binary(&buf);
        if looks_binary {
            let msg = if !is_text_like {
                "二进制文件不支持直接文本预览，你可以一键拷出到本地目录或使用系统程序打开。"
            } else {
                "文件内容包含二进制数据，建议使用「一键拷出」或系统程序查看。"
            };
            return Ok(FilePreviewContent {
                kind: "binary".to_string(),
                name,
                rel_path: clean_rel,
                size_bytes,
                mtime_ms,
                ext,
                mime_type: None,
                text: None,
                truncated: None,
                data_url: None,
                message: Some(msg.to_string()),
                can_open_native,
                can_copy_out: true,
            });
        }

        let text = String::from_utf8_lossy(&buf)
            .trim_start_matches('\u{FEFF}')
            .to_string();

        Ok(FilePreviewContent {
            kind: "text".to_string(),
            name,
            rel_path: clean_rel,
            size_bytes,
            mtime_ms,
            ext,
            mime_type: None,
            text: Some(text),
            truncated: Some(truncated),
            data_url: None,
            message: None,
            can_open_native,
            can_copy_out: true,
        })
    }

    async fn read_bytes_live(
        &self,
        root_path: &str,
        rel_path: &str,
        max_bytes: usize,
    ) -> Result<(Vec<u8>, u64, i64, bool), String> {
        let full = PathBuf::from(root_path).join(rel_path);
        let direct = tokio::task::spawn_blocking(move || -> std::io::Result<(Vec<u8>, u64, i64, bool)> {
            let st = fs::symlink_metadata(&full)?;
            let total = st.len();
            let to_read = (total as usize).min(max_bytes);
            let mut file = File::open(&full)?;
            let mut buf = vec![0u8; to_read];
            let mut offset = 0;
            while offset < to_read {
                let n = file.read(&mut buf[offset..])?;
                if n == 0 {
                    break;
                }
                offset += n;
            }
            buf.truncate(offset);
            Ok((buf, total, mtime_to_ms(&st), total as usize > max_bytes))
        })
        .await
        .map_err(|e| e.to_string())?;

        match direct {
            Ok(v) => Ok(v),
            Err(_) => {
                let res: FsReadResp = self
                    .helper_client
                    .invoke(
                        "fsReadFile",
                        &json!({ "rootPath": root_path, "relPath": rel_path, "maxBytes": max_bytes }),
                        false,
                        30_000,
                    )
                    .await?;
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(res.base64.as_bytes())
                    .unwrap_or_default();
                Ok((decoded, res.size_bytes, res.mtime_ms, res.truncated))
            }
        }
    }

    pub async fn copy_out(
        &self,
        disk: &DiskEntry,
        rel_path: &str,
        dest_path: &str,
    ) -> Result<String, String> {
        let clean_rel = assert_safe_rel_path(rel_path)?;
        let root = resolve_live_root(disk)
            .ok_or_else(|| "请先挂载磁盘或开启「静默只读预览」再拷出文件".to_string())?;
        let src = PathBuf::from(&root).join(&clean_rel);
        let dst = PathBuf::from(dest_path);

        let direct = tokio::task::spawn_blocking(move || copy_recursive(&src, &dst))
            .await
            .map_err(|e| e.to_string())?;

        if direct.is_ok() {
            return Ok(dest_path.to_string());
        }

        let _: serde_json::Value = self
            .helper_client
            .invoke(
                "fsCopyOut",
                &json!({ "rootPath": root, "relPath": clean_rel, "destPath": dest_path }),
                false,
                300_000,
            )
            .await?;
        Ok(dest_path.to_string())
    }
}
