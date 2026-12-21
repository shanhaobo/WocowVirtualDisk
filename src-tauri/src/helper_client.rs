use crate::models::HelperStatus;
use crate::paths::ensure_helper_binary;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;
use tokio::process::Command;
use tokio::time::{sleep, timeout};
use uuid::Uuid;

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const PIPE_NAME: &str = "WocowVirtualDiskHelper";
pub const PIPE_PATH: &str = r"\\.\pipe\WocowVirtualDiskHelper";
pub const TASK_NAME: &str = "WocowVirtualDiskHelper";
pub const EXPECTED_HELPER_VERSION: &str = "1.2.2";

#[derive(Debug, Deserialize)]
struct HelperResponse<T> {
    ok: bool,
    data: Option<T>,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PingData {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default, rename = "isAdmin")]
    #[allow(dead_code)]
    pub is_admin: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceStatusData {
    installed: Option<bool>,
    registered_helper_dir: Option<String>,
}

pub struct HelperClient {
    helper_dir: PathBuf,
    config_path: PathBuf,
    last_error: RwLock<Option<String>>,
    cached_status: RwLock<Option<HelperStatus>>,
}

impl HelperClient {
    pub fn new(helper_dir: PathBuf, config_path: PathBuf) -> Self {
        let client = Self {
            helper_dir,
            config_path,
            last_error: RwLock::new(None),
            cached_status: RwLock::new(None),
        };
        let _ = client.sync_helper_binary();
        client
    }

    pub fn helper_dir_str(&self) -> String {
        self.helper_dir.to_string_lossy().to_string()
    }

    pub fn sync_helper_binary(&self) -> PathBuf {
        ensure_helper_binary(&self.helper_dir)
    }

    pub fn default_status(&self) -> HelperStatus {
        HelperStatus {
            installed: false,
            running: false,
            mode: "uac-fallback".to_string(),
            task_name: TASK_NAME.to_string(),
            helper_dir: self.helper_dir_str(),
            registered_helper_dir: None,
            path_mismatch: false,
            pipe_name: PIPE_NAME.to_string(),
            version: None,
            last_error: self.last_error.read().unwrap().clone(),
        }
    }

    pub fn get_cached_status(&self) -> HelperStatus {
        self.cached_status
            .read()
            .unwrap()
            .clone()
            .unwrap_or_else(|| self.default_status())
    }

    async fn get_current_user_sid(&self) -> String {
        let output = timeout(
            Duration::from_secs(5),
            Command::new("whoami")
                .args(["/user", "/fo", "csv", "/nh"])
                .creation_flags(CREATE_NO_WINDOW)
                .output(),
        )
        .await;

        if let Ok(Ok(out)) = output {
            let text = String::from_utf8_lossy(&out.stdout);
            for part in text.split(|c: char| c == '"' || c == ',' || c.is_whitespace()) {
                if part.starts_with("S-1-5-")
                    && part.chars().all(|c| c.is_ascii_digit() || c == '-' || c == 'S')
                {
                    return part.to_string();
                }
            }
        }
        String::new()
    }

    pub async fn call_pipe<T: DeserializeOwned>(
        &self,
        action: &str,
        payload: Value,
        timeout_ms: u64,
    ) -> Result<T, PipeCallError> {
        let fut = async {
            let mut pipe = None;
            for _ in 0..8 {
                match ClientOptions::new().open(PIPE_PATH) {
                    Ok(client) => {
                        pipe = Some(client);
                        break;
                    }
                    Err(e) if e.raw_os_error() == Some(231) => {
                        // ERROR_PIPE_BUSY: wait briefly and retry
                        sleep(Duration::from_millis(25)).await;
                    }
                    Err(e) => {
                        let code = e.raw_os_error();
                        if code == Some(2) || e.kind() == std::io::ErrorKind::NotFound {
                            return Err(PipeCallError::NotAvailable(e.to_string()));
                        }
                        return Err(PipeCallError::NotAvailable(e.to_string()));
                    }
                }
            }

            let mut client = pipe.ok_or_else(|| {
                PipeCallError::NotAvailable("Helper pipe busy".to_string())
            })?;

            let req = json!({
                "id": Uuid::new_v4().to_string(),
                "action": action,
                "payload": payload,
            });
            let mut line = serde_json::to_string(&req)
                .map_err(|e| PipeCallError::Operation(e.to_string()))?;
            line.push('\n');

            client
                .write_all(line.as_bytes())
                .await
                .map_err(|e| PipeCallError::NotAvailable(e.to_string()))?;
            client
                .flush()
                .await
                .map_err(|e| PipeCallError::NotAvailable(e.to_string()))?;

            let mut reader = BufReader::new(client);
            let mut resp_line = String::new();
            let n = reader
                .read_line(&mut resp_line)
                .await
                .map_err(|e| PipeCallError::Operation(format!("Pipe read error: {e}")))?;

            if n == 0 {
                return Err(PipeCallError::Operation(
                    "Helper pipe connection closed unexpectedly".to_string(),
                ));
            }

            let trimmed = resp_line.trim().trim_start_matches('\u{FEFF}');
            let parsed: HelperResponse<T> = serde_json::from_str(trimmed)
                .map_err(|e| PipeCallError::Operation(format!("Invalid helper response: {e}")))?;
            if !parsed.ok {
                return Err(PipeCallError::Operation(
                    parsed
                        .error
                        .unwrap_or_else(|| "Helper service operation failed".to_string()),
                ));
            }
            match parsed.data {
                Some(data) => Ok(data),
                None => serde_json::from_value(Value::Null).map_err(|e| {
                    PipeCallError::Operation(format!("Missing data in helper response: {e}"))
                }),
            }
        };

        timeout(Duration::from_millis(timeout_ms), fut)
            .await
            .map_err(|_| PipeCallError::Operation(format!("Helper service timed out ({action})")))?
    }

    async fn run_helper_binary<T: DeserializeOwned>(
        &self,
        args: &[String],
        elevated: bool,
        timeout_ms: u64,
    ) -> Result<T, String> {
        let exe = self.sync_helper_binary();
        let out_file = std::env::temp_dir().join(format!("wvd-out-{}.json", Uuid::new_v4()));

        let mut full_args: Vec<String> = Vec::new();
        if elevated {
            full_args.push("--elevate".to_string());
        }
        full_args.extend(args.iter().cloned());
        full_args.push("--out".to_string());
        full_args.push(out_file.to_string_lossy().to_string());

        let run_res = timeout(
            Duration::from_millis(timeout_ms),
            Command::new(&exe)
                .args(&full_args)
                .creation_flags(CREATE_NO_WINDOW)
                .output(),
        )
        .await;

        let result = match run_res {
            Err(_) => Err("Helper process timed out".to_string()),
            Ok(Err(e)) => {
                if !out_file.exists() {
                    Err(format!("Failed to launch helper: {e}"))
                } else {
                    Self::parse_out_file(&out_file)
                }
            }
            Ok(Ok(_)) => {
                if !out_file.exists() {
                    Err("Operation was cancelled or did not return a result (UAC cancelled)."
                        .to_string())
                } else {
                    Self::parse_out_file(&out_file)
                }
            }
        };

        let _ = fs::remove_file(&out_file);
        result
    }

    fn parse_out_file<T: DeserializeOwned>(out_file: &PathBuf) -> Result<T, String> {
        let raw = fs::read_to_string(out_file)
            .map_err(|e| format!("Failed to read helper output: {e}"))?;
        let clean = raw.trim().trim_start_matches('\u{FEFF}');
        let parsed: HelperResponse<T> = serde_json::from_str(clean)
            .map_err(|e| format!("Invalid helper JSON output: {e}"))?;
        if !parsed.ok {
            return Err(parsed
                .error
                .unwrap_or_else(|| "Disk operation failed".to_string()));
        }
        match parsed.data {
            Some(data) => Ok(data),
            None => serde_json::from_value(Value::Null)
                .map_err(|e| format!("Missing helper output data: {e}")),
        }
    }

    pub async fn ping(&self) -> Option<PingData> {
        self.call_pipe::<PingData>("ping", json!({}), 1500)
            .await
            .ok()
    }

    pub async fn get_status(&self) -> HelperStatus {
        let ping_res = self.ping().await;
        let running = ping_res.is_some();
        let version = ping_res.and_then(|p| p.version);

        let mut installed = false;
        let mut registered_helper_dir: Option<String> = None;

        if let Ok(data) = self
            .run_helper_binary::<ServiceStatusData>(
                &[
                    "--service-status".to_string(),
                    "--task".to_string(),
                    TASK_NAME.to_string(),
                ],
                false,
                8_000,
            )
            .await
        {
            installed = data.installed.unwrap_or(false);
            registered_helper_dir = data.registered_helper_dir.filter(|s| !s.is_empty());
        }

        let norm_expected = self
            .helper_dir_str()
            .trim_end_matches('\\')
            .to_lowercase();
        let norm_registered = registered_helper_dir
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('\\')
            .to_lowercase();

        let path_mismatch =
            installed && !norm_registered.is_empty() && norm_registered != norm_expected;
        let version_mismatch =
            running && version.as_deref() != Some(EXPECTED_HELPER_VERSION);

        let status = HelperStatus {
            installed,
            running,
            mode: if running {
                "service".to_string()
            } else {
                "uac-fallback".to_string()
            },
            task_name: TASK_NAME.to_string(),
            helper_dir: self.helper_dir_str(),
            registered_helper_dir,
            path_mismatch: path_mismatch || version_mismatch,
            pipe_name: PIPE_NAME.to_string(),
            version,
            last_error: self.last_error.read().unwrap().clone(),
        };

        *self.cached_status.write().unwrap() = Some(status.clone());
        status
    }

    pub async fn install_or_repair_helper(&self) -> Result<HelperStatus, String> {
        let _ = self.call_pipe::<Value>("shutdown", json!({}), 1500).await;
        sleep(Duration::from_millis(300)).await;

        let deployed_exe = self.sync_helper_binary();
        let sid = self.get_current_user_sid().await;

        let mut args = vec![
            "--service-install".to_string(),
            "--task".to_string(),
            TASK_NAME.to_string(),
            "--helper-exe".to_string(),
            deployed_exe.to_string_lossy().to_string(),
            "--config".to_string(),
            self.config_path.to_string_lossy().to_string(),
            "--pipe".to_string(),
            PIPE_NAME.to_string(),
        ];
        if !sid.is_empty() {
            args.push("--allowed-sid".to_string());
            args.push(sid);
        }

        if let Err(err) = self.run_helper_binary::<Value>(&args, true, 60_000).await {
            *self.last_error.write().unwrap() = Some(err.clone());
            return Err(err);
        }
        *self.last_error.write().unwrap() = None;

        for _ in 0..16 {
            if self.ping().await.is_some() {
                break;
            }
            sleep(Duration::from_millis(250)).await;
        }

        Ok(self.get_status().await)
    }

    pub async fn uninstall_helper(&self) -> Result<HelperStatus, String> {
        let _ = self.call_pipe::<Value>("shutdown", json!({}), 1500).await;
        sleep(Duration::from_millis(200)).await;

        self.run_helper_binary::<Value>(
            &[
                "--service-uninstall".to_string(),
                "--task".to_string(),
                TASK_NAME.to_string(),
            ],
            true,
            30_000,
        )
        .await?;

        Ok(self.get_status().await)
    }

    pub async fn invoke<T: DeserializeOwned, P: Serialize>(
        &self,
        action: &str,
        payload: &P,
        requires_elevation: bool,
        timeout_ms: u64,
    ) -> Result<T, String> {
        let payload_val = serde_json::to_value(payload).unwrap_or_else(|_| json!({}));

        match self.call_pipe::<T>(action, payload_val.clone(), timeout_ms).await {
            Ok(v) => Ok(v),
            Err(PipeCallError::Operation(msg)) => Err(msg),
            Err(PipeCallError::NotAvailable(_)) => {
                let payload_file =
                    std::env::temp_dir().join(format!("wvd-payload-{}.json", Uuid::new_v4()));
                let json_text = serde_json::to_string(&payload_val)
                    .map_err(|e| format!("Failed to serialize payload: {e}"))?;
                fs::write(&payload_file, json_text.as_bytes())
                    .map_err(|e| format!("Failed to write payload file: {e}"))?;

                let args = vec![
                    "--action".to_string(),
                    action.to_string(),
                    "--payload".to_string(),
                    payload_file.to_string_lossy().to_string(),
                ];
                let res = self
                    .run_helper_binary::<T>(&args, requires_elevation, timeout_ms)
                    .await;
                let _ = fs::remove_file(&payload_file);
                res
            }
        }
    }
}

pub enum PipeCallError {
    NotAvailable(String),
    Operation(String),
}

/// Synchronous helper pipe call for background worker threads (e.g. SQLite indexing of silent preview volumes).
pub fn call_pipe_sync<T: DeserializeOwned>(
    action: &str,
    payload: Value,
) -> Result<T, String> {
    use std::fs::OpenOptions;
    use std::io::{BufRead, BufReader as StdBufReader, Write};

    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(PIPE_PATH)
        .map_err(|e| format!("Failed to open helper pipe: {e}"))?;

    let req = json!({
        "id": format!("idx-{}", Uuid::new_v4()),
        "action": action,
        "payload": payload,
    });
    let mut line = serde_json::to_string(&req).map_err(|e| e.to_string())?;
    line.push('\n');

    file.write_all(line.as_bytes())
        .map_err(|e| format!("Pipe write failed: {e}"))?;
    file.flush()
        .map_err(|e| format!("Pipe flush failed: {e}"))?;

    let mut reader = StdBufReader::new(file);
    let mut resp = String::new();
    let n = reader
        .read_line(&mut resp)
        .map_err(|e| format!("Pipe read failed: {e}"))?;
    if n == 0 {
        return Err("Helper pipe connection closed unexpectedly".to_string());
    }

    let parsed: HelperResponse<T> = serde_json::from_str(resp.trim().trim_start_matches('\u{FEFF}'))
        .map_err(|e| format!("Invalid helper response: {e}"))?;
    if !parsed.ok {
        return Err(parsed
            .error
            .unwrap_or_else(|| "Helper operation failed".to_string()));
    }
    match parsed.data {
        Some(data) => Ok(data),
        None => serde_json::from_value(Value::Null).map_err(|e| e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn helper_inspect_all_returns_valid_json_and_drive_letters() {
        let dir = std::env::temp_dir().join(format!("wvd-helper-test-{}", Uuid::new_v4()));
        let cfg = dir.join("config.json");
        let client = HelperClient::new(dir.join("helper"), cfg);

        let res: Value = client
            .invoke(
                "inspectAll",
                &json!({ "knownPaths": [] }),
                false,
                20_000,
            )
            .await
            .expect("WocowDiskHelper.exe inspectAll failed");

        assert!(res.get("disks").and_then(|v| v.as_array()).is_some());
        let letters = res
            .get("availableDriveLetters")
            .and_then(|v| v.as_array())
            .expect("availableDriveLetters missing");
        assert!(!letters.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
