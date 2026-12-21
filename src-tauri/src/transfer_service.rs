use crate::helper_client::CREATE_NO_WINDOW;
use crate::models::{TransferOptions, TransferProgress};
use std::collections::HashSet;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use uuid::Uuid;

pub fn clean_win_path(p: &str) -> String {
    let trimmed = p.trim().replace('/', "\\");
    let bytes = trimmed.as_bytes();
    if (bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        || (bytes.len() == 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\')
    {
        return format!("{}:\\", (bytes[0] as char).to_ascii_uppercase());
    }
    trimmed.trim_end_matches('\\').to_string()
}

pub fn is_drive_or_share_root(p: &str) -> bool {
    let c = clean_win_path(p);
    let b = c.as_bytes();
    if b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
        return true;
    }
    if let Some(rest) = c.strip_prefix(r"\\") {
        let parts: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
        if parts.len() == 2 {
            return true;
        }
    }
    false
}

pub fn resolve_effective_destination(
    src_path: &str,
    dst_path: &str,
    include_source_folder: bool,
) -> String {
    let src = clean_win_path(src_path);
    let dst = clean_win_path(dst_path);
    if !include_source_folder || src.is_empty() || dst.is_empty() || is_drive_or_share_root(&src) {
        return dst;
    }
    let Some(src_name) = Path::new(&src).file_name().and_then(|s| s.to_str()) else {
        return dst;
    };
    if src_name.is_empty() {
        return dst;
    }
    if !is_drive_or_share_root(&dst) {
        if let Some(dst_name) = Path::new(&dst).file_name().and_then(|s| s.to_str()) {
            if dst_name.to_lowercase() == src_name.to_lowercase() {
                return dst;
            }
        }
    }
    if dst.ends_with('\\') {
        format!("{dst}{src_name}")
    } else {
        format!("{dst}\\{src_name}")
    }
}

fn is_same_or_sub_path(parent: &str, candidate: &str) -> bool {
    let a = clean_win_path(parent).to_lowercase();
    let b = clean_win_path(candidate).to_lowercase();
    if a == b {
        return true;
    }
    let prefix = if a.ends_with('\\') {
        a
    } else {
        format!("{a}\\")
    };
    b.starts_with(&prefix)
}

pub fn build_robocopy_args(options: &TransferOptions) -> Vec<String> {
    let src = clean_win_path(&options.source_path);
    let dst = clean_win_path(&options.destination_path);
    let threads = options.threads.clamp(1, 128);
    let retries = options.retry_count.min(20);
    let wait_sec = options.retry_wait_sec.min(30);

    let mut args = vec![src, dst];

    match options.mode.as_str() {
        "mirror" => args.push("/MIR".to_string()),
        "move" => {
            args.push("/E".to_string());
            args.push("/MOVE".to_string());
        }
        "diff" => {
            args.push("/E".to_string());
            args.push("/XO".to_string());
        }
        _ => args.push("/E".to_string()),
    }

    args.push(format!("/MT:{threads}"));
    args.push(format!("/R:{retries}"));
    args.push(format!("/W:{wait_sec}"));
    args.push("/XJ".to_string());

    if options.skip_acl {
        args.push("/COPY:DAT".to_string());
        args.push("/DCOPY:DAT".to_string());
    } else {
        args.push("/COPY:DATS".to_string());
        args.push("/DCOPY:DAT".to_string());
    }

    if options.fat_time_tolerance {
        args.push("/FFT".to_string());
    }
    if options.unbuffered_io {
        args.push("/J".to_string());
    }
    if options.restartable {
        args.push("/Z".to_string());
    }
    if options.smb_compress {
        args.push("/COMPRESS".to_string());
    }

    let clean_excludes: Vec<String> = options
        .exclude_dirs
        .iter()
        .map(|d| d.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if !clean_excludes.is_empty() {
        args.push("/XD".to_string());
        args.extend(clean_excludes);
    }

    args.extend(
        ["/BYTES", "/NP", "/NJH", "/NJS", "/NDL", "/UNICODE"]
            .into_iter()
            .map(String::from),
    );
    if options.quiet_file_log {
        args.push("/NFL".to_string());
    }

    args
}

fn is_robocopy_error_line(line: &str) -> bool {
    let upper = line.to_ascii_uppercase();
    if let Some(pos) = upper.find("ERROR ") {
        let rest = upper[pos + 6..].trim_start();
        let digits_end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        if digits_end > 0 {
            let after = rest[digits_end..].trim_start();
            if after.starts_with("(0X") {
                return true;
            }
        }
    }
    false
}

fn parse_robocopy_file_line(line: &str) -> Option<(u64, String)> {
    // Tab-delimited completed file line: "\t  New File \t\t 4096\tC:\path\to\file"
    let trimmed = line.trim_start();
    let first_tab = trimmed.find('\t')?;
    if first_tab == 0 {
        return None;
    }
    let after_status = trimmed[first_tab..].trim_start_matches('\t').trim_start();
    let second_tab = after_status.find('\t')?;
    let bytes_str = after_status[..second_tab].trim();
    if bytes_str.is_empty() || !bytes_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let bytes = bytes_str.parse::<u64>().ok()?;
    let file_path = after_status[second_tab + 1..].trim();
    if file_path.is_empty() {
        return None;
    }
    Some((bytes, file_path.to_string()))
}

struct StreamDecoder {
    first_chunk: bool,
    is_utf16le: bool,
    pending_byte: Option<u8>,
}

impl StreamDecoder {
    fn new() -> Self {
        Self {
            first_chunk: true,
            is_utf16le: false,
            pending_byte: None,
        }
    }

    fn decode(&mut self, chunk: &[u8]) -> String {
        let mut slice = chunk;
        if self.first_chunk {
            self.first_chunk = false;
            if slice.len() >= 2 && slice[0] == 0xFF && slice[1] == 0xFE {
                slice = &slice[2..];
                // Detect whether the body after FF FE is UTF-16LE (common on Win10/11) or UTF-8
                let sample_len = slice.len().min(64);
                let odd_zeros = slice[..sample_len]
                    .iter()
                    .skip(1)
                    .step_by(2)
                    .filter(|&&b| b == 0)
                    .count();
                if sample_len >= 4 && odd_zeros * 3 >= sample_len / 2 {
                    self.is_utf16le = true;
                }
            } else if slice.len() >= 3 && slice[0] == 0xEF && slice[1] == 0xBB && slice[2] == 0xBF
            {
                slice = &slice[3..];
            }
        }

        if !self.is_utf16le {
            return String::from_utf8_lossy(slice).into_owned();
        }

        let mut bytes: Vec<u8> = Vec::with_capacity(slice.len() + 1);
        if let Some(b) = self.pending_byte.take() {
            bytes.push(b);
        }
        bytes.extend_from_slice(slice);
        if bytes.len() % 2 == 1 {
            self.pending_byte = bytes.pop();
        }
        let u16s: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    }
}

pub struct TransferService {
    running: Arc<AtomicBool>,
    current_pid: Arc<AtomicU32>,
    scan_cancelled: Arc<AtomicBool>,
    user_cancelled: Arc<AtomicBool>,
    progress: Arc<Mutex<Option<TransferProgress>>>,
    on_progress: Arc<dyn Fn(TransferProgress) + Send + Sync>,
    on_finished: Arc<dyn Fn(TransferOptions, TransferProgress) + Send + Sync>,
}

impl TransferService {
    pub fn new(
        on_progress: Arc<dyn Fn(TransferProgress) + Send + Sync>,
        on_finished: Arc<dyn Fn(TransferOptions, TransferProgress) + Send + Sync>,
    ) -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            current_pid: Arc::new(AtomicU32::new(0)),
            scan_cancelled: Arc::new(AtomicBool::new(false)),
            user_cancelled: Arc::new(AtomicBool::new(false)),
            progress: Arc::new(Mutex::new(None)),
            on_progress,
            on_finished,
        }
    }

    pub fn get_progress(&self) -> Option<TransferProgress> {
        self.progress.lock().unwrap().clone()
    }

    pub fn cancel(&self) {
        self.scan_cancelled.store(true, Ordering::SeqCst);
        self.user_cancelled.store(true, Ordering::SeqCst);
        let pid = self.current_pid.load(Ordering::SeqCst);
        if pid != 0 {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }

    pub async fn start(&self, options: TransferOptions) -> Result<String, String> {
        if self
            .running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(
                "A transfer job is already running. Please wait or cancel it first.".to_string(),
            );
        }

        let src = clean_win_path(&options.source_path);
        let dst = resolve_effective_destination(
            &options.source_path,
            &options.destination_path,
            options.include_source_folder.unwrap_or(false),
        );

        if src.is_empty() || dst.is_empty() {
            self.running.store(false, Ordering::SeqCst);
            return Err("Source and destination paths are required.".to_string());
        }
        if !Path::new(&src).exists() {
            self.running.store(false, Ordering::SeqCst);
            return Err(format!("Source directory does not exist: {src}"));
        }
        if is_same_or_sub_path(&src, &dst) {
            self.running.store(false, Ordering::SeqCst);
            return Err(
                "Destination path cannot be the same as or inside the source directory."
                    .to_string(),
            );
        }
        if !dst.starts_with(r"\\") && !Path::new(&dst).exists() {
            if let Err(e) = fs::create_dir_all(&dst) {
                self.running.store(false, Ordering::SeqCst);
                return Err(format!("Failed to create destination directory: {e}"));
            }
        }

        let job_id = Uuid::new_v4().to_string();
        let mut effective_opts = options.clone();
        effective_opts.source_path = src.clone();
        effective_opts.destination_path = dst.clone();
        let args = build_robocopy_args(&effective_opts);
        let cmd_preview = format!("robocopy \"{}\" \"{}\" {}", src, dst, args[2..].join(" "));

        self.scan_cancelled.store(false, Ordering::SeqCst);
        self.user_cancelled.store(false, Ordering::SeqCst);

        let initial = TransferProgress {
            job_id: job_id.clone(),
            status: "running".to_string(),
            scanning_total: true,
            total_files: 0,
            total_bytes: 0,
            copied_files: 0,
            copied_bytes: 0,
            failed_files: 0,
            percent: None,
            speed_bytes_per_sec: 0,
            files_per_sec: 0,
            elapsed_seconds: 0.0,
            eta_seconds: None,
            current_file: String::new(),
            exit_code: None,
            errors: Vec::new(),
            command_preview: cmd_preview,
        };
        *self.progress.lock().unwrap() = Some(initial.clone());
        (self.on_progress)(initial);

        let mut child = match Command::new("robocopy.exe")
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                self.running.store(false, Ordering::SeqCst);
                return Err(format!("Failed to spawn robocopy.exe: {e}"));
            }
        };

        if let Some(pid) = child.id() {
            self.current_pid.store(pid, Ordering::SeqCst);
        }

        // 1. Concurrent non-blocking source pre-scan
        {
            let src_scan = src.clone();
            let excludes = options.exclude_dirs.clone();
            let scan_cancel = self.scan_cancelled.clone();
            let prog_ref = self.progress.clone();
            tokio::task::spawn_blocking(move || {
                let ignore_set: HashSet<String> = excludes
                    .into_iter()
                    .map(|d| d.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect();
                let mut stack = vec![PathBuf::from(src_scan)];
                while let Some(dir) = stack.pop() {
                    if scan_cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let Ok(rd) = fs::read_dir(&dir) else {
                        continue;
                    };
                    for entry in rd.flatten() {
                        if scan_cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let Ok(ft) = entry.file_type() else {
                            continue;
                        };
                        if ft.is_symlink() {
                            continue;
                        }
                        if ft.is_dir() {
                            let name = entry.file_name().to_string_lossy().to_lowercase();
                            if !ignore_set.contains(&name) {
                                stack.push(entry.path());
                            }
                        } else if ft.is_file() {
                            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            if let Some(p) = prog_ref.lock().unwrap().as_mut() {
                                p.total_files += 1;
                                p.total_bytes += size;
                            }
                        }
                    }
                }
                if let Some(p) = prog_ref.lock().unwrap().as_mut() {
                    p.scanning_total = false;
                }
            });
        }

        // 2. Drive stdout/stderr parsing + 250ms UI tick in background task
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let running = self.running.clone();
        let current_pid = self.current_pid.clone();
        let scan_cancelled = self.scan_cancelled.clone();
        let user_cancelled = self.user_cancelled.clone();
        let prog_arc = self.progress.clone();
        let on_progress = self.on_progress.clone();
        let on_finished = self.on_finished.clone();
        let quiet_file_log = options.quiet_file_log;

        tokio::spawn(async move {
            let start_time = Instant::now();

            let stdout_task = tokio::spawn({
                let prog_arc = prog_arc.clone();
                async move {
                    let Some(mut out) = stdout else {
                        return;
                    };
                    let mut decoder = StreamDecoder::new();
                    let mut remainder = String::new();
                    let mut buf = [0u8; 8192];
                    loop {
                        match out.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let text = format!("{remainder}{}", decoder.decode(&buf[..n]));
                                let mut lines = text.split('\n').peekable();
                                remainder.clear();
                                while let Some(l) = lines.next() {
                                    if lines.peek().is_none() && !text.ends_with('\n') {
                                        remainder.push_str(l);
                                        break;
                                    }
                                    handle_robocopy_line(l.trim_end_matches('\r'), &prog_arc);
                                }
                            }
                        }
                    }
                    if !remainder.trim().is_empty() {
                        handle_robocopy_line(remainder.trim_end_matches('\r'), &prog_arc);
                    }
                }
            });

            let stderr_task = tokio::spawn({
                let prog_arc = prog_arc.clone();
                async move {
                    let Some(mut err) = stderr else {
                        return;
                    };
                    let mut buf = [0u8; 4096];
                    loop {
                        match err.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let text = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                                if !text.is_empty() {
                                    if let Some(p) = prog_arc.lock().unwrap().as_mut() {
                                        if p.errors.len() < 100 {
                                            p.errors.push(text);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            });

            let tick_stop = Arc::new(AtomicBool::new(false));
            let tick_task = tokio::spawn({
                let prog_arc = prog_arc.clone();
                let on_progress = on_progress.clone();
                let tick_stop = tick_stop.clone();
                async move {
                    let mut last_bytes: u64 = 0;
                    let mut last_files: u64 = 0;
                    let mut last_time = Instant::now();
                    let mut smooth_speed: f64 = 0.0;
                    let mut smooth_fps: f64 = 0.0;

                    while !tick_stop.load(Ordering::Relaxed) {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        if tick_stop.load(Ordering::Relaxed) {
                            break;
                        }
                        let snapshot = {
                            let mut guard = prog_arc.lock().unwrap();
                            let Some(p) = guard.as_mut() else {
                                continue;
                            };
                            let now = Instant::now();
                            let dt = now.duration_since(last_time).as_secs_f64().max(0.1);
                            let inst_speed =
                                (p.copied_bytes.saturating_sub(last_bytes)) as f64 / dt;
                            let inst_fps =
                                (p.copied_files.saturating_sub(last_files)) as f64 / dt;
                            smooth_speed = if smooth_speed == 0.0 {
                                inst_speed
                            } else {
                                smooth_speed * 0.65 + inst_speed * 0.35
                            };
                            smooth_fps = if smooth_fps == 0.0 {
                                inst_fps
                            } else {
                                smooth_fps * 0.65 + inst_fps * 0.35
                            };
                            last_bytes = p.copied_bytes;
                            last_files = p.copied_files;
                            last_time = now;

                            p.elapsed_seconds = start_time.elapsed().as_secs_f64();
                            p.speed_bytes_per_sec = smooth_speed.max(0.0).round() as u64;
                            p.files_per_sec = smooth_fps.max(0.0).round() as u64;

                            if !p.scanning_total && !quiet_file_log {
                                if p.total_bytes > 0 {
                                    let pct =
                                        ((p.copied_bytes as f64 / p.total_bytes as f64) * 100.0)
                                            .min(99.9);
                                    p.percent = Some((pct * 10.0).round() / 10.0);
                                    if smooth_speed > 1024.0 && p.total_bytes > p.copied_bytes {
                                        p.eta_seconds = Some(
                                            ((p.total_bytes - p.copied_bytes) as f64
                                                / smooth_speed)
                                                .round()
                                                as u64,
                                        );
                                    } else {
                                        p.eta_seconds = None;
                                    }
                                } else if p.total_files > 0 {
                                    let pct =
                                        ((p.copied_files as f64 / p.total_files as f64) * 100.0)
                                            .min(99.9);
                                    p.percent = Some((pct * 10.0).round() / 10.0);
                                }
                            }
                            p.clone()
                        };
                        on_progress(snapshot);
                    }
                }
            });

            let wait_res = child.wait().await;
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            tick_stop.store(true, Ordering::SeqCst);
            let _ = tick_task.await;

            scan_cancelled.store(true, Ordering::SeqCst);
            current_pid.store(0, Ordering::SeqCst);
            running.store(false, Ordering::SeqCst);

            let elapsed = start_time.elapsed().as_secs_f64().max(0.1);
            let code = wait_res.ok().and_then(|s| s.code());

            let final_prog = {
                let mut guard = prog_arc.lock().unwrap();
                let Some(p) = guard.as_mut() else {
                    return;
                };
                p.elapsed_seconds = elapsed;
                p.exit_code = Some(code.unwrap_or(0));
                p.eta_seconds = Some(0);

                if user_cancelled.load(Ordering::Relaxed) {
                    p.status = "cancelled".to_string();
                } else if let Some(c) = code {
                    if (0..8).contains(&c) {
                        p.status = if p.failed_files > 0 {
                            "completed-with-errors".to_string()
                        } else {
                            "completed".to_string()
                        };
                        p.percent = Some(100.0);
                        if p.copied_bytes > 0 {
                            p.speed_bytes_per_sec = (p.copied_bytes as f64 / elapsed).round() as u64;
                        }
                        if p.copied_files > 0 {
                            p.files_per_sec = (p.copied_files as f64 / elapsed).round() as u64;
                        }
                    } else {
                        p.status = if p.copied_files > 0 {
                            "completed-with-errors".to_string()
                        } else {
                            "error".to_string()
                        };
                        if p.errors.is_empty() {
                            p.errors.push(format!("Robocopy exited with code {c}"));
                        }
                    }
                } else {
                    p.status = "error".to_string();
                }
                p.clone()
            };

            on_progress(final_prog.clone());
            on_finished(options, final_prog);
        });

        Ok(job_id)
    }
}

fn handle_robocopy_line(raw_line: &str, prog_arc: &Mutex<Option<TransferProgress>>) {
    let line = raw_line
        .replace(['\u{FEFF}', '\u{FFFD}'], "")
        .trim_end()
        .to_string();
    if line.trim().is_empty() {
        return;
    }

    if is_robocopy_error_line(&line) {
        if let Some(p) = prog_arc.lock().unwrap().as_mut() {
            p.failed_files += 1;
            if p.errors.len() < 100 {
                p.errors.push(line.trim().to_string());
            }
        }
        return;
    }

    if let Some((bytes, file_path)) = parse_robocopy_file_line(&line) {
        if let Some(p) = prog_arc.lock().unwrap().as_mut() {
            p.copied_files += 1;
            p.copied_bytes += bytes;
            p.current_file = file_path;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn transfer_service_copies_nested_chinese_files_via_robocopy() {
        assert_eq!(
            resolve_effective_destination(r"O:\GitRoot\UnrealEngine", r"J:\GitRoot", true),
            r"J:\GitRoot\UnrealEngine"
        );
        assert_eq!(
            resolve_effective_destination(
                r"O:\GitRoot\UnrealEngine",
                r"J:\GitRoot\UnrealEngine",
                true
            ),
            r"J:\GitRoot\UnrealEngine"
        );
        assert_eq!(
            resolve_effective_destination(r"O:\GitRoot\UnrealEngine", r"J:\GitRoot", false),
            r"J:\GitRoot"
        );
        assert_eq!(
            resolve_effective_destination(r"O:\", r"J:\Backup", true),
            r"J:\Backup"
        );

        let temp_root = std::env::temp_dir().join(format!("wvd-xfer-{}", Uuid::new_v4()));
        let src = temp_root.join("source");
        let dst = temp_root.join("dest");
        fs::create_dir_all(src.join("子目录")).unwrap();
        fs::write(src.join("a.txt"), "hello robocopy").unwrap();
        fs::write(src.join("子目录").join("测试文件.txt"), "a".repeat(4096)).unwrap();

        let opts = TransferOptions {
            source_path: src.to_string_lossy().to_string(),
            destination_path: dst.to_string_lossy().to_string(),
            include_source_folder: Some(false),
            mode: "diff".to_string(),
            preset: "smb-nas".to_string(),
            threads: 16,
            unbuffered_io: false,
            smb_compress: true,
            restartable: false,
            fat_time_tolerance: true,
            skip_acl: true,
            quiet_file_log: false,
            retry_count: 1,
            retry_wait_sec: 1,
            exclude_dirs: vec!["node_modules".to_string()],
        };

        let args = build_robocopy_args(&opts);
        assert!(args.iter().any(|a| a == "/MT:16"));
        assert!(args.iter().any(|a| a == "/FFT"));
        assert!(args.iter().any(|a| a == "/COMPRESS"));
        assert!(args.iter().any(|a| a == "/COPY:DAT"));

        let (tx, rx) = oneshot::channel::<TransferProgress>();
        let tx_cell = Arc::new(Mutex::new(Some(tx)));
        let svc = TransferService::new(
            Arc::new(|_| {}),
            Arc::new(move |_o, prog| {
                if let Some(sender) = tx_cell.lock().unwrap().take() {
                    let _ = sender.send(prog);
                }
            }),
        );

        let mut run_opts = opts;
        run_opts.smb_compress = false;
        svc.start(run_opts).await.unwrap();

        let final_prog = rx.await.unwrap();
        assert_eq!(final_prog.status, "completed");
        assert_eq!(final_prog.copied_files, 2);
        assert_eq!(fs::read_to_string(dst.join("a.txt")).unwrap(), "hello robocopy");
        assert_eq!(
            fs::read_to_string(dst.join("子目录").join("测试文件.txt"))
                .unwrap()
                .len(),
            4096
        );

        let _ = fs::remove_dir_all(&temp_root);
    }
}
