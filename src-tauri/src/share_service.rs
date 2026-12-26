use crate::models::{normalize_disk_id, ActiveShareInfo};
use base64::Engine;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::header::{
    ACCEPT_RANGES, ALLOW, AUTHORIZATION, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, ETAG, LAST_MODIFIED, RANGE, WWW_AUTHENTICATE,
};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::collections::HashMap;
use std::fs;
use std::io::SeekFrom;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::task::{Context, Poll};
use std::time::UNIX_EPOCH;
use tokio::fs::File;
use tokio::io::{AsyncRead, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

type RespBody = BoxBody<Bytes, std::io::Error>;

#[derive(Clone)]
struct ShareContext {
    disk_name: String,
    root_dir: PathBuf,
    read_only: bool,
    username: String,
    password: String,
}

struct WebDav {
    port: u16,
    context: Arc<RwLock<Arc<ShareContext>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for WebDav {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl WebDav {
    fn serve(listener: TcpListener, port: u16, ctx: Arc<ShareContext>) -> Self {
        let context = Arc::new(RwLock::new(ctx));
        let shared = context.clone();
        let task = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let current = shared.clone();
                        connections.spawn(async move {
                            let svc = service_fn(move |req| {
                                let ctx = current.read().unwrap().clone();
                                async move { Ok::<_, std::convert::Infallible>(handle_request(req, ctx).await) }
                            });
                            let _ = http1::Builder::new().keep_alive(true)
                                .serve_connection(TokioIo::new(stream), svc).await;
                        });
                    }
                }
            }
        });
        Self {
            port,
            context,
            task,
        }
    }
}

#[derive(Default)]
struct RunningShare {
    dav: Option<WebDav>,
    smb: Option<crate::smb::SmbLease>,
}

pub struct ShareService {
    // Snapshots stay synchronous while UAC and network operations run.
    active: RwLock<HashMap<String, ActiveShareInfo>>,
    running: tokio::sync::Mutex<HashMap<String, RunningShare>>,
}

impl ShareService {
    pub fn new() -> Self {
        Self {
            active: RwLock::new(HashMap::new()),
            running: tokio::sync::Mutex::new(HashMap::new()),
        }
    }

    pub fn get_active_share(&self, disk_id: &str) -> Option<ActiveShareInfo> {
        self.active
            .read()
            .unwrap()
            .get(&normalize_disk_id(disk_id))
            .cloned()
    }

    pub fn get_all_active(&self) -> HashMap<String, ActiveShareInfo> {
        self.active.read().unwrap().clone()
    }

    pub fn get_all_active_list(&self) -> Vec<ActiveShareInfo> {
        let mut list: Vec<_> = self.active.read().unwrap().values().cloned().collect();
        list.sort_by_key(|s| s.port);
        list
    }

    pub async fn stop_share(&self, disk_id: &str) -> Result<(), String> {
        let key = normalize_disk_id(disk_id);
        let mut running = self.running.lock().await;
        if let Some(smb) = running.get_mut(&key).and_then(|r| r.smb.as_mut()) {
            smb.stop().await?;
        }
        if let Some(mut dav) = running.remove(&key).and_then(|r| r.dav) {
            dav.task.abort();
            let _ = (&mut dav.task).await;
        }
        self.active.write().unwrap().remove(&key);
        Ok(())
    }

    pub async fn stop_all(&self) {
        let mut running = self.running.lock().await;
        for (_, mut entry) in running.drain() {
            if let Some(ref mut smb) = entry.smb {
                if let Err(e) = smb.stop().await {
                    eprintln!("SMB shutdown: {e}");
                }
            }
        }
        self.active.write().unwrap().clear();
    }

    pub async fn start_share(
        &self,
        share_id: String,
        disk_id: Option<String>,
        display_name: String,
        root_path: String,
        port: u16,
        read_only: bool,
        username: String,
        password: String,
        protocols: crate::models::ShareProtocols,
        auto_port: bool,
    ) -> Result<ActiveShareInfo, String> {
        let key = normalize_disk_id(&share_id);
        let root_dir = PathBuf::from(&root_path);
        if !root_dir.is_dir() {
            return Err(format!("共享根目录不可访问: {root_path}"));
        }
        if !protocols.webdav && protocols.smb_name.is_none() {
            return Err("请选择 SMB 或 WebDAV".into());
        }
        if let Some(name) = &protocols.smb_name {
            crate::smb::validate_name(name)?;
        }
        let smb_auth = if protocols.smb_name.is_some() {
            match (&protocols.smb_username, &protocols.smb_password) {
                (_, Some(pwd)) if !pwd.is_empty() => {
                    let raw_user = protocols
                        .smb_username
                        .as_deref()
                        .unwrap_or(crate::smb::DEFAULT_SMB_USER);
                    let clean_user = crate::smb::validate_credentials(raw_user, pwd)?;
                    crate::smb::SmbAuth::Custom {
                        username: clean_user,
                        password: pwd.clone(),
                    }
                }
                (Some(_), _) | (_, Some(_)) => {
                    return Err(
                        "请设置 SMB 独立访问密码（Windows 默认禁止空密码通过局域网访问 SMB）"
                            .into(),
                    );
                }
                (None, None) => crate::smb::SmbAuth::CurrentUser,
            }
        } else {
            crate::smb::SmbAuth::CurrentUser
        };

        let mut running = self.running.lock().await;
        let previous = self.get_active_share(&key);
        let existing_port = running
            .get(&key)
            .and_then(|r| r.dav.as_ref())
            .map(|d| d.port);
        // Reserve the HTTP port before changing either protocol. Reuse the live
        // listener when enabling SMB so existing downloads can finish.
        let listener = if protocols.webdav && existing_port != Some(port) {
            let address = if cfg!(test) {
                Ipv4Addr::LOCALHOST
            } else {
                Ipv4Addr::UNSPECIFIED
            };
            let bind = |p| TcpListener::bind(SocketAddr::new(IpAddr::V4(address), p));
            let socket = match bind(port).await {
                Ok(s) => s,
                Err(e) if auto_port && port != 0 && e.kind() == std::io::ErrorKind::AddrInUse => {
                    bind(0).await.map_err(|e| e.to_string())?
                }
                Err(e) => return Err(format!("WebDAV 端口 {port}: {e}")),
            };
            let actual = socket.local_addr().map_err(|e| e.to_string())?.port();
            Some((socket, actual))
        } else {
            None
        };

        let prev_smb_auth = running
            .get(&key)
            .and_then(|r| r.smb.as_ref())
            .map(|s| &s.auth);
        let same_name = previous
            .as_ref()
            .and_then(|p| p.protocols.smb_name.as_ref())
            .zip(protocols.smb_name.as_ref())
            .is_some_and(|(a, b)| a.to_lowercase() == b.to_lowercase());
        let reuse_smb = same_name
            && prev_smb_auth == Some(&smb_auth)
            && previous
                .as_ref()
                .is_some_and(|p| p.read_only == read_only && p.root_path == root_path);
        if !reuse_smb {
            // For a rename, provision the new name before releasing the old one.
            let mut next = match &protocols.smb_name {
                Some(name) if !same_name => {
                    Some(crate::smb::SmbLease::start(name, &root_path, read_only, &smb_auth).await?)
                }
                _ => None,
            };
            if let Some(old) = running.get_mut(&key).and_then(|r| r.smb.as_mut()) {
                old.stop().await?;
            }
            if same_name {
                // Windows requires a unique share name. Reflect a failed permission
                // change accurately, retaining any independently running WebDAV.
                running.get_mut(&key).unwrap().smb = None;
                let name = protocols.smb_name.as_deref().unwrap();
                match crate::smb::SmbLease::start(name, &root_path, read_only, &smb_auth).await {
                    Ok(lease) => next = Some(lease),
                    Err(e) => {
                        let mut active = self.active.write().unwrap();
                        if existing_port.is_none() {
                            active.remove(&key);
                            running.remove(&key);
                        } else if let Some(info) = active.get_mut(&key) {
                            info.protocols.smb_name = None;
                            info.protocols.smb_username = None;
                            info.protocols.smb_password = None;
                            info.smb_account = None;
                            info.urls.retain(|u| u.starts_with("http://"));
                        }
                        return Err(e);
                    }
                }
            }
            running.entry(key.clone()).or_default().smb = next;
        }
        if protocols.smb_name.is_some() {
            if let crate::smb::SmbAuth::Custom {
                ref username,
                ref password,
            } = smb_auth
            {
                for (other_k, other_run) in running.iter_mut() {
                    if other_k != &key {
                        if let Some(ref mut lease) = other_run.smb {
                            if let crate::smb::SmbAuth::Custom {
                                username: ref u,
                                password: ref mut p,
                            } = lease.auth
                            {
                                if u.eq_ignore_ascii_case(username) {
                                    *p = password.clone();
                                }
                            }
                        }
                    }
                }
                let mut active_guard = self.active.write().unwrap();
                for (other_k, other_info) in active_guard.iter_mut() {
                    if other_k != &key
                        && other_info
                            .protocols
                            .smb_username
                            .as_deref()
                            .is_some_and(|u| u.eq_ignore_ascii_case(username))
                    {
                        other_info.protocols.smb_password = Some(password.clone());
                    }
                }
            }
        }
        let current = running.entry(key.clone()).or_default();
        let clean_user = if username.trim().is_empty() {
            "wocow".to_string()
        } else {
            username.trim().to_string()
        };
        let active_protocols = match (&protocols.smb_name, &smb_auth) {
            (Some(name), crate::smb::SmbAuth::Custom { username, password }) => {
                crate::models::ShareProtocols {
                    webdav: protocols.webdav,
                    smb_name: Some(name.clone()),
                    smb_username: Some(username.clone()),
                    smb_password: Some(password.clone()),
                }
            }
            (Some(name), crate::smb::SmbAuth::CurrentUser) => crate::models::ShareProtocols {
                webdav: protocols.webdav,
                smb_name: Some(name.clone()),
                smb_username: None,
                smb_password: None,
            },
            (None, _) => crate::models::ShareProtocols {
                webdav: protocols.webdav,
                smb_name: None,
                smb_username: None,
                smb_password: None,
            },
        };
        let auth_enabled =
            (protocols.webdav && !password.is_empty()) || active_protocols.smb_password.is_some();
        if protocols.webdav {
            let ctx = Arc::new(ShareContext {
                disk_name: display_name.clone(),
                root_dir,
                read_only,
                username: clean_user.clone(),
                password,
            });
            if let Some((socket, actual)) = listener {
                current.dav = Some(WebDav::serve(socket, actual, ctx));
            } else if let Some(dav) = &current.dav {
                *dav.context.write().unwrap() = ctx;
            }
        } else {
            if let Some(mut dav) = current.dav.take() {
                dav.task.abort();
                let _ = (&mut dav.task).await;
            }
        }
        let actual_port = current.dav.as_ref().map_or(port, |d| d.port);
        let mut urls = Vec::new();
        if let Some(name) = &active_protocols.smb_name {
            urls.extend(build_smb_urls(name));
        }
        if active_protocols.webdav {
            urls.extend(build_share_urls(actual_port));
        }
        let info = ActiveShareInfo {
            id: key.clone(),
            name: display_name,
            root_path,
            disk_id,
            protocols: active_protocols,
            smb_account: current.smb.as_ref().map(|s| s.account.clone()),
            port: actual_port,
            read_only,
            auth_enabled,
            username: clean_user,
            urls,
            started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        };
        self.active.write().unwrap().insert(key, info.clone());
        Ok(info)
    }
}

fn load_adapter_driver_descriptions() -> HashMap<String, String> {
    let mut map = HashMap::new();
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_LOCAL_MACHINE;
        use winreg::RegKey;

        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let class_path =
            r"SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}";
        let net_base =
            r"SYSTEM\CurrentControlSet\Control\Network\{4D36E972-E325-11CE-BFC1-08002BE10318}";
        if let Ok(class_key) = hklm.open_subkey(class_path) {
            for sub in class_key.enum_keys().flatten() {
                let Ok(adapter_key) = class_key.open_subkey(&sub) else {
                    continue;
                };
                let Ok(cfg_id) = adapter_key.get_value::<String, _>("NetCfgInstanceId") else {
                    continue;
                };
                let driver_desc = adapter_key
                    .get_value::<String, _>("DriverDesc")
                    .unwrap_or_default();
                let conn_path = format!(r"{net_base}\{cfg_id}\Connection");
                if let Ok(conn_key) = hklm.open_subkey(&conn_path) {
                    if let Ok(alias) = conn_key.get_value::<String, _>("Name") {
                        map.insert(alias.to_lowercase(), driver_desc.to_lowercase());
                    }
                }
            }
        }
    }
    map
}

fn is_virtual_or_tunnel_adapter(iface_name: &str, driver_desc: &str, ip: Ipv4Addr) -> bool {
    let oct = ip.octets();
    if oct[0] == 198 && (oct[1] == 18 || oct[1] == 19) {
        return true;
    }
    let combined = format!("{} {}", iface_name.to_lowercase(), driver_desc.to_lowercase());
    const VIRTUAL_KEYWORDS: &[&str] = &[
        "vmware",
        "vmnet",
        "virtualbox",
        "vbox",
        "hyper-v",
        "vethernet",
        "vswitch",
        "wsl",
        "docker",
        "wintun",
        "tap-windows",
        "singbox",
        "clash",
        "mihomo",
        "loopback",
        "npcap",
        "wan miniport",
        "kernel debug",
    ];
    VIRTUAL_KEYWORDS.iter().any(|kw| combined.contains(kw))
}

fn primary_outbound_ipv4() -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect((Ipv4Addr::new(8, 8, 8, 8), 80)).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified() => {
            Some(v4)
        }
        _ => None,
    }
}

pub fn discover_lan_ipv4s() -> Vec<Ipv4Addr> {
    let driver_map = load_adapter_driver_descriptions();
    let primary_ip = primary_outbound_ipv4();
    let mut private_ips = Vec::new();
    let mut other_ips = Vec::new();
    let mut virtual_fallback_ips = Vec::new();

    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            if let IpAddr::V4(v4) = ip {
                if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
                    continue;
                }
                let desc = driver_map
                    .get(&name.to_lowercase())
                    .map(String::as_str)
                    .unwrap_or("");
                if is_virtual_or_tunnel_adapter(&name, desc, v4) {
                    if v4.is_private() && !virtual_fallback_ips.contains(&v4) {
                        virtual_fallback_ips.push(v4);
                    }
                    continue;
                }
                if v4.is_private() {
                    if !private_ips.contains(&v4) {
                        private_ips.push(v4);
                    }
                } else if !other_ips.contains(&v4) {
                    other_ips.push(v4);
                }
            }
        }
    }

    let sort_key = |ip: &Ipv4Addr| {
        let is_primary = if Some(*ip) == primary_ip { 0 } else { 1 };
        let oct = ip.octets();
        let rank = match oct[0] {
            192 => 0,
            10 => 1,
            172 => 2,
            _ => 3,
        };
        (is_primary, rank, oct)
    };

    private_ips.sort_by_key(sort_key);
    if private_ips.is_empty() && other_ips.is_empty() {
        virtual_fallback_ips.sort_by_key(sort_key);
        return virtual_fallback_ips;
    }
    private_ips.extend(other_ips);
    private_ips
}

fn build_smb_urls(name: &str) -> Vec<String> {
    let host = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "localhost".into());
    let mut urls = vec![format!(r"\\{host}\{name}")];
    for ip in discover_lan_ipv4s() {
        let candidate = format!(r"\\{ip}\{name}");
        if !urls.iter().any(|u| u.eq_ignore_ascii_case(&candidate)) {
            urls.push(candidate);
        }
    }
    urls
}

fn build_share_urls(port: u16) -> Vec<String> {
    let mut urls: Vec<String> = discover_lan_ipv4s()
        .into_iter()
        .map(|ip| format!("http://{ip}:{port}/"))
        .collect();
    urls.push(format!("http://127.0.0.1:{port}/"));
    urls
}

// ---------------------------------------------------------------------------
// HTTP / WebDAV Request Router
// ---------------------------------------------------------------------------

fn full_body(data: impl Into<Bytes>) -> RespBody {
    Full::new(data.into())
        .map_err(|never| match never {})
        .boxed()
}

fn text_response(status: StatusCode, msg: &str) -> Response<RespBody> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(full_body(msg.as_bytes().to_vec()))
        .unwrap()
}

fn empty_response(status: StatusCode) -> Response<RespBody> {
    Response::builder()
        .status(status)
        .body(full_body(Bytes::new()))
        .unwrap()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn check_basic_auth(req: &Request<Incoming>, ctx: &ShareContext) -> bool {
    if ctx.password.is_empty() {
        return true;
    }
    let Some(header_val) = req.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(encoded) = header_val
        .strip_prefix("Basic ")
        .or_else(|| header_val.strip_prefix("basic "))
    else {
        return false;
    };
    let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(encoded.trim()) else {
        return false;
    };
    let Ok(creds) = String::from_utf8(decoded) else {
        return false;
    };
    let Some((user, pass)) = creds.split_once(':') else {
        return false;
    };
    constant_time_eq(user.as_bytes(), ctx.username.as_bytes())
        && constant_time_eq(pass.as_bytes(), ctx.password.as_bytes())
}

fn unauthorized_response() -> Response<RespBody> {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(
            WWW_AUTHENTICATE,
            "Basic realm=\"WocowVirtualDisk\", charset=\"UTF-8\"",
        )
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(full_body("Authentication required"))
        .unwrap()
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
            return Err(());
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|_| ())
}

fn percent_encode_path(rel_segments: &[&str], is_dir: bool) -> String {
    if rel_segments.is_empty() {
        return "/".to_string();
    }
    let mut out = String::new();
    for seg in rel_segments {
        out.push('/');
        for b in seg.as_bytes() {
            let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
            if unreserved {
                out.push(*b as char);
            } else {
                out.push_str(&format!("%{:02X}", b));
            }
        }
    }
    if is_dir && !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// Safely resolves a URL path (like `/sub/file.txt`) against the share root.
/// Returns `(normalized_relative_segments, absolute_path)`.
fn resolve_url_path(root: &Path, raw_url_path: &str) -> Result<(Vec<String>, PathBuf), StatusCode> {
    let decoded = percent_decode(raw_url_path).map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut segments = Vec::new();
    for part in decoded.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".."
            || part.contains(':')
            || part.contains('\0')
            || part.chars().any(|c| c.is_control())
        {
            return Err(StatusCode::FORBIDDEN);
        }
        segments.push(part.to_string());
    }

    let mut full = root.to_path_buf();
    for seg in &segments {
        full.push(seg);
    }
    Ok((segments, full))
}

fn extract_destination_path(req: &Request<Incoming>) -> Option<String> {
    let raw = req
        .headers()
        .get("Destination")
        .or_else(|| req.headers().get("destination"))
        .and_then(|v| v.to_str().ok())?
        .trim();
    if let Some(after_scheme) = raw.strip_prefix("http://").or_else(|| raw.strip_prefix("https://"))
    {
        if let Some(idx) = after_scheme.find('/') {
            let path_and_q = &after_scheme[idx..];
            return Some(path_and_q.split('?').next().unwrap_or("/").to_string());
        }
        return Some("/".to_string());
    }
    Some(raw.split('?').next().unwrap_or(raw).to_string())
}

async fn handle_request(req: Request<Incoming>, ctx: Arc<ShareContext>) -> Response<RespBody> {
    let method_str = req.method().as_str().to_uppercase();

    // OPTIONS can be answered before or after auth; Windows WebDAV expects 200 on OPTIONS or 401 if auth needed.
    // Requiring auth on non-OPTIONS (and allowing OPTIONS to advertise DAV) ensures smooth discovery,
    // except if password is set we also enforce auth on PROPFIND/GET/etc.
    if method_str == "OPTIONS" {
        let allow = if ctx.read_only {
            "OPTIONS, GET, HEAD, PROPFIND"
        } else {
            "OPTIONS, GET, HEAD, PROPFIND, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK, PROPPATCH"
        };
        return Response::builder()
            .status(StatusCode::OK)
            .header("DAV", if ctx.read_only { "1" } else { "1, 2" })
            .header("MS-Author-Via", "DAV")
            .header(ALLOW, allow)
            .header(CONTENT_LENGTH, "0")
            .body(full_body(Bytes::new()))
            .unwrap();
    }

    if !check_basic_auth(&req, &ctx) {
        return unauthorized_response();
    }

    let raw_path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();

    let (segments, full_path) = match resolve_url_path(&ctx.root_dir, &raw_path) {
        Ok(v) => v,
        Err(status) => return text_response(status, "Invalid path"),
    };

    match method_str.as_str() {
        "GET" | "HEAD" => {
            let is_head = *req.method() == Method::HEAD;
            handle_get_or_head(&req, &ctx, &segments, &full_path, &query, is_head).await
        }
        "PROPFIND" => handle_propfind(&req, &segments, &full_path).await,
        "PUT" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_put(req, &full_path).await
        }
        "MKCOL" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_mkcol(&full_path).await
        }
        "DELETE" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_delete(&segments, &full_path).await
        }
        "MOVE" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_move_or_copy(&req, &ctx, &segments, &full_path, true).await
        }
        "COPY" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_move_or_copy(&req, &ctx, &segments, &full_path, false).await
        }
        "LOCK" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_lock(&segments)
        }
        "UNLOCK" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            empty_response(StatusCode::NO_CONTENT)
        }
        "PROPPATCH" => {
            if ctx.read_only {
                return text_response(StatusCode::FORBIDDEN, "Share is read-only");
            }
            handle_proppatch(&segments, full_path.is_dir())
        }
        _ => text_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"),
    }
}

// ---------------------------------------------------------------------------
// GET / HEAD (Directory HTML UI + Streaming File Download with Range)
// ---------------------------------------------------------------------------

struct FileRangeStream {
    file: File,
    remaining: u64,
}

impl Body for FileRangeStream {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        if self.remaining == 0 {
            return Poll::Ready(None);
        }
        let chunk_size = (self.remaining as usize).min(64 * 1024);
        let mut buf = vec![0u8; chunk_size];
        let mut read_buf = tokio::io::ReadBuf::new(&mut buf);
        match Pin::new(&mut self.file).poll_read(cx, &mut read_buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Some(Err(e))),
            Poll::Ready(Ok(())) => {
                let n = read_buf.filled().len();
                if n == 0 {
                    self.remaining = 0;
                    Poll::Ready(None)
                } else {
                    self.remaining = self.remaining.saturating_sub(n as u64);
                    buf.truncate(n);
                    Poll::Ready(Some(Ok(Frame::data(Bytes::from(buf)))))
                }
            }
        }
    }
}

fn parse_range_header(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

async fn handle_get_or_head(
    req: &Request<Incoming>,
    ctx: &ShareContext,
    segments: &[String],
    full_path: &Path,
    query: &str,
    is_head: bool,
) -> Response<RespBody> {
    let meta = match tokio::fs::metadata(full_path).await {
        Ok(m) => m,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "Not Found"),
    };

    if meta.is_dir() {
        let html = render_directory_html(ctx, segments, full_path).await;
        let len = html.len();
        let builder = Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "text/html; charset=utf-8")
            .header(CONTENT_LENGTH, len.to_string());
        return if is_head {
            builder.body(full_body(Bytes::new())).unwrap()
        } else {
            builder.body(full_body(html)).unwrap()
        };
    }

    let total = meta.len();
    let mtime_http = format_http_date(&meta);
    let etag = format_etag(&meta);
    let mime = guess_mime(full_path);
    let force_download = query.split('&').any(|p| p == "download=1");
    let filename = full_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");

    let range_hdr = req.headers().get(RANGE).and_then(|v| v.to_str().ok());
    let (status, start, end) = if let Some(rh) = range_hdr {
        match parse_range_header(rh, total) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(CONTENT_RANGE, format!("bytes */{total}"))
                    .body(full_body(Bytes::new()))
                    .unwrap();
            }
        }
    } else {
        (StatusCode::OK, 0, total.saturating_sub(1))
    };

    let content_len = if total == 0 { 0 } else { end - start + 1 };

    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, mime)
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_LENGTH, content_len.to_string())
        .header(LAST_MODIFIED, mtime_http)
        .header(ETAG, etag);

    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"));
    }

    if force_download {
        let encoded_name = percent_encode_path(&[filename], false);
        let clean_name = encoded_name.trim_start_matches('/');
        builder = builder.header(
            CONTENT_DISPOSITION,
            format!("attachment; filename*=UTF-8''{clean_name}"),
        );
    }

    if is_head || content_len == 0 {
        return builder.body(full_body(Bytes::new())).unwrap();
    }

    let mut file = match File::open(full_path).await {
        Ok(f) => f,
        Err(_) => return text_response(StatusCode::FORBIDDEN, "Cannot open file"),
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return text_response(StatusCode::INTERNAL_SERVER_ERROR, "Seek failed");
    }

    let stream = FileRangeStream {
        file,
        remaining: content_len,
    };
    let body: RespBody = BodyExt::boxed(stream);
    builder.body(body).unwrap()
}

// ---------------------------------------------------------------------------
// WebDAV Methods
// ---------------------------------------------------------------------------

async fn handle_propfind(
    req: &Request<Incoming>,
    segments: &[String],
    full_path: &Path,
) -> Response<RespBody> {
    let depth = req
        .headers()
        .get("Depth")
        .or_else(|| req.headers().get("depth"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("1")
        .trim();

    let meta = match tokio::fs::metadata(full_path).await {
        Ok(m) => m,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "Not Found"),
    };

    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<D:multistatus xmlns:D=\"DAV:\">\n",
    );

    let seg_refs: Vec<&str> = segments.iter().map(|s| s.as_str()).collect();
    let display_name = segments.last().map(|s| s.as_str()).unwrap_or("");
    append_dav_response(&mut xml, &seg_refs, display_name, &meta);

    if meta.is_dir() && depth != "0" {
        let dir_path = full_path.to_path_buf();
        let children = tokio::task::spawn_blocking(move || {
            let mut list = Vec::new();
            if let Ok(rd) = fs::read_dir(&dir_path) {
                for entry in rd.flatten() {
                    if let Ok(m) = entry.metadata() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        list.push((name, m));
                    }
                }
            }
            list
        })
        .await
        .unwrap_or_default();

        for (child_name, child_meta) in children {
            let mut child_segs = seg_refs.clone();
            child_segs.push(&child_name);
            append_dav_response(&mut xml, &child_segs, &child_name, &child_meta);
        }
    }

    xml.push_str("</D:multistatus>\n");

    Response::builder()
        .status(StatusCode::MULTI_STATUS)
        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
        .body(full_body(xml))
        .unwrap()
}

fn append_dav_response(xml: &mut String, segs: &[&str], display_name: &str, meta: &fs::Metadata) {
    let is_dir = meta.is_dir();
    let href = percent_encode_path(segs, is_dir);
    let mtime = format_http_date(meta);
    let etag = format_etag(meta);

    xml.push_str("  <D:response>\n");
    xml.push_str(&format!("    <D:href>{}</D:href>\n", xml_escape(&href)));
    xml.push_str("    <D:propstat>\n      <D:prop>\n");
    xml.push_str(&format!(
        "        <D:displayname>{}</D:displayname>\n",
        xml_escape(display_name)
    ));
    xml.push_str(&format!(
        "        <D:getlastmodified>{mtime}</D:getlastmodified>\n"
    ));
    xml.push_str(&format!("        <D:getetag>{}</D:getetag>\n", xml_escape(&etag)));
    if is_dir {
        xml.push_str("        <D:resourcetype><D:collection/></D:resourcetype>\n");
    } else {
        xml.push_str("        <D:resourcetype/>\n");
        xml.push_str(&format!(
            "        <D:getcontentlength>{}</D:getcontentlength>\n",
            meta.len()
        ));
        let mime = guess_mime(Path::new(display_name));
        xml.push_str(&format!(
            "        <D:getcontenttype>{}</D:getcontenttype>\n",
            xml_escape(mime)
        ));
    }
    xml.push_str("      </D:prop>\n      <D:status>HTTP/1.1 200 OK</D:status>\n    </D:propstat>\n  </D:response>\n");
}

async fn handle_put(req: Request<Incoming>, full_path: &Path) -> Response<RespBody> {
    if full_path.is_dir() {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Cannot PUT to a directory");
    }
    let Some(parent) = full_path.parent() else {
        return text_response(StatusCode::CONFLICT, "Missing parent directory");
    };
    if !parent.exists() {
        return text_response(StatusCode::CONFLICT, "Parent directory does not exist");
    }

    let existed = full_path.exists();
    let mut file = match File::create(full_path).await {
        Ok(f) => f,
        Err(e) => return text_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Create failed: {e}")),
    };

    let mut body = req.into_body();
    while let Some(frame_res) = body.frame().await {
        match frame_res {
            Ok(frame) => {
                if let Some(data) = frame.data_ref() {
                    if let Err(e) = file.write_all(data).await {
                        return text_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            &format!("Write failed: {e}"),
                        );
                    }
                }
            }
            Err(e) => {
                return text_response(StatusCode::BAD_REQUEST, &format!("Body stream error: {e}"));
            }
        }
    }
    let _ = file.flush().await;

    empty_response(if existed {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CREATED
    })
}

async fn handle_mkcol(full_path: &Path) -> Response<RespBody> {
    if full_path.exists() {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Already exists");
    }
    if let Some(parent) = full_path.parent() {
        if !parent.exists() {
            return text_response(StatusCode::CONFLICT, "Parent directory missing");
        }
    }
    match tokio::fs::create_dir(full_path).await {
        Ok(_) => empty_response(StatusCode::CREATED),
        Err(e) => text_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("MKCOL failed: {e}")),
    }
}

async fn handle_delete(segments: &[String], full_path: &Path) -> Response<RespBody> {
    if segments.is_empty() {
        return text_response(StatusCode::FORBIDDEN, "Cannot delete root directory");
    }
    let meta = match tokio::fs::metadata(full_path).await {
        Ok(m) => m,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "Not Found"),
    };
    let res = if meta.is_dir() {
        tokio::fs::remove_dir_all(full_path).await
    } else {
        tokio::fs::remove_file(full_path).await
    };
    match res {
        Ok(_) => empty_response(StatusCode::NO_CONTENT),
        Err(e) => text_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("DELETE failed: {e}")),
    }
}

async fn handle_move_or_copy(
    req: &Request<Incoming>,
    ctx: &ShareContext,
    src_segments: &[String],
    src_path: &Path,
    is_move: bool,
) -> Response<RespBody> {
    if src_segments.is_empty() {
        return text_response(StatusCode::FORBIDDEN, "Cannot move or copy root");
    }
    if !src_path.exists() {
        return text_response(StatusCode::NOT_FOUND, "Source not found");
    }
    let Some(dst_raw) = extract_destination_path(req) else {
        return text_response(StatusCode::BAD_REQUEST, "Missing Destination header");
    };
    let (_dst_segs, dst_path) = match resolve_url_path(&ctx.root_dir, &dst_raw) {
        Ok(v) => v,
        Err(status) => return text_response(status, "Invalid destination path"),
    };

    let overwrite = req
        .headers()
        .get("Overwrite")
        .or_else(|| req.headers().get("overwrite"))
        .and_then(|v| v.to_str().ok())
        .map(|s| !s.eq_ignore_ascii_case("F"))
        .unwrap_or(true);

    let existed = dst_path.exists();
    if existed && !overwrite {
        return text_response(StatusCode::PRECONDITION_FAILED, "Destination exists");
    }
    if let Some(parent) = dst_path.parent() {
        if !parent.exists() {
            return text_response(StatusCode::CONFLICT, "Destination parent missing");
        }
    }

    let src_owned = src_path.to_path_buf();
    let dst_owned = dst_path.clone();
    let op_res = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        if existed {
            if dst_owned.is_dir() {
                fs::remove_dir_all(&dst_owned)?;
            } else {
                fs::remove_file(&dst_owned)?;
            }
        }
        if is_move {
            fs::rename(&src_owned, &dst_owned)
        } else {
            copy_dir_or_file(&src_owned, &dst_owned)
        }
    })
    .await;

    match op_res {
        Ok(Ok(())) => empty_response(if existed {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::CREATED
        }),
        Ok(Err(e)) => text_response(StatusCode::INTERNAL_SERVER_ERROR, &format!("Operation failed: {e}")),
        Err(e) => text_response(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

fn copy_dir_or_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_dir_or_file(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        fs::copy(src, dst)?;
    }
    Ok(())
}

fn handle_lock(segments: &[String]) -> Response<RespBody> {
    let token = format!("urn:uuid:{}", Uuid::new_v4());
    let seg_refs: Vec<&str> = segments.iter().map(|s| s.as_str()).collect();
    let href = percent_encode_path(&seg_refs, false);
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
        <D:prop xmlns:D=\"DAV:\"><D:lockdiscovery><D:activelock>\
        <D:locktype><D:write/></D:locktype>\
        <D:lockscope><D:exclusive/></D:lockscope>\
        <D:depth>infinity</D:depth>\
        <D:timeout>Second-3600</D:timeout>\
        <D:locktoken><D:href>{token}</D:href></D:locktoken>\
        <D:lockroot><D:href>{}</D:href></D:lockroot>\
        </D:activelock></D:lockdiscovery></D:prop>",
        xml_escape(&href)
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
        .header("Lock-Token", format!("<{token}>"))
        .body(full_body(xml))
        .unwrap()
}

fn handle_proppatch(segments: &[String], is_dir: bool) -> Response<RespBody> {
    let seg_refs: Vec<&str> = segments.iter().map(|s| s.as_str()).collect();
    let href = percent_encode_path(&seg_refs, is_dir);
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
        <D:multistatus xmlns:D=\"DAV:\">\
        <D:response><D:href>{}</D:href>\
        <D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>\
        </D:response></D:multistatus>",
        xml_escape(&href)
    );
    Response::builder()
        .status(StatusCode::MULTI_STATUS)
        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
        .body(full_body(xml))
        .unwrap()
}

// ---------------------------------------------------------------------------
// Built-in Responsive HTML5 Web UI
// ---------------------------------------------------------------------------

struct DirEntryRow {
    name: String,
    is_dir: bool,
    size: u64,
    mtime_str: String,
    href: String,
}

async fn render_directory_html(
    ctx: &ShareContext,
    segments: &[String],
    full_path: &Path,
) -> String {
    let dir_path = full_path.to_path_buf();
    let segs_owned = segments.to_vec();

    let mut rows = tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        let seg_refs: Vec<&str> = segs_owned.iter().map(|s| s.as_str()).collect();
        if let Ok(rd) = fs::read_dir(&dir_path) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                let is_dir = meta.is_dir();
                let mut child_segs = seg_refs.clone();
                child_segs.push(&name);
                let href = percent_encode_path(&child_segs, is_dir);
                let mtime_str = meta
                    .modified()
                    .ok()
                    .map(|t| {
                        let dt: DateTime<chrono::Local> = t.into();
                        dt.format("%Y-%m-%d %H:%M").to_string()
                    })
                    .unwrap_or_default();
                out.push(DirEntryRow {
                    name,
                    is_dir,
                    size: if is_dir { 0 } else { meta.len() },
                    mtime_str,
                    href,
                });
            }
        }
        out.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        out
    })
    .await
    .unwrap_or_default();

    let cur_segs: Vec<&str> = segments.iter().map(|s| s.as_str()).collect();
    let cur_href = percent_encode_path(&cur_segs, true);

    let mut breadcrumb = String::from("<a href=\"/\">/</a>");
    for (i, seg) in segments.iter().enumerate() {
        let sub: Vec<&str> = segments[..=i].iter().map(|s| s.as_str()).collect();
        let h = percent_encode_path(&sub, true);
        breadcrumb.push_str(&format!(
            " <span>/</span> <a href=\"{}\">{}</a>",
            html_escape(&h),
            html_escape(seg)
        ));
    }

    let mut list_html = String::new();
    if !segments.is_empty() {
        let parent_segs: Vec<&str> = segments[..segments.len() - 1]
            .iter()
            .map(|s| s.as_str())
            .collect();
        let parent_href = percent_encode_path(&parent_segs, true);
        list_html.push_str(&format!(
            "<tr class=\"row\"><td><a class=\"item\" href=\"{}\">📁 ..</a></td><td class=\"num\">-</td><td class=\"time\"></td><td class=\"act\"></td></tr>",
            html_escape(&parent_href)
        ));
    }

    for r in rows.drain(..) {
        let icon = if r.is_dir { "📁" } else { "📄" };
        let size_str = if r.is_dir {
            "-".to_string()
        } else {
            format_human_bytes(r.size)
        };
        let dl_btn = if r.is_dir {
            String::new()
        } else {
            format!(
                "<a class=\"btn\" href=\"{}?download=1\">⬇</a>",
                html_escape(&r.href)
            )
        };
        let rw_btns = if !ctx.read_only {
            format!(
                "<button class=\"btn\" onclick=\"renameItem('{}','{}')\" title=\"Rename\">✏</button>\
                 <button class=\"btn danger\" onclick=\"deleteItem('{}','{}')\" title=\"Delete\">🗑</button>",
                js_escape(&r.href),
                js_escape(&r.name),
                js_escape(&r.href),
                js_escape(&r.name),
            )
        } else {
            String::new()
        };

        list_html.push_str(&format!(
            "<tr class=\"row\">\
             <td><a class=\"item\" href=\"{}\">{icon} {}</a></td>\
             <td class=\"num\">{size_str}</td>\
             <td class=\"time\">{}</td>\
             <td class=\"act\">{dl_btn}{rw_btns}</td>\
             </tr>",
            html_escape(&r.href),
            html_escape(&r.name),
            html_escape(&r.mtime_str)
        ));
    }

    if list_html.is_empty() {
        list_html.push_str("<tr><td colspan=\"4\" class=\"empty\">Empty directory</td></tr>");
    }

    let mode_badge = if ctx.read_only {
        "<span class=\"badge ro\">Read-Only</span>"
    } else {
        "<span class=\"badge rw\">Read &amp; Write</span>"
    };

    let toolbar_rw = if !ctx.read_only {
        r#"<div class="toolbar">
            <label class="primary-btn">⬆ Upload Files<input id="fileInput" type="file" multiple hidden onchange="uploadFiles(this.files)"/></label>
            <button class="sec-btn" onclick="createFolder()">📁 New Folder</button>
            <span class="hint">Drag &amp; drop files anywhere to upload · WebDAV supported</span>
           </div>
           <div id="progWrap" class="prog-wrap" style="display:none"><div id="progText"></div><div class="prog-track"><div id="progBar" class="prog-bar"></div></div></div>"#
    } else {
        r#"<div class="toolbar"><span class="hint">WebDAV Read-Only endpoint · Open this URL in Explorer / Finder / Mobile File App</span></div>"#
    };

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>{disk_name} - WocowVirtualDisk Share</title>
<style>
:root{{--bg:#f4f5f7;--card:#ffffff;--fg:#18181b;--muted:#71717a;--bd:#e4e4e7;--accent:#2563eb;--hover:#f4f4f5;--danger:#dc2626}}
@media(prefers-color-scheme:dark){{:root{{--bg:#121215;--card:#1c1c21;--fg:#f4f4f5;--muted:#a1a1aa;--bd:#2e2e36;--accent:#3b82f6;--hover:#27272e;--danger:#ef4444}}}}
*{{box-sizing:border-box}}
body{{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg);padding:16px}}
.wrap{{max-width:1024px;margin:0 auto;background:var(--card);border:1px solid var(--bd);border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,.06)}}
.hdr{{padding:16px 20px;border-bottom:1px solid var(--bd);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px}}
.title{{font-weight:700;font-size:16px;display:flex;align-items:center;gap:8px}}
.badge{{font-size:11px;padding:2px 8px;border-radius:999px;font-weight:600}}
.badge.ro{{background:rgba(113,113,122,.16);color:var(--muted)}}
.badge.rw{{background:rgba(16,185,129,.16);color:#10b981}}
.crumb{{padding:10px 20px;border-bottom:1px solid var(--bd);font-size:13px;color:var(--muted);word-break:break-all}}
.crumb a{{color:var(--accent);text-decoration:none}}
.crumb a:hover{{text-decoration:underline}}
.toolbar{{padding:10px 20px;border-bottom:1px solid var(--bd);display:flex;flex-wrap:wrap;align-items:center;gap:10px}}
.primary-btn{{background:var(--accent);color:#fff;border:none;border-radius:7px;padding:6px 12px;font-size:13px;font-weight:600;cursor:pointer}}
.sec-btn{{background:transparent;color:var(--fg);border:1px solid var(--bd);border-radius:7px;padding:6px 12px;font-size:13px;cursor:pointer}}
.sec-btn:hover{{background:var(--hover)}}
.hint{{font-size:12px;color:var(--muted)}}
.prog-wrap{{padding:10px 20px;border-bottom:1px solid var(--bd);font-size:12px}}
.prog-track{{height:6px;background:var(--bd);border-radius:4px;margin-top:6px;overflow:hidden}}
.prog-bar{{height:100%;width:0;background:var(--accent);transition:width .1s}}
table{{width:100%;border-collapse:collapse;font-size:13px}}
th{{text-align:left;padding:9px 16px;color:var(--muted);font-weight:600;border-bottom:1px solid var(--bd);font-size:12px}}
td{{padding:9px 16px;border-bottom:1px solid var(--bd)}}
tr.row:hover{{background:var(--hover)}}
a.item{{color:var(--fg);text-decoration:none;font-weight:500;display:block;word-break:break-all}}
a.item:hover{{color:var(--accent)}}
.num{{text-align:right;white-space:nowrap;color:var(--muted);width:100px}}
.time{{white-space:nowrap;color:var(--muted);width:140px}}
.act{{white-space:nowrap;text-align:right;width:110px}}
.btn{{display:inline-block;padding:3px 7px;margin-left:4px;border-radius:6px;border:1px solid var(--bd);background:transparent;color:var(--fg);text-decoration:none;cursor:pointer;font-size:12px}}
.btn:hover{{background:var(--hover)}}
.btn.danger:hover{{color:var(--danger);border-color:var(--danger)}}
.empty{{text-align:center;color:var(--muted);padding:36px}}
body.drag .wrap{{outline:2px dashed var(--accent)}}
@media(max-width:640px){{.time{{display:none}}th,td{{padding:8px 10px}}}}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div class="title">💾 {disk_name} {mode_badge}</div>
    <div class="hint">WocowVirtualDisk HTTP / WebDAV</div>
  </div>
  <div class="crumb">{breadcrumb}</div>
  {toolbar_rw}
  <table>
    <thead><tr><th>Name</th><th class="num">Size</th><th class="time">Modified</th><th class="act"></th></tr></thead>
    <tbody>{list_html}</tbody>
  </table>
</div>
<script>
const CUR_DIR = "{cur_href_js}";
const READ_ONLY = {ro_js};
if (!READ_ONLY) {{
  document.addEventListener('dragover', e => {{ e.preventDefault(); document.body.classList.add('drag'); }});
  document.addEventListener('dragleave', () => document.body.classList.remove('drag'));
  document.addEventListener('drop', e => {{
    e.preventDefault(); document.body.classList.remove('drag');
    if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
  }});
}}
async function uploadFiles(files) {{
  if (!files || !files.length) return;
  const wrap = document.getElementById('progWrap');
  const txt = document.getElementById('progText');
  const bar = document.getElementById('progBar');
  wrap.style.display = 'block';
  for (let i = 0; i < files.length; i++) {{
    const f = files[i];
    const target = CUR_DIR + encodeURIComponent(f.name);
    await new Promise((resolve, reject) => {{
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', target, true);
      xhr.upload.onprogress = e => {{
        const pct = e.lengthComputable ? Math.round((e.loaded / e.total) * 100) : 0;
        txt.textContent = `Uploading (${{i+1}}/${{files.length}}): ${{f.name}} (${{pct}}%)`;
        bar.style.width = pct + '%';
      }};
      xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('HTTP ' + xhr.status));
      xhr.onerror = () => reject(new Error('Network error'));
      xhr.send(f);
    }}).catch(err => alert('Upload failed: ' + err.message));
  }}
  location.reload();
}}
async function createFolder() {{
  const name = prompt('New folder name:');
  if (!name || !name.trim()) return;
  const res = await fetch(CUR_DIR + encodeURIComponent(name.trim()), {{ method: 'MKCOL' }});
  if (res.ok) location.reload(); else alert('Failed: HTTP ' + res.status);
}}
async function renameItem(href, oldName) {{
  const next = prompt('Rename to:', oldName);
  if (!next || !next.trim() || next.trim() === oldName) return;
  const dest = CUR_DIR + encodeURIComponent(next.trim());
  const res = await fetch(href, {{ method: 'MOVE', headers: {{ 'Destination': dest, 'Overwrite': 'F' }} }});
  if (res.ok) location.reload(); else alert('Rename failed: HTTP ' + res.status);
}}
async function deleteItem(href, name) {{
  if (!confirm('Delete "' + name + '"?')) return;
  const res = await fetch(href, {{ method: 'DELETE' }});
  if (res.ok) location.reload(); else alert('Delete failed: HTTP ' + res.status);
}}
</script>
</body>
</html>"#,
        disk_name = html_escape(&ctx.disk_name),
        mode_badge = mode_badge,
        breadcrumb = breadcrumb,
        toolbar_rw = toolbar_rw,
        list_html = list_html,
        cur_href_js = js_escape(&cur_href),
        ro_js = if ctx.read_only { "true" } else { "false" },
    )
}

// ---------------------------------------------------------------------------
// Helpers: MIME, Escaping, Dates
// ---------------------------------------------------------------------------

fn format_http_date(meta: &fs::Metadata) -> String {
    let dt: DateTime<Utc> = meta
        .modified()
        .ok()
        .map(DateTime::<Utc>::from)
        .unwrap_or_else(Utc::now);
    dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn format_etag(meta: &fs::Metadata) -> String {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("\"{:x}-{:x}\"", meta.len(), mtime)
}

fn format_human_bytes(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "KB", "MB", "GB", "TB"];
    let mut val = bytes as f64;
    let mut idx = 0;
    while val >= 1024.0 && idx < UNITS.len() - 1 {
        val /= 1024.0;
        idx += 1;
    }
    if idx == 0 {
        format!("{bytes} B")
    } else {
        format!("{val:.1} {}", UNITS[idx])
    }
}

fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        Some("txt" | "md" | "log" | "ini" | "cfg" | "yml" | "yaml" | "toml" | "csv" | "rs" | "ts" | "tsx" | "py" | "cs" | "c" | "cpp" | "h" | "java" | "go" | "sh" | "ps1") => "text/plain; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("bmp") => "image/bmp",
        Some("mp4" | "m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mov") => "video/quicktime",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        Some("ogg") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        Some("7z") => "application/x-7z-compressed",
        Some("tar") => "application/x-tar",
        Some("gz") => "application/gzip",
        _ => "application/octet-stream",
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn html_escape(s: &str) -> String {
    xml_escape(s)
}

fn js_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn send_raw_http(port: u16, raw_req: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw_req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        String::from_utf8_lossy(&resp).into_owned()
    }

    #[tokio::test]
    async fn share_service_supports_http_range_webdav_auth_and_rw_protection() {
        let temp_root = std::env::temp_dir().join(format!("wvd-share-{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_root).unwrap();
        fs::write(temp_root.join("hello.txt"), "0123456789abcdef").unwrap();

        let svc = ShareService::new();

        // 1. Read-only with Basic Auth
        let info = svc
            .start_share(
                r"c:\disks\test.vhdx".to_string(),
                Some(r"c:\disks\test.vhdx".to_string()),
                "test.vhdx".to_string(),
                temp_root.to_string_lossy().to_string(),
                0,
                true,
                "wocow".to_string(),
                "secret123".to_string(),
                Default::default(),
                false,
            )
            .await
            .unwrap();
        assert!(info.port > 0);
        assert!(info.auth_enabled);

        // Unauthorized request -> 401
        let unauth = send_raw_http(
            info.port,
            "GET /hello.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(unauth.starts_with("HTTP/1.1 401"));

        let auth_b64 = base64::engine::general_purpose::STANDARD.encode("wocow:secret123");

        // Authorized Range request -> 206 Partial Content with "01234"
        let range_resp = send_raw_http(
            info.port,
            &format!(
                "GET /hello.txt HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic {auth_b64}\r\nRange: bytes=0-4\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(range_resp.starts_with("HTTP/1.1 206"));
        assert!(range_resp.ends_with("01234"));

        // WebDAV PROPFIND -> 207 Multi-Status listing hello.txt
        let prop_resp = send_raw_http(
            info.port,
            &format!(
                "PROPFIND / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic {auth_b64}\r\nDepth: 1\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(prop_resp.starts_with("HTTP/1.1 207"));
        assert!(prop_resp.contains("hello.txt"));

        // Read-only blocks PUT -> 403
        let ro_put = send_raw_http(
            info.port,
            &format!(
                "PUT /blocked.txt HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic {auth_b64}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi"
            ),
        )
        .await;
        assert!(ro_put.starts_with("HTTP/1.1 403"));

        // Path traversal blocked -> 403
        let trav = send_raw_http(
            info.port,
            &format!(
                "GET /../secret.txt HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic {auth_b64}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(trav.starts_with("HTTP/1.1 403"));

        // 2. Restart in Read-Write mode without password
        let rw_info = svc
            .start_share(
                r"c:\disks\test.vhdx".to_string(),
                Some(r"c:\disks\test.vhdx".to_string()),
                "test.vhdx".to_string(),
                temp_root.to_string_lossy().to_string(),
                0,
                false,
                "wocow".to_string(),
                String::new(),
                Default::default(),
                false,
            )
            .await
            .unwrap();

        // MKCOL -> 201
        let mkcol = send_raw_http(
            rw_info.port,
            "MKCOL /sub HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(mkcol.starts_with("HTTP/1.1 201"));
        assert!(temp_root.join("sub").is_dir());

        // PUT -> 201
        let put = send_raw_http(
            rw_info.port,
            "PUT /sub/note.txt HTTP/1.1\r\nHost: localhost\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello world",
        )
        .await;
        assert!(put.starts_with("HTTP/1.1 201"));
        assert_eq!(
            fs::read_to_string(temp_root.join("sub").join("note.txt")).unwrap(),
            "hello world"
        );

        // MOVE -> 201
        let mv = send_raw_http(
            rw_info.port,
            "MOVE /sub/note.txt HTTP/1.1\r\nHost: localhost\r\nDestination: /sub/renamed.txt\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(mv.starts_with("HTTP/1.1 201"));
        assert!(temp_root.join("sub").join("renamed.txt").exists());

        // DELETE -> 204
        let del = send_raw_http(
            rw_info.port,
            "DELETE /sub HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(del.starts_with("HTTP/1.1 204"));
        assert!(!temp_root.join("sub").exists());

        svc.stop_all().await;
        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn legacy_shares_are_webdav_only_and_protocols_round_trip() {
        use crate::models::{DiskShareConfig, SavedPathShare, ShareProtocols};
        let old: DiskShareConfig = serde_json::from_str(r#"{"port":18900}"#).unwrap();
        assert_eq!(old.protocols, ShareProtocols::default());
        let mut saved: SavedPathShare =
            serde_json::from_str(r#"{"id":"c:","name":"test","rootPath":"C:\\","autoStart":true}"#)
                .unwrap();
        assert!(saved.protocols.webdav && saved.protocols.smb_name.is_none());
        saved.protocols = ShareProtocols {
            webdav: false,
            smb_name: Some("MHW".into()),
            smb_username: Some("wocow_smb".into()),
            smb_password: Some("Secret123".into()),
        };
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["smbName"], "MHW");
        assert_eq!(json["smbUsername"], "wocow_smb");
        assert_eq!(json["smbPassword"], "Secret123");
        assert_eq!(json["webdav"], false);
        let restored: SavedPathShare = serde_json::from_value(json).unwrap();
        assert_eq!(restored.protocols, saved.protocols);
        assert!(restored.auto_start);
    }

    #[tokio::test]
    async fn dual_share_transitions_preserve_webdav_and_validate_before_changes() {
        use crate::models::ShareProtocols;
        let svc = ShareService::new();
        let sample = std::env::temp_dir().join(format!("wvd-dual-{}", Uuid::new_v4()));
        fs::create_dir_all(&sample).unwrap();
        fs::write(sample.join("hello.txt"), "test-data").unwrap();
        let start_with_auth = |webdav, name: Option<&str>, smb_user: Option<&str>, smb_pwd: Option<&str>, port| {
            svc.start_share(
                "demo".into(),
                None,
                "Demo".into(),
                sample.to_string_lossy().into_owned(),
                port,
                true,
                "user".into(),
                String::new(),
                ShareProtocols {
                    webdav,
                    smb_name: name.map(String::from),
                    smb_username: smb_user.map(String::from),
                    smb_password: smb_pwd.map(String::from),
                },
                false,
            )
        };
        let start = |webdav, name: Option<&str>, port| {
            start_with_auth(webdav, name, None, None, port)
        };
        let test_name = format!("WVDTest-{}", Uuid::new_v4());
        let dav = start(true, None, 0).await.unwrap();
        assert!(start(false, None, dav.port).await.is_err());
        assert!(start(true, Some("bad/name"), dav.port).await.is_err());
        assert!(start_with_auth(true, Some(&test_name), Some("wocow_smb"), Some(""), dav.port).await.is_err());
        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        assert!(start(
            true,
            Some(&test_name),
            occupied.local_addr().unwrap().port()
        )
        .await
        .is_err());
        assert_eq!(svc.get_active_share("DEMO").unwrap().urls, dav.urls);
        let dual = start(true, Some(&test_name), dav.port).await.unwrap();
        assert!(dual.urls[0].starts_with(r"\\") && dual.urls[0].ends_with(&test_name));
        assert!(dual.urls.iter().any(|u| u.starts_with("http://")));
        assert!(dual.smb_account.is_some());
        assert!(dual.protocols.smb_password.is_none());

        // Switch active SMB share from Windows caller account to dedicated custom SMB password
        if std::env::var("WVD_LIVE_SMB_TEST").as_deref() != Ok("1") {
            let custom_smb = start_with_auth(
                true,
                Some(&test_name),
                Some(""),
                Some("Pass12345"),
                dav.port,
            )
            .await
            .unwrap();
            assert_eq!(
                custom_smb.smb_account.as_deref(),
                Some(r"TEST\wocow_smb")
            );
            assert_eq!(
                custom_smb.protocols.smb_username.as_deref(),
                Some("wocow_smb")
            );
            assert_eq!(
                custom_smb.protocols.smb_password.as_deref(),
                Some("Pass12345")
            );
            assert!(custom_smb.auth_enabled);
        }

        if std::env::var("WVD_LIVE_SMB_TEST").as_deref() == Ok("1") {
            let remote = Path::new(&dual.urls[0]).join("hello.txt");
            assert_eq!(fs::read_to_string(&remote).unwrap(), "test-data");
            assert!(fs::OpenOptions::new().write(true).open(&remote).is_err());
        }
        let data = send_raw_http(
            dav.port,
            "GET /hello.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(data.ends_with("test-data"));
        let smb = start(false, Some(&test_name), dav.port).await.unwrap();
        assert!(!smb.urls.is_empty());
        assert!(smb
            .urls
            .iter()
            .all(|u| u.starts_with(r"\\") && u.ends_with(&format!(r"\{test_name}"))));
        let expected_ips = discover_lan_ipv4s();
        for ip in &expected_ips {
            assert!(smb.urls.contains(&format!(r"\\{ip}\{test_name}")));
        }
        let dav_again = start(true, None, dav.port).await.unwrap();
        if std::env::var("WVD_LIVE_SMB_TEST").as_deref() == Ok("1") {
            assert!(!Path::new(&dual.urls[0]).join("hello.txt").exists());
        }
        assert!(dav_again.smb_account.is_none());
        assert_eq!(dav_again.port, dav.port);
        svc.stop_share("demo").await.unwrap();
        assert!(svc.get_all_active_list().is_empty());
        fs::remove_dir_all(&sample).unwrap();
    }
}
