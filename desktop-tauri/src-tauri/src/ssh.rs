//! SSH 连接层：连接池 + 密码/私钥认证 + PTY 会话 + 一次性命令
//!
//! 与旧版 PySide6 版的差别：
//! - 终端/日志/延迟探针共用交互连接，SFTP 使用独立连接，互不抢占带宽
//! - 支持私钥认证（私钥内容或本地私钥路径 + 口令）
//! - exec 同时分离 stdout / stderr，日志读取不会被警告污染

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use base64::Engine as _;
use russh::client;
use russh::keys::{decode_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, Mutex as TokioMutex};

use crate::db;
use crate::secrets;

pub struct ClientHandler;

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // 与旧版一致：首次连接信任主机指纹，不做严格校验。
        Ok(true)
    }
}

pub enum SessionCmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub type Sender = mpsc::UnboundedSender<SessionCmd>;
pub type SshHandle = Arc<client::Handle<ClientHandler>>;
/// 会话槽：每次（重）连接生成新 token，旧 channel 结束时不能误删新会话
pub type SessionSlot = (Sender, String);

#[derive(Clone, Default)]
pub struct SshState {
    pub sessions: Arc<StdMutex<HashMap<String, SessionSlot>>>,
    /// host_id -> 已认证交互连接（终端 / 日志 / 状态采集 / 延迟探针共用）
    pub handles: Arc<TokioMutex<HashMap<i64, SshHandle>>>,
    /// host_id -> 为该连接保活的跳板机连接（目标连接依赖这些通道，不能提前释放）
    pub chains: Arc<TokioMutex<HashMap<i64, Vec<SshHandle>>>>,
    /// host_id -> 专用文件连接（SFTP 浏览 / 图片点云预览 / 下载上传，与交互连接隔离）
    pub file_handles: Arc<TokioMutex<HashMap<i64, SshHandle>>>,
    /// host_id -> 专用文件连接依赖的跳板机连接
    pub file_chains: Arc<TokioMutex<HashMap<i64, Vec<SshHandle>>>>,
    /// 只允许单条 SSH 连接的设备：标记后退回共享交互连接，避免反复建连失败
    pub file_shared: Arc<StdMutex<HashSet<i64>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DataPayload {
    session_id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClosedPayload {
    session_id: String,
    reason: String,
}

fn client_config() -> Arc<client::Config> {
    let mut config = client::Config::default();
    config.keepalive_interval = Some(Duration::from_secs(15));
    // 大文件传输时设备可能短暂繁忙，不能像默认配置一样 45 秒就判定断线。
    config.keepalive_max = 20;
    config.nodelay = true;
    config.inactivity_timeout = Some(Duration::from_secs(3600));
    Arc::new(config)
}

/// 密码：手动输入优先，其次解密库里的密文/明文
fn resolve_password(host: &db::HostConn, password: Option<&str>) -> String {
    password
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .or_else(|| secrets::resolve_password(&host.password))
        .unwrap_or_default()
}

/// 私钥字段既可以是 PEM 内容，也可以是本地文件路径
fn load_private_key(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("该主机未配置私钥".into());
    }
    if text.contains("PRIVATE KEY") {
        return Ok(text.to_string());
    }
    let expanded = if let Some(rest) = text.strip_prefix("~/") {
        dirs::home_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join(rest)
    } else {
        std::path::PathBuf::from(text)
    };
    std::fs::read_to_string(&expanded)
        .map_err(|e| format!("读取私钥 {} 失败：{e}", expanded.display()))
}

async fn authenticate(
    mut handle: client::Handle<ClientHandler>,
    host: &db::HostConn,
    password: Option<&str>,
) -> Result<SshHandle, String> {
    match host.auth_type.as_str() {
        "private_key" => {
            let key_raw = secrets::decrypt(&host.private_key)
                .unwrap_or_else(|| host.private_key.clone());
            let pem = load_private_key(&key_raw)?;
            let pass = secrets::resolve_password(&host.passphrase).filter(|p| !p.is_empty());
            let key = decode_secret_key(&pem, pass.as_deref())
                .map_err(|e| format!("解析私钥失败：{e}"))?;
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let res = handle
                .authenticate_publickey(
                    host.username.clone(),
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await
                .map_err(|e| format!("私钥认证失败：{e}"))?;
            if !res.success() {
                return Err("私钥认证被拒绝（请检查公钥是否已写入 ~/.ssh/authorized_keys）".into());
            }
        }
        _ => {
            let pw = resolve_password(host, password);
            if pw.is_empty() {
                return Err("该主机未保存密码，请手动输入".into());
            }
            let res = handle
                .authenticate_password(host.username.clone(), pw)
                .await
                .map_err(|e| format!("认证失败：{e}"))?;
            if !res.success() {
                return Err("认证失败：用户名或密码错误".into());
            }
        }
    }

    Ok(Arc::new(handle))
}

async fn connect_and_auth(
    host: &db::HostConn,
    password: Option<&str>,
) -> Result<SshHandle, String> {
    let handle = client::connect(
        client_config(),
        (host.host.as_str(), host.port as u16),
        ClientHandler,
    )
    .await
    .map_err(|e| format!("连接失败：{e}"))?;

    authenticate(handle, host, password).await
}

fn parse_jump_ids(raw: &str) -> Result<Vec<i64>, String> {
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<i64> = serde_json::from_str(raw).map_err(|e| format!("跳板机链格式错误：{e}"))?;
    Ok(ids.into_iter().filter(|id| *id > 0).collect())
}

async fn host_by_id(id: i64) -> Result<db::HostConn, String> {
    db::get_host(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("跳板机 id={id} 不存在"))
}

/// 经上一跳的 direct-tcpip 通道连到下一台主机，再完成 SSH 握手与认证
async fn connect_through(
    gateway: &SshHandle,
    dest: &db::HostConn,
    password: Option<&str>,
    label: &str,
) -> Result<SshHandle, String> {
    let port = u32::try_from(dest.port).map_err(|_| format!("{label} 端口不合法：{}", dest.port))?;
    let channel = gateway
        .channel_open_direct_tcpip(dest.host.clone(), port, "127.0.0.1", 0)
        .await
        .map_err(|e| format!("{label} {}:{} 通道打开失败：{e}", dest.host, dest.port))?;
    let handle = client::connect_stream(client_config(), channel.into_stream(), ClientHandler)
        .await
        .map_err(|e| format!("{label} {}:{} SSH 握手失败：{e}", dest.host, dest.port))?;
    authenticate(handle, dest, password).await
}

/// 按 jump_chain 的顺序逐级建立 direct-tcpip，返回目标连接和需要保活的跳板机连接
async fn connect_with_chain(
    target: &db::HostConn,
    password: Option<&str>,
) -> Result<(SshHandle, Vec<SshHandle>), String> {
    let ids = parse_jump_ids(&target.jump_chain)?;
    if ids.is_empty() {
        return Ok((connect_and_auth(target, password).await?, Vec::new()));
    }

    let first = host_by_id(ids[0]).await?;
    let gateway = connect_and_auth(&first, None)
        .await
        .map_err(|e| format!("跳板机「{}」连接失败：{e}", first.name))?;
    let mut chain = vec![gateway.clone()];
    let mut current = gateway;

    for id in ids.iter().skip(1) {
        let hop = host_by_id(*id).await?;
        let next = connect_through(&current, &hop, None, &format!("跳板机「{}」", hop.name))
            .await
            .map_err(|e| format!("跳板机「{}」连接失败：{e}", hop.name))?;
        chain.push(next.clone());
        current = next;
    }

    let handle = connect_through(&current, target, password, "目标主机")
        .await
        .map_err(|e| format!("经跳板机连接目标主机失败：{e}"))?;
    Ok((handle, chain))
}

/// 取一条可用连接：池里活着就直接复用，断了就沿跳板机链重连
pub async fn get_handle(
    state: &SshState,
    host_id: i64,
    password: Option<String>,
) -> Result<SshHandle, String> {
    {
        let pool = state.handles.lock().await;
        if let Some(h) = pool.get(&host_id) {
            if !h.is_closed() {
                return Ok(h.clone());
            }
        }
    }
    state.handles.lock().await.remove(&host_id);
    state.chains.lock().await.remove(&host_id);

    let host = db::get_host(host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("主机 id={host_id} 不存在"))?;
    let (handle, chain) = connect_with_chain(&host, password.as_deref()).await?;
    state.chains.lock().await.insert(host_id, chain);
    state.handles.lock().await.insert(host_id, handle.clone());
    Ok(handle)
}

/// 取一条专用文件连接：SFTP 浏览、图片/点云预览与下载上传都走这里，
/// 与终端、日志、延迟探针所在连接分开，避免大流量阻塞交互。
/// 若设备限制只能建立一条 SSH 连接，则自动退回共享连接，保证 SFTP 仍可用。
pub async fn get_file_handle(
    state: &SshState,
    host_id: i64,
    password: Option<String>,
) -> Result<SshHandle, String> {
    if state.file_shared.lock().unwrap().contains(&host_id) {
        return get_handle(state, host_id, password).await;
    }
    {
        let pool = state.file_handles.lock().await;
        if let Some(h) = pool.get(&host_id) {
            if !h.is_closed() {
                return Ok(h.clone());
            }
        }
    }
    state.file_handles.lock().await.remove(&host_id);
    state.file_chains.lock().await.remove(&host_id);

    let host = db::get_host(host_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("主机 id={host_id} 不存在"))?;
    match connect_with_chain(&host, password.as_deref()).await {
        Ok((handle, chain)) => {
            state.file_chains.lock().await.insert(host_id, chain);
            state.file_handles.lock().await.insert(host_id, handle.clone());
            Ok(handle)
        }
        Err(e) => {
            eprintln!("[ssh] 主机 {host_id} 专用文件连接建立失败，回退共享连接：{e}");
            state.file_shared.lock().unwrap().insert(host_id);
            get_handle(state, host_id, password).await
        }
    }
}

async fn open_channel(handle: &SshHandle) -> Result<russh::Channel<client::Msg>, String> {
    handle
        .channel_open_session()
        .await
        .map_err(|e| format!("打开通道失败：{e}"))
}

/// 打开 PTY 会话并返回前端会话 id（前端可预先指定，便于先订阅事件再握手）
pub async fn open_session(
    app: AppHandle,
    state: SshState,
    host_id: i64,
    password: Option<String>,
    cols: u32,
    rows: u32,
    session_id: Option<String>,
) -> Result<String, String> {
    let session_id = session_id.unwrap_or_else(uuid_like);
    let (tx, mut rx) = mpsc::unbounded_channel::<SessionCmd>();

    // 先占位并作废旧连接，再开始网络握手：
    // 这样旧 channel 在重连/关闭过程中的迟到 close 事件不会再被当成“当前连接断开”发到前端。
    let token = uuid_like();
    {
        let mut map = state.sessions.lock().unwrap();
        if let Some((old_tx, _)) = map.remove(&session_id) {
            let _ = old_tx.send(SessionCmd::Close);
        }
        map.insert(session_id.clone(), (tx, token.clone()));
    }

    let handshake = async {
        let handle = get_handle(&state, host_id, password).await?;
        let channel = open_channel(&handle).await?;
        channel
            .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| format!("申请 PTY 失败：{e}"))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("启动 shell 失败：{e}"))?;
        Ok::<_, String>(channel)
    }
    .await;

    let mut channel = match handshake {
        Ok(ch) => ch,
        Err(e) => {
            let mut map = state.sessions.lock().unwrap();
            if map.get(&session_id).map(|(_, t)| t == &token).unwrap_or(false) {
                map.remove(&session_id);
            }
            return Err(e);
        }
    };

    // 握手期间标签页可能已关闭或又发起了一次重连；槽位 token 变化说明本次已过期。
    let still_current = {
        let map = state.sessions.lock().unwrap();
        map.get(&session_id)
            .map(|(_, t)| t == &token)
            .unwrap_or(false)
    };
    if !still_current {
        let _ = channel.close().await;
        return Err("连接已取消".into());
    }

    let sid = session_id.clone();
    let slot_token = token.clone();
    let sessions = state.sessions.clone();
    tokio::spawn(async move {
        let b64 = base64::engine::general_purpose::STANDARD;
        let is_current = |sessions: &Arc<StdMutex<HashMap<String, SessionSlot>>>| {
            sessions
                .lock()
                .unwrap()
                .get(&sid)
                .map(|(_, t)| t == &slot_token)
                .unwrap_or(false)
        };
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(SessionCmd::Data(bytes)) => {
                        if let Err(e) = channel.data(bytes.as_slice()).await {
                            if is_current(&sessions) {
                                let _ = app.emit("ssh:closed", ClosedPayload {
                                    session_id: sid.clone(),
                                    reason: format!("SSH 连接已断开：{e}"),
                                });
                            }
                            break;
                        }
                    }
                    Some(SessionCmd::Resize(w, h)) => {
                        let _ = channel.window_change(w, h, 0, 0).await;
                    }
                    Some(SessionCmd::Close) | None => {
                        let _ = channel.close().await;
                        break;
                    }
                },
                msg = channel.wait() => match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        // epoch 栅栏：重连后旧 channel 的迟到数据直接丢弃
                        if !is_current(&sessions) {
                            break;
                        }
                        let payload = DataPayload {
                            session_id: sid.clone(),
                            data: b64.encode(&data),
                        };
                        let _ = app.emit("ssh:data", payload);
                    }
                    Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                        if is_current(&sessions) {
                            let _ = app.emit("ssh:closed", ClosedPayload {
                                session_id: sid.clone(),
                                reason: "SSH 连接已断开（网络中断或远端关闭）".into(),
                            });
                        }
                        break;
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        if is_current(&sessions) {
                            let _ = app.emit("ssh:closed", ClosedPayload {
                                session_id: sid.clone(),
                                reason: format!("远程进程退出（code {exit_status}）"),
                            });
                        }
                        break;
                    }
                    _ => {}
                },
            }
        }
        // 只有仍然属于本次连接时才移除；重连后旧 channel 不能把新会话删掉
        let mut map = sessions.lock().unwrap();
        if map.get(&sid).map(|(_, t)| t == &slot_token).unwrap_or(false) {
            map.remove(&sid);
        }
    });

    Ok(session_id)
}

pub fn write(sessions: &SshState, session_id: &str, data: &str) -> Result<(), String> {
    let map = sessions.sessions.lock().unwrap();
    let (tx, _) = map.get(session_id).ok_or("会话不存在")?;
    tx.send(SessionCmd::Data(data.as_bytes().to_vec()))
        .map_err(|_| "会话已关闭".to_string())
}

pub fn resize(sessions: &SshState, session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
    let map = sessions.sessions.lock().unwrap();
    let (tx, _) = map.get(session_id).ok_or("会话不存在")?;
    tx.send(SessionCmd::Resize(cols, rows))
        .map_err(|_| "会话已关闭".to_string())
}

pub fn close(sessions: &SshState, session_id: &str) {
    let mut map = sessions.sessions.lock().unwrap();
    if let Some((tx, _)) = map.remove(session_id) {
        let _ = tx.send(SessionCmd::Close);
    }
}

/// 执行一次命令，返回 (stdout, stderr, exit_code)
pub async fn exec_capture(
    handle: &SshHandle,
    command: &str,
) -> Result<(String, String, i32), String> {
    let mut channel = open_channel(handle).await?;
    channel
        .exec(false, command)
        .await
        .map_err(|e| format!("exec 失败：{e}"))?;

    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut exit: i32 = -1;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => out.extend_from_slice(&data),
            Some(ChannelMsg::ExtendedData { data, .. }) => err.extend_from_slice(&data),
            Some(ChannelMsg::ExitStatus { exit_status }) => exit = exit_status as i32,
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    let _ = channel.close().await;

    Ok((
        String::from_utf8_lossy(&out).to_string(),
        String::from_utf8_lossy(&err).to_string(),
        exit,
    ))
}

/// 在独立文件连接上执行二进制输出命令（用于远端点云采样），避免占用交互连接；支持取消
pub async fn exec_binary_file(
    state: &SshState,
    host_id: i64,
    command: &str,
    cancel: Option<Arc<AtomicBool>>,
    max_bytes: usize,
) -> Result<(Vec<u8>, String, i32), String> {
    let handle = get_file_handle(state, host_id, None).await?;
    let mut channel = open_channel(&handle).await?;
    channel
        .exec(false, command)
        .await
        .map_err(|e| format!("exec 失败：{e}"))?;

    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut exit: i32 = -1;
    loop {
        if cancel
            .as_deref()
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            let _ = channel.close().await;
            return Err("__cancelled__".into());
        }
        match tokio::time::timeout(Duration::from_millis(120), channel.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                out.extend_from_slice(&data);
                if out.len() > max_bytes {
                    let _ = channel.close().await;
                    return Err(format!("远端采样返回数据过大：超过 {} 字节", max_bytes));
                }
            }
            Ok(Some(ChannelMsg::ExtendedData { data, .. })) => err.extend_from_slice(&data),
            Ok(Some(ChannelMsg::ExitStatus { exit_status })) => exit = exit_status as i32,
            // Eof 只表示 stdout 关闭，退出码随后才到；继续等到 Close/通道结束
            Ok(Some(ChannelMsg::Eof)) => {}
            Ok(Some(ChannelMsg::Close) | None) => break,
            Ok(Some(_)) => {}
            Err(_) => {}
        }
    }
    let _ = channel.close().await;
    Ok((
        out,
        String::from_utf8_lossy(&err).to_string(),
        exit,
    ))
}

/// 已连接会话的往返延迟：复用连接执行一个空命令，避免反复新建 TCP 触发 sshd 限流
pub async fn latency(
    state: &SshState,
    host_id: i64,
    password: Option<String>,
) -> Result<u64, String> {
    let handle = get_handle(state, host_id, password).await?;
    let started = std::time::Instant::now();
    exec_capture(&handle, ":").await?;
    Ok((started.elapsed().as_millis() as u64).max(1))
}

/// 一次性命令（从池里取连接，断了自动重连一次）
pub async fn exec_command(
    state: &SshState,
    host_id: i64,
    password: Option<String>,
    command: &str,
) -> Result<String, String> {
    let handle = get_handle(state, host_id, password.clone()).await?;
    match exec_capture(&handle, command).await {
        Ok((out, err, code)) => {
            if out.trim().is_empty() && !err.trim().is_empty() {
                return Err(err.trim().to_string());
            }
            let _ = code;
            Ok(out.trim_end().to_string())
        }
        Err(first) => {
            state.handles.lock().await.remove(&host_id);
            state.chains.lock().await.remove(&host_id);
            let handle = get_handle(state, host_id, password).await?;
            let (out, _, _) = exec_capture(&handle, command)
                .await
                .map_err(|e| format!("{first} / 重连后仍失败：{e}"))?;
            Ok(out.trim_end().to_string())
        }
    }
}

/// 表单连通性测试：不写库、直接连
pub async fn test_connection(
    host_id: Option<i64>,
    host: String,
    port: i64,
    username: String,
    auth_type: String,
    password: String,
    private_key: String,
    passphrase: String,
    jump_chain: String,
) -> Result<String, String> {
    let mut conn = db::HostConn {
        id: 0,
        name: String::new(),
        host,
        port,
        username,
        auth_type,
        password,
        private_key,
        passphrase,
        jump_chain,
        routes: String::new(),
        startup_commands: String::new(),
    };
    // 编辑已保存主机时密码框留空，测试连接要沿用库里已保存的凭据
    if let Some(id) = host_id {
        if let Ok(Some(saved)) = db::get_host(id) {
            if conn.password.trim().is_empty() {
                conn.password = saved.password;
            }
            if conn.private_key.trim().is_empty() {
                conn.private_key = saved.private_key;
            }
            if conn.passphrase.trim().is_empty() {
                conn.passphrase = saved.passphrase;
            }
        }
    }
    let (handle, _chain) = connect_with_chain(&conn, None).await?;
    let (out, _, _) = exec_capture(&handle, "echo SSHTools_OK").await?;
    let _ = handle
        .disconnect(russh::Disconnect::ByApplication, "test done", "en")
        .await;
    if out.contains("SSHTools_OK") {
        Ok("认证成功，远程命令可执行".into())
    } else {
        Ok("认证成功".into())
    }
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("s{:x}", nanos)
}
