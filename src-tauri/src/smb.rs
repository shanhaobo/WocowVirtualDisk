use crate::helper_client::CREATE_NO_WINDOW;
use crate::paths::{ensure_helper_binary, get_helper_dir, EMBEDDED_HELPER_EXE};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

pub fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name.trim() != name
        || name.encode_utf16().count() > 80
        || name.ends_with(['$', '.'])
        || name
            .chars()
            .any(|c| c.is_control() || "\\/:*?\"<>|,;+=[]".contains(c))
    {
        return Err(
            "SMB 共享名须为 1–80 个字符，不能包含路径分隔符、保留符号或以 $、句点结尾".into(),
        );
    }
    Ok(())
}

pub struct SmbLease {
    pipe: BufReader<NamedPipeServer>,
    pub account: String,
}

async fn response(pipe: &mut BufReader<NamedPipeServer>) -> Result<String, String> {
    let mut line = String::new();
    timeout(Duration::from_secs(30), pipe.read_line(&mut line))
        .await
        .map_err(|_| "SMB helper timed out".to_string())?
        .map_err(|e| e.to_string())?;
    match line.trim_end() {
        "OK" => Ok(String::new()),
        "" => Err("SMB helper disconnected".into()),
        s if s.starts_with("OK ") => Ok(s[3..].to_string()),
        s => Err(format!("SMB: {}", s.trim_start_matches("ERROR "))),
    }
}

impl SmbLease {
    pub async fn start(name: &str, path: &str, read_only: bool) -> Result<Self, String> {
        validate_name(name)?;
        let id = Uuid::new_v4().to_string();
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(format!(r"\\.\pipe\WVD-SMB-{id}"))
            .map_err(|e| e.to_string())?;
        #[cfg(test)]
        if std::env::var("WVD_LIVE_SMB_TEST").as_deref() != Ok("1") {
            return Self::simulated(&id, pipe).await;
        }
        // An older installed disk helper may still be running. Use a separate
        // copy for the lifetime of SMB shares, without replacing that service.
        let exe = ensure_helper_binary(&get_helper_dir().join("smb"));
        if std::fs::read(&exe).map_err(|e| e.to_string())? != EMBEDDED_HELPER_EXE {
            return Err("SMB helper is in use by another version".into());
        }
        let mut relay = Command::new(exe)
            .args([
                "--elevate",
                "--smb-lease",
                &id,
                "--share-name",
                &STANDARD.encode(name),
                "--share-path",
                &STANDARD.encode(path),
                "--mode",
                if read_only { "read" } else { "change" },
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
        tokio::select! {
            result = pipe.connect() => result.map_err(|e| e.to_string())?,
            code = relay.wait() => return Err(format!("SMB 启动失败或已取消管理员授权 ({:?})", code.ok().and_then(|s| s.code()))),
            _ = tokio::time::sleep(Duration::from_secs(120)) => return Err("SMB 管理员授权超时".into()),
        }
        let mut pipe = BufReader::new(pipe);
        let account = response(&mut pipe).await?;
        if account.is_empty() {
            return Err("Missing SMB account".into());
        }
        Ok(Self { pipe, account })
    }

    // Exercise the same local pipe handshake without requesting UAC or
    // publishing a real directory on the test machine.
    #[cfg(test)]
    async fn simulated(id: &str, pipe: NamedPipeServer) -> Result<Self, String> {
        use tokio::io::AsyncReadExt;
        use tokio::net::windows::named_pipe::ClientOptions;
        let mut client = ClientOptions::new()
            .open(format!(r"\\.\pipe\WVD-SMB-{id}"))
            .unwrap();
        pipe.connect().await.unwrap();
        tokio::spawn(async move {
            client.write_all(b"OK TEST\\user\r\n").await.unwrap();
            if client.read_u8().await.is_ok() {
                client.write_all(b"OK\r\n").await.unwrap();
            }
        });
        let mut pipe = BufReader::new(pipe);
        let account = response(&mut pipe).await?;
        Ok(Self { pipe, account })
    }

    pub async fn stop(&mut self) -> Result<(), String> {
        self.pipe
            .get_mut()
            .write_all(&[1])
            .await
            .map_err(|e| e.to_string())?;
        response(&mut self.pipe).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_names_are_single_non_admin_components() {
        for invalid in [
            "",
            " ",
            " test",
            "IPC$",
            "C$",
            "foo.",
            "a/b",
            "a\\b",
            "x:y",
            "a\nb",
            &"x".repeat(81),
        ] {
            assert!(validate_name(invalid).is_err(), "{invalid}");
        }
        assert!(validate_name("游戏资料 MHW").is_ok());
    }
}
