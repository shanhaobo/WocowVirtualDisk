use crate::helper_client::CREATE_NO_WINDOW;
use crate::paths::{ensure_helper_binary, get_helper_dir, EMBEDDED_HELPER_EXE};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

pub const DEFAULT_SMB_USER: &str = "wocow_smb";

const RESERVED_SMB_USERS: &[&str] = &[
    "administrator",
    "admin",
    "guest",
    "defaultaccount",
    "wdagutilityaccount",
    "system",
    "localservice",
    "networkservice",
    "everyone",
    "users",
    "authenticated users",
    "anonymous",
    "krbtgt",
    "none",
    "homegroupuser$",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmbAuth {
    CurrentUser,
    Custom { username: String, password: String },
}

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

pub fn validate_credentials(username: &str, password: &str) -> Result<String, String> {
    let trimmed = username.trim();
    let user = if trimmed.is_empty() {
        DEFAULT_SMB_USER
    } else {
        trimmed
    };
    if user.len() > 20
        || !user
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        || user.chars().all(|c| c.is_ascii_digit())
    {
        return Err(
            "SMB 专用用户名须为 1–20 位字母、数字、下划线或连字符，且不能全为数字".into(),
        );
    }
    if RESERVED_SMB_USERS
        .iter()
        .any(|r| r.eq_ignore_ascii_case(user))
    {
        return Err(format!(
            "SMB 专用用户名 \"{user}\" 为系统保留名称，请使用其他名称（如 {DEFAULT_SMB_USER}）"
        ));
    }
    if std::env::var("COMPUTERNAME")
        .ok()
        .is_some_and(|c| c.eq_ignore_ascii_case(user))
    {
        return Err(format!(
            "SMB 专用用户名不能与计算机名相同，请使用其他名称（如 {DEFAULT_SMB_USER}）"
        ));
    }
    if std::env::var("USERNAME")
        .ok()
        .is_some_and(|u| u.eq_ignore_ascii_case(user))
    {
        return Err(format!(
            "SMB 专用用户名不能与当前 Windows 登录账户同名，请使用独立名称（如 {DEFAULT_SMB_USER}），或切换为「当前 Windows 账户」模式"
        ));
    }
    if password.is_empty() || password.chars().count() > 127 {
        return Err(
            "请设置 1–127 位的 SMB 独立访问密码（Windows 默认禁止空密码通过局域网访问 SMB）"
                .into(),
        );
    }
    Ok(user.to_string())
}

pub struct SmbLease {
    pipe: BufReader<NamedPipeServer>,
    pub account: String,
    pub auth: SmbAuth,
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
    pub async fn start(
        name: &str,
        path: &str,
        read_only: bool,
        auth: &SmbAuth,
    ) -> Result<Self, String> {
        validate_name(name)?;
        let (handshake, normalized_auth) = match auth {
            SmbAuth::CurrentUser => ("CALLER\n".to_string(), SmbAuth::CurrentUser),
            SmbAuth::Custom { username, password } => {
                let valid_user = validate_credentials(username, password)?;
                (
                    format!(
                        "CUSTOM {} {}\n",
                        STANDARD.encode(&valid_user),
                        STANDARD.encode(password)
                    ),
                    SmbAuth::Custom {
                        username: valid_user,
                        password: password.clone(),
                    },
                )
            }
        };
        let id = Uuid::new_v4().to_string();
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(format!(r"\\.\pipe\WVD-SMB-{id}"))
            .map_err(|e| e.to_string())?;
        #[cfg(test)]
        if std::env::var("WVD_LIVE_SMB_TEST").as_deref() != Ok("1") {
            return Self::simulated(&id, pipe, &handshake, normalized_auth).await;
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
        let mut pipe = pipe;
        pipe.write_all(handshake.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        pipe.flush().await.map_err(|e| e.to_string())?;
        let mut pipe = BufReader::new(pipe);
        let account = response(&mut pipe).await?;
        if account.is_empty() {
            return Err("Missing SMB account".into());
        }
        Ok(Self {
            pipe,
            account,
            auth: normalized_auth,
        })
    }

    // Exercise the same local pipe handshake without requesting UAC or
    // publishing a real directory on the test machine.
    #[cfg(test)]
    async fn simulated(
        id: &str,
        mut pipe: NamedPipeServer,
        handshake: &str,
        auth: SmbAuth,
    ) -> Result<Self, String> {
        use tokio::io::AsyncReadExt;
        use tokio::net::windows::named_pipe::ClientOptions;
        let client = ClientOptions::new()
            .open(format!(r"\\.\pipe\WVD-SMB-{id}"))
            .unwrap();
        pipe.connect().await.unwrap();
        tokio::spawn(async move {
            let mut reader = BufReader::new(client);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let trimmed = line.trim_end();
            let reply_account = if let Some(rest) = trimmed.strip_prefix("CUSTOM ") {
                let user_b64 = rest.split_whitespace().next().unwrap();
                let user = String::from_utf8(STANDARD.decode(user_b64).unwrap()).unwrap();
                format!(r"TEST\{user}")
            } else {
                r"TEST\user".to_string()
            };
            reader
                .get_mut()
                .write_all(format!("OK {reply_account}\r\n").as_bytes())
                .await
                .unwrap();
            if reader.read_u8().await.is_ok() {
                reader.get_mut().write_all(b"OK\r\n").await.unwrap();
            }
        });
        pipe.write_all(handshake.as_bytes()).await.unwrap();
        pipe.flush().await.unwrap();
        let mut pipe = BufReader::new(pipe);
        let account = response(&mut pipe).await?;
        Ok(Self {
            pipe,
            account,
            auth,
        })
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

    #[test]
    fn custom_smb_credentials_validate_username_and_non_empty_password() {
        assert_eq!(
            validate_credentials("", "Abc12345").unwrap(),
            DEFAULT_SMB_USER
        );
        assert_eq!(
            validate_credentials("  my_smb-1 ", "Pass1234").unwrap(),
            "my_smb-1"
        );
        for bad_user in [
            "Administrator",
            "guest",
            "12345",
            "bad/user",
            "bad user",
            &"a".repeat(21),
        ] {
            assert!(
                validate_credentials(bad_user, "Abc12345").is_err(),
                "{bad_user}"
            );
        }
        assert!(validate_credentials("wocow_smb", "").is_err());
    }
}
