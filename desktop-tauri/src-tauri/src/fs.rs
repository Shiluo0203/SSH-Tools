//! 文件层：远程 SFTP 浏览/传输 + 本地文件浏览 + 远程日志读取
//!
//! 设计参照 HexHub / Edge Tools 的共同做法：
//! - 目录列表一次 readdir 拿全字段，不做逐条 stat
//! - 传输按字节回调进度，可取消，失败单独报错
//! - 本地与远程用同一套条目结构，双栏直接复用

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use std::io::SeekFrom;

use base64::Engine as _;
use russh_sftp::client::{Config as SftpConfig, SftpSession};
use russh_sftp::protocol::FileType;
use russh::ChannelMsg;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::ssh::{self, SshState};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: i64,
    pub perms: String,
}

const MAX_EDIT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CLOUD_BYTES: u64 = 512 * 1024 * 1024;
const MAX_CLOUD_CHUNK: u32 = 16 * 1024 * 1024;
const MAX_CLOUD_SAMPLE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFile {
    pub name: String,
    pub data_b64: String,
    pub size: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChunk {
    pub data_b64: String,
    pub total_size: u64,
    pub read: usize,
}

fn binary_file_from_bytes(path: &str, bytes: Vec<u8>) -> Result<BinaryFile, String> {
    let size = bytes.len() as u64;
    let data_b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(BinaryFile {
        name: base_name(path),
        data_b64,
        size,
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub name: String,
    pub content: String,
    pub size: u64,
    pub eol: String,
    pub bom: bool,
}

#[derive(Default, Clone)]
pub struct FsState {
    cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

fn cloud_cancel_flag(
    fs_state: &FsState,
    cancel_id: &Option<String>,
) -> Result<Option<Arc<AtomicBool>>, String> {
    match cancel_id {
        None => Ok(None),
        Some(id) => {
            let map = fs_state.cancels.lock().unwrap();
            match map.get(id) {
                Some(flag) => {
                    if flag.load(Ordering::Relaxed) {
                        Err("__cancelled__".into())
                    } else {
                        Ok(Some(flag.clone()))
                    }
                }
                None => Err("__cancelled__".into()),
            }
        }
    }
}

#[tauri::command]
pub fn cloud_cancel_start(fs_state: State<'_, FsState>, cancel_id: String) {
    fs_state
        .cancels
        .lock()
        .unwrap()
        .insert(cancel_id, Arc::new(AtomicBool::new(false)));
}

#[tauri::command]
pub fn cloud_cancel_end(fs_state: State<'_, FsState>, cancel_id: String) {
    fs_state.cancels.lock().unwrap().remove(&cancel_id);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgress {
    transfer_id: String,
    name: String,
    transferred: u64,
    total: u64,
    state: String,
    message: String,
}

fn emit(app: &AppHandle, p: TransferProgress) {
    let _ = app.emit("transfer:progress", p);
}

/// 目录浏览等轻量 SFTP 操作并发保持 4，对嵌入式设备最温和
const SFTP_READS_BROWSE: usize = 4;
/// 图片/点云预览走独立文件连接，读并发提到 8
const SFTP_READS_PREVIEW: usize = 8;
/// 大文件下载走独立文件连接，读并发提到 12，高延迟链路下吞吐约提升 1.8 倍
const SFTP_READS_DOWNLOAD: usize = 12;

async fn sftp_for_reads(
    state: &SshState,
    host_id: i64,
    max_concurrent_reads: usize,
) -> Result<SftpSession, String> {
    // 文件传输走专用连接，不再与终端/延迟探针争抢同一条 SSH 连接
    let handle = ssh::get_file_handle(state, host_id, None).await?;
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("打开 SFTP 通道失败：{e}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("请求 sftp 子系统失败：{e}"))?;
    // russh-sftp 默认 10 秒请求超时；允许高延迟链路慢一些回应
    let mut config = SftpConfig::default();
    config.request_timeout_secs = 120;
    config.max_concurrent_reads = max_concurrent_reads;
    config.max_concurrent_writes = 8;
    SftpSession::new_with_config(channel.into_stream(), config)
        .await
        .map_err(|e| format!("初始化 SFTP 会话失败：{e}"))
}

async fn sftp_for(state: &SshState, host_id: i64) -> Result<SftpSession, String> {
    sftp_for_reads(state, host_id, SFTP_READS_BROWSE).await
}

fn mode_string(mode: Option<u32>, is_dir: bool, is_link: bool) -> String {
    let m = mode.unwrap_or(0);
    let mut s = String::with_capacity(10);
    s.push(if is_link {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    });
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    for (bit, ch) in bits {
        s.push(if m & bit != 0 { ch } else { '-' });
    }
    s
}

fn join_remote(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn base_name(path: &str) -> String {
    path.rsplit(|c| c == '/' || c == '\\')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}

/// 内置编辑器只允许普通文本文件；日志、系统凭据与伪文件一律拒绝。
fn edit_block_reason(path: &str) -> Option<&'static str> {
    let norm = path.replace('\\', "/").to_lowercase();
    let name = norm.rsplit('/').next().unwrap_or("");
    if norm.contains("/var/log/") || norm.ends_with("/var/log") {
        return Some("系统日志目录中的文件不支持编辑");
    }
    if norm.starts_with("/proc/")
        || norm.starts_with("/sys/")
        || norm.starts_with("/dev/")
        || norm.starts_with("/run/")
    {
        return Some("系统运行时文件不支持编辑");
    }
    if norm == "/etc/shadow"
        || norm == "/etc/gshadow"
        || norm == "/etc/sudoers"
        || norm.starts_with("/etc/sudoers.d/")
    {
        return Some("系统凭据文件不支持编辑");
    }
    if name.ends_with(".log")
        || name.contains(".log.")
        || name.ends_with(".log.gz")
        || matches!(
            name,
            "syslog" | "messages" | "secure" | "auth.log" | "wtmp" | "btmp" | "lastlog"
        )
    {
        return Some("日志文件不支持编辑");
    }
    None
}

fn text_file_from_bytes(path: &str, bytes: Vec<u8>) -> Result<TextFile, String> {
    if bytes.len() as u64 > MAX_EDIT_BYTES {
        return Err(format!(
            "文件超过 {} MB，暂不支持在编辑器中打开",
            MAX_EDIT_BYTES / 1024 / 1024
        ));
    }
    if bytes.iter().any(|b| *b == 0) {
        return Err("这是二进制文件，暂不支持编辑".to_string());
    }
    let (bom, body) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (true, &bytes[3..])
    } else {
        (false, &bytes[..])
    };
    let raw = std::str::from_utf8(body)
        .map_err(|_| "文件不是 UTF-8 文本，暂不支持编辑".to_string())?
        .to_string();
    let eol = if raw.contains("\r\n") { "CRLF" } else { "LF" }.to_string();
    let content = raw.replace("\r\n", "\n").replace('\r', "\n");
    Ok(TextFile {
        name: base_name(path),
        content,
        size: bytes.len() as u64,
        eol,
        bom,
    })
}

fn text_to_bytes(content: &str, eol: &str, bom: bool) -> Result<Vec<u8>, String> {
    let mut encoded = if eol == "CRLF" {
        content.replace('\n', "\r\n")
    } else {
        content.to_string()
    };
    if bom {
        encoded.insert_str(0, "\u{feff}");
    }
    let bytes = encoded.into_bytes();
    if bytes.len() as u64 > MAX_EDIT_BYTES {
        return Err(format!(
            "内容超过 {} MB，未保存",
            MAX_EDIT_BYTES / 1024 / 1024
        ));
    }
    Ok(bytes)
}

// ==================== 远程 ====================

#[tauri::command]
pub async fn sftp_home(state: State<'_, SshState>, host_id: i64) -> Result<String, String> {
    let sftp = sftp_for(&state, host_id).await?;
    let home = sftp
        .canonicalize(".")
        .await
        .map_err(|e| format!("获取家目录失败：{e}"))?;
    let _ = sftp.close().await;
    Ok(home.to_string())
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<Vec<FsEntry>, String> {
    let sftp = sftp_for(&state, host_id).await?;
    let mut entries = Vec::new();
    let dir = sftp
        .read_dir(path.as_str())
        .await
        .map_err(|e| format!("读取目录 {path} 失败：{e}"))?;
    for item in dir {
        let name = item.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = item.metadata();
        let ftype: FileType = meta.file_type();
        let is_dir = ftype.is_dir();
        let is_symlink = ftype.is_symlink();
        entries.push(FsEntry {
            name: name.clone(),
            path: join_remote(&path, &name),
            is_dir,
            is_symlink,
            size: meta.size.unwrap_or(0),
            mtime: meta.mtime.map(|v| v as i64).unwrap_or(0),
            perms: mode_string(meta.permissions, is_dir, is_symlink),
        });
    }
    let _ = sftp.close().await;
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<FsEntry, String> {
    let sftp = sftp_for_reads(&state, host_id, SFTP_READS_BROWSE).await?;
    let meta = sftp
        .metadata(path.as_str())
        .await
        .map_err(|e| format!("读取 {path} 信息失败：{e}"))?;
    let ftype: FileType = meta.file_type();
    let is_dir = ftype.is_dir();
    let is_symlink = ftype.is_symlink();
    let _ = sftp.close().await;
    Ok(FsEntry {
        name: base_name(&path),
        path,
        is_dir,
        is_symlink,
        size: meta.size.unwrap_or(0),
        mtime: meta.mtime.map(|v| v as i64).unwrap_or(0),
        perms: mode_string(meta.permissions, is_dir, is_symlink),
    })
}

#[tauri::command]
pub async fn sftp_dir_size(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<u64, String> {
    let sftp = sftp_for(&state, host_id).await?;
    let mut total = 0u64;
    let mut stack = vec![path.clone()];
    while let Some(dir) = stack.pop() {
        let list = sftp
            .read_dir(dir.as_str())
            .await
            .map_err(|e| format!("统计目录 {dir} 失败：{e}"))?;
        for item in list {
            let name = item.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let meta = item.metadata();
            let ftype: FileType = meta.file_type();
            // 软链接不跟随，避免目录环和重复计数
            if ftype.is_symlink() {
                continue;
            }
            let child = join_remote(&dir, &name);
            if ftype.is_dir() {
                stack.push(child);
            } else {
                total = total.saturating_add(meta.size.unwrap_or(0));
            }
        }
    }
    let _ = sftp.close().await;
    Ok(total)
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<(), String> {
    let sftp = sftp_for(&state, host_id).await?;
    let res = sftp.create_dir(path.as_str()).await;
    let _ = sftp.close().await;
    res.map_err(|e| format!("新建目录失败：{e}"))
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, SshState>,
    host_id: i64,
    from: String,
    to: String,
) -> Result<(), String> {
    let sftp = sftp_for(&state, host_id).await?;
    let res = sftp.rename(from.as_str(), to.as_str()).await;
    let _ = sftp.close().await;
    res.map_err(|e| format!("重命名失败：{e}"))
}

#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<(), String> {
    let sftp = sftp_for(&state, host_id).await?;
    let meta = sftp
        .metadata(path.as_str())
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    let res = if meta.file_type().is_dir() {
        sftp.remove_dir(path.as_str()).await
    } else {
        sftp.remove_file(path.as_str()).await
    };
    let _ = sftp.close().await;
    res.map_err(|e| format!("删除失败：{e}"))
}

fn partial_download_path(target: &Path, transfer_id: &str) -> PathBuf {
    let safe_id: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    let mut name = target.as_os_str().to_os_string();
    name.push(format!(".{safe_id}.sshtools-part"));
    PathBuf::from(name)
}

fn retryable_download_error(message: &str) -> bool {
    !message.contains("已取消") && !message.contains("本地") && !message.contains("直接下载目录")
}

#[allow(clippy::too_many_arguments)]
async fn download_via_cat(
    app: &AppHandle,
    state: &SshState,
    host_id: i64,
    remote_path: &str,
    part: &Path,
    name: &str,
    transfer_id: &str,
    total: u64,
    cancel: &AtomicBool,
) -> Result<u64, String> {
    let handle = ssh::get_file_handle(state, host_id, None).await?;
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("cat 通道打开失败：{e}"))?;
    let q = shell_quote(remote_path);
    let cmd = format!(
        "if command -v nice >/dev/null 2>&1; then exec nice -n 10 cat -- {q}; else exec cat -- {q}; fi"
    );
    channel
        .exec(false, cmd)
        .await
        .map_err(|e| format!("cat 通道启动失败：{e}"))?;
    let mut local = tokio::fs::File::create(part)
        .await
        .map_err(|e| format!("打开本地临时文件失败：{e}"))?;
    let mut done: u64 = 0;
    let mut last = Instant::now();
    let mut stderr = Vec::new();
    let mut exit: i32 = -1;
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = channel.close().await;
            return Err("已取消".into());
        }
        match tokio::time::timeout(Duration::from_millis(250), channel.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                local
                    .write_all(&data)
                    .await
                    .map_err(|e| format!("写入本地文件失败：{e}"))?;
                done += data.len() as u64;
                if last.elapsed() > Duration::from_millis(150) {
                    emit(
                        app,
                        TransferProgress {
                            transfer_id: transfer_id.to_string(),
                            name: name.to_string(),
                            transferred: done,
                            total,
                            state: "running".into(),
                            message: "cat 流式传输".into(),
                        },
                    );
                    last = Instant::now();
                }
            }
            Ok(Some(ChannelMsg::ExtendedData { data, .. })) => stderr.extend_from_slice(&data),
            Ok(Some(ChannelMsg::ExitStatus { exit_status })) => exit = exit_status as i32,
            // Eof 只代表 stdout 结束，退出码随后到达，继续等待 Close
            Ok(Some(ChannelMsg::Eof)) => {}
            Ok(Some(ChannelMsg::Close) | None) => break,
            Ok(Some(_)) => {}
            Err(_) => {}
        }
    }
    let _ = local.flush().await;
    let _ = channel.close().await;
    if cancel.load(Ordering::Relaxed) {
        return Err("已取消".into());
    }
    if exit != 0 || done == 0 && total > 0 {
        return Err(format!(
            "cat 读取失败（exit {exit}）：{}",
            String::from_utf8_lossy(&stderr).trim()
        ));
    }
    if total > 0 && done != total {
        return Err(format!("cat 传输不完整：{done}/{total} 字节"));
    }
    Ok(done)
}

#[allow(clippy::too_many_arguments)]
async fn download_attempt(
    app: &AppHandle,
    state: &SshState,
    host_id: i64,
    remote_path: &str,
    part: &Path,
    name: &str,
    transfer_id: &str,
    total_out: &mut u64,
    cancel: &AtomicBool,
) -> Result<u64, String> {
    let sftp = sftp_for_reads(state, host_id, SFTP_READS_DOWNLOAD).await?;
    let meta = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| format!("读取 {remote_path} 失败：{e}"))?;
    if meta.file_type().is_dir() {
        return Err("暂不支持直接下载目录，请进入目录后选择文件".to_string());
    }
    let total = meta.size.unwrap_or(0);
    *total_out = total;

    let mut done = tokio::fs::metadata(part).await.map(|m| m.len()).unwrap_or(0);
    if total > 0 && done > total {
        tokio::fs::remove_file(part).await.map_err(|e| format!("清理本地临时文件失败：{e}"))?;
        done = 0;
    }
    if total > 0 && done == total {
        let _ = sftp.close().await;
        return Ok(done);
    }
    // 单文件优先走 exec cat 流式快路径：没有 SFTP 分块往返，高延迟链路更快；
    // 失败（权限不足/远端不支持）自动回退到下面的 SFTP 分块读取。
    if done == 0 {
        match download_via_cat(
            app,
            state,
            host_id,
            remote_path,
            part,
            name,
            transfer_id,
            total,
            cancel,
        )
        .await
        {
            Ok(n) => return Ok(n),
            Err(e) if e.contains("已取消") => {
                let _ = sftp.close().await;
                return Err(e);
            }
            Err(e) => {
                eprintln!("[sftp] cat 快路径失败，回退 SFTP：{e}");
                let _ = tokio::fs::remove_file(part).await;
            }
        }
    }

    let mut remote = sftp
        .open(remote_path)
        .await
        .map_err(|e| format!("打开远程文件失败：{e}"))?;
    if done > 0 {
        remote
            .seek(SeekFrom::Start(done))
            .await
            .map_err(|e| format!("定位远程续传位置失败：{e}"))?;
    }
    let mut local = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(part)
        .await
        .map_err(|e| format!("打开本地临时文件失败：{e}"))?;
    if done == 0 {
        local.set_len(0).await.map_err(|e| format!("清空本地临时文件失败：{e}"))?;
    }
    local
        .seek(SeekFrom::Start(done))
        .await
        .map_err(|e| format!("定位本地续传位置失败：{e}"))?;

    let mut buf = vec![0u8; 256 * 1024];
    let mut last = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = local.flush().await;
            return Err("已取消".to_string());
        }
        let n = remote
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远程数据失败：{e}"))?;
        if n == 0 {
            break;
        }
        local
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败：{e}"))?;
        done += n as u64;
        if last.elapsed() > Duration::from_millis(150) || (total > 0 && done >= total) {
            emit(
                app,
                TransferProgress {
                    transfer_id: transfer_id.to_string(),
                    name: name.to_string(),
                    transferred: done,
                    total,
                    state: "running".into(),
                    message: String::new(),
                },
            );
            last = Instant::now();
        }
    }
    local.flush().await.map_err(|e| format!("写入本地文件失败：{e}"))?;
    if total > 0 && done != total {
        return Err(format!("远程数据不完整：已接收 {done}/{total} 字节"));
    }
    let _ = sftp.close().await;
    Ok(done)
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, SshState>,
    fs_state: State<'_, FsState>,
    host_id: i64,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    on_exists: Option<String>,
) -> Result<u64, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    fs_state
        .cancels
        .lock()
        .unwrap()
        .insert(transfer_id.clone(), cancel.clone());

    let name = Path::new(&remote_path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| remote_path.clone());
    let policy = on_exists.unwrap_or_else(|| "overwrite".into());

    let result = async {
        let mut target = PathBuf::from(&local_path);
        if tokio::fs::try_exists(&target).await.unwrap_or(false) {
            match policy.as_str() {
                "skip" => return Ok(SkipMark::Skipped),
                "rename" => target = free_local_path(&target),
                _ => {}
            }
        }
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("创建本地目录失败：{e}"))?;
        }

        // 先写同目录临时文件，下载完整后再替换；失败重试从已有字节位置继续，
        // 不会留下半个正式文件，也不会在下载开始时破坏已有同名文件。
        let part = partial_download_path(&target, &transfer_id);
        let mut total = 0;
        let mut done = 0;
        let mut completed = false;
        let mut last_error = String::new();
        for attempt in 1..=3 {
            match download_attempt(
                &app,
                &state,
                host_id,
                &remote_path,
                &part,
                &name,
                &transfer_id,
                &mut total,
                &cancel,
            )
            .await
            {
                Ok(n) => {
                    done = n;
                    completed = true;
                    break;
                }
                Err(e) => {
                    let can_retry = retryable_download_error(&e) && attempt < 3;
                    last_error = e;
                    if !can_retry {
                        break;
                    }
                    let transferred = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
                    emit(
                        &app,
                        TransferProgress {
                            transfer_id: transfer_id.clone(),
                            name: name.clone(),
                            transferred,
                            total,
                            state: "running".into(),
                            message: format!("连接波动，正在续传（第 {}/3 次）", attempt + 1),
                        },
                    );
                    tokio::time::sleep(Duration::from_millis(600 * attempt as u64)).await;
                }
            }
        }
        if !completed {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(last_error);
        }

        if tokio::fs::try_exists(&target).await.unwrap_or(false) {
            tokio::fs::remove_file(&target)
                .await
                .map_err(|e| format!("替换本地同名文件失败：{e}"))?;
        }
        tokio::fs::rename(&part, &target)
            .await
            .map_err(|e| format!("保存本地文件 {} 失败：{e}", target.display()))?;
        Ok(SkipMark::Done(done, target.to_string_lossy().to_string()))
    }
    .await;

    fs_state.cancels.lock().unwrap().remove(&transfer_id);
    match &result {
        Ok(SkipMark::Done(done, path)) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: *done,
                total: *done,
                state: "done".into(),
                message: path.clone(),
            },
        ),
        Ok(SkipMark::Skipped) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: 0,
                total: 0,
                state: "skipped".into(),
                message: "本地已存在，已跳过".into(),
            },
        ),
        Err(e) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: 0,
                total: 0,
                state: if e.contains("已取消") { "cancelled" } else { "error" }.into(),
                message: e.to_string(),
            },
        ),
    }
    match result {
        Ok(SkipMark::Done(done, _)) => Ok(done),
        Ok(SkipMark::Skipped) => Ok(0),
        Err(e) => Err(e),
    }
}

// ==================== tar 流式目录传输 ====================

fn safe_id_part(transfer_id: &str) -> String {
    transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect()
}

fn sanitize_tar_rel(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_start_matches("./").trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in trimmed.split('/') {
        if comp.is_empty() || comp == "." {
            continue;
        }
        if comp == ".." {
            return None;
        }
        out.push(comp);
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn tar_is_zero_block(block: &[u8]) -> bool {
    block.iter().all(|&b| b == 0)
}

fn tar_field_str(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).to_string()
}

fn tar_parse_size(field: &[u8]) -> u64 {
    // 标准八进制；少数实现会在高位使用 base-256
    if field.first().map(|&b| b & 0x80 != 0).unwrap_or(false) {
        let mut v: u64 = 0;
        for &b in &field[..8.min(field.len())] {
            v = (v << 8) | (b as u64);
        }
        return v & 0x7fff_ffff_ffff_ffff;
    }
    let s = tar_field_str(field);
    u64::from_str_radix(s.trim(), 8).unwrap_or(0)
}

enum TarBody {
    File(tokio::fs::File),
    Name(Vec<u8>),
    Skip,
}

struct TarExtractor {
    root: PathBuf,
    pending: Vec<u8>,
    cur: Option<(TarBody, u64, usize)>, // body, remaining bytes, padding after body
    pad: usize,
    long_name: Option<String>,
    finished: bool,
    files: u64,
}

impl TarExtractor {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            pending: Vec::new(),
            cur: None,
            pad: 0,
            long_name: None,
            finished: false,
            files: 0,
        }
    }

    async fn feed(&mut self, data: &[u8]) -> Result<(), String> {
        self.pending.extend_from_slice(data);
        self.process().await
    }

    async fn process(&mut self) -> Result<(), String> {
        loop {
            if self.finished {
                self.pending.clear();
                return Ok(());
            }
            if self.pad > 0 {
                if self.pending.is_empty() {
                    return Ok(());
                }
                let take = self.pad.min(self.pending.len());
                self.pending.drain(..take);
                self.pad -= take;
                continue;
            }
            if let Some((body, remaining, pad_after)) = self.cur.take() {
                if self.pending.is_empty() {
                    self.cur = Some((body, remaining, pad_after));
                    return Ok(());
                }
                let take = (remaining as usize).min(self.pending.len());
                let chunk: Vec<u8> = self.pending.drain(..take).collect();
                let left = remaining - take as u64;
                let next_body = match body {
                    TarBody::File(mut f) => {
                        f.write_all(&chunk)
                            .await
                            .map_err(|e| format!("写入本地文件失败：{e}"))?;
                        if left == 0 {
                            let _ = f.flush().await;
                            None
                        } else {
                            Some(TarBody::File(f))
                        }
                    }
                    TarBody::Name(mut buf) => {
                        buf.extend_from_slice(&chunk);
                        if left == 0 {
                            let s = String::from_utf8_lossy(&buf).trim_end_matches('\0').to_string();
                            self.long_name = Some(s);
                            None
                        } else {
                            Some(TarBody::Name(buf))
                        }
                    }
                    TarBody::Skip => None,
                };
                if let Some(b) = next_body {
                    self.cur = Some((b, left, pad_after));
                } else if left == 0 {
                    self.pad = pad_after;
                }
                continue;
            }
            if self.pending.len() < 512 {
                return Ok(());
            }
            let header: Vec<u8> = self.pending.drain(..512).collect();
            if tar_is_zero_block(&header) {
                self.finished = true;
                self.pending.clear();
                return Ok(());
            }
            let typeflag = header[156];
            let raw_name = {
                let name = tar_field_str(&header[0..100]);
                let prefix = tar_field_str(&header[345..500]);
                if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}/{name}")
                }
            };
            let size = tar_parse_size(&header[124..136]);
            let pad_after = ((512 - (size % 512)) % 512) as usize;
            let long_name = self.long_name.take();
            let full_name = long_name.unwrap_or(raw_name);
            match typeflag {
                b'L' | b'K' => {
                    self.cur = Some((TarBody::Name(Vec::new()), size, pad_after));
                }
                b'x' | b'g' => {
                    self.cur = Some((TarBody::Skip, size, pad_after));
                }
                b'5' => {
                    if let Some(rel) = sanitize_tar_rel(&full_name) {
                        tokio::fs::create_dir_all(self.root.join(rel))
                            .await
                            .map_err(|e| format!("创建本地目录失败：{e}"))?;
                    }
                }
                b'0' | 0 => {
                    if let Some(rel) = sanitize_tar_rel(&full_name) {
                        let target = self.root.join(rel);
                        if let Some(parent) = target.parent() {
                            tokio::fs::create_dir_all(parent)
                                .await
                                .map_err(|e| format!("创建本地目录失败：{e}"))?;
                        }
                        let f = tokio::fs::File::create(&target)
                            .await
                            .map_err(|e| format!("创建本地文件失败：{e}"))?;
                        self.files += 1;
                        self.cur = Some((TarBody::File(f), size, pad_after));
                    } else {
                        self.cur = Some((TarBody::Skip, size, pad_after));
                    }
                }
                _ => {
                    // 软链接/硬链接/设备节点等不落盘，避免越界或权限问题
                    self.cur = Some((TarBody::Skip, size, pad_after));
                }
            }
        }
    }
}

/// 目录下载：远端 `nice -n 10 tar -C <dir> -cf - .` 单流回传，本机临时目录解包完成后原子替换
#[tauri::command]
pub async fn sftp_download_tar(
    app: AppHandle,
    state: State<'_, SshState>,
    fs_state: State<'_, FsState>,
    host_id: i64,
    remote_dir: String,
    local_dir: String,
    transfer_id: String,
) -> Result<u64, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    fs_state
        .cancels
        .lock()
        .unwrap()
        .insert(transfer_id.clone(), cancel.clone());
    let name = base_name(&remote_dir);
    let result = async {
        let handle = ssh::get_file_handle(&state, host_id, None).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("tar 通道打开失败：{e}"))?;
        let q = shell_quote(&remote_dir);
        let cmd = format!(
            "if command -v nice >/dev/null 2>&1; then exec nice -n 10 tar -C {q} -cf - .; else exec tar -C {q} -cf - .; fi"
        );
        channel
            .exec(false, cmd)
            .await
            .map_err(|e| format!("tar 通道启动失败：{e}"))?;

        let target = PathBuf::from(&local_dir);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("创建本地目录失败：{e}"))?;
        }
        let staging = partial_download_path(&target, &transfer_id);
        if tokio::fs::try_exists(&staging).await.unwrap_or(false) {
            let _ = tokio::fs::remove_dir_all(&staging).await;
        }
        tokio::fs::create_dir_all(&staging)
            .await
            .map_err(|e| format!("创建本地临时目录失败：{e}"))?;
        let mut extractor = TarExtractor::new(staging.clone());
        let mut archive_bytes: u64 = 0;
        let mut stderr = Vec::new();
        let mut exit: i32 = -1;
        let mut last = Instant::now();
        let mut failure: Option<String> = None;

        loop {
            if cancel.load(Ordering::Relaxed) {
                failure = Some("已取消".into());
                break;
            }
            match tokio::time::timeout(Duration::from_millis(250), channel.wait()).await {
                Ok(Some(ChannelMsg::Data { data })) => {
                    archive_bytes += data.len() as u64;
                    if let Err(e) = extractor.feed(&data).await {
                        failure = Some(e);
                        break;
                    }
                    if last.elapsed() > Duration::from_millis(150) {
                        emit(
                            &app,
                            TransferProgress {
                                transfer_id: transfer_id.clone(),
                                name: name.clone(),
                                transferred: archive_bytes,
                                total: 0,
                                state: "running".into(),
                                message: "tar 流式传输".into(),
                            },
                        );
                        last = Instant::now();
                    }
                }
                Ok(Some(ChannelMsg::ExtendedData { data, .. })) => stderr.extend_from_slice(&data),
                Ok(Some(ChannelMsg::ExitStatus { exit_status })) => exit = exit_status as i32,
                Ok(Some(ChannelMsg::Eof)) => {}
                Ok(Some(ChannelMsg::Close) | None) => break,
                Ok(Some(_)) => {}
                Err(_) => {}
            }
        }
        let _ = channel.close().await;
        if let Some(e) = failure {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(e);
        }
        if exit != 0 {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(format!(
                "远端 tar 失败（exit {exit}）：{}",
                String::from_utf8_lossy(&stderr).trim()
            ));
        }
        if !extractor.finished && extractor.cur.is_some() {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err("tar 数据不完整（目录可能包含长路径软链接或传输中断）".into());
        }
        if tokio::fs::try_exists(&target).await.unwrap_or(false) {
            if target.is_dir() {
                tokio::fs::remove_dir_all(&target)
                    .await
                    .map_err(|e| format!("替换本地目录失败：{e}"))?;
            } else {
                tokio::fs::remove_file(&target)
                    .await
                    .map_err(|e| format!("替换本地同名文件失败：{e}"))?;
            }
        }
        tokio::fs::rename(&staging, &target)
            .await
            .map_err(|e| format!("保存本地目录失败：{e}"))?;
        Ok(archive_bytes)
    }
    .await;
    fs_state.cancels.lock().unwrap().remove(&transfer_id);
    match &result {
        Ok(done) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: *done,
                total: *done,
                state: "done".into(),
                message: local_dir.clone(),
            },
        ),
        Err(e) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: 0,
                total: 0,
                state: if e.contains("已取消") { "cancelled" } else { "error" }.into(),
                message: e.to_string(),
            },
        ),
    }
    result
}

struct LocalTarEntry {
    rel: String,
    path: PathBuf,
    is_dir: bool,
    size: u64,
    mode: u32,
    mtime: u64,
}

fn collect_local_tar_entries(
    base: &Path,
    dir: &Path,
    out: &mut Vec<LocalTarEntry>,
) -> Result<u64, String> {
    let mut children: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| format!("读取本地目录 {} 失败：{e}", dir.display()))?
        .filter_map(|e| e.ok())
        .collect();
    children.sort_by_key(|e| e.file_name());
    let mut total = 0u64;
    for ent in children {
        let path = ent.path();
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let rel = path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::MetadataExt;
            meta.mode() & 0o777
        };
        #[cfg(not(unix))]
        let mode = if meta.is_dir() { 0o755 } else { 0o644 };
        if meta.is_dir() {
            out.push(LocalTarEntry {
                rel,
                path: path.clone(),
                is_dir: true,
                size: 0,
                mode,
                mtime,
            });
            total += collect_local_tar_entries(base, &path, out)?;
        } else if meta.is_file() {
            let size = meta.len();
            out.push(LocalTarEntry {
                rel,
                path,
                is_dir: false,
                size,
                mode,
                mtime,
            });
            total += size;
        }
    }
    Ok(total)
}

fn tar_write_octal(field: &mut [u8], value: u64) {
    let width = field.len().saturating_sub(1);
    let text = format!("{:0width$o}", value, width = width);
    let bytes = text.as_bytes();
    let start = bytes.len().saturating_sub(width);
    field[..width].fill(b'0');
    field[..width].copy_from_slice(&bytes[start..start + width.min(bytes.len())]);
    field[width] = 0;
}

fn build_tar_header(name: &str, typeflag: u8, size: u64, mode: u32, mtime: u64) -> [u8; 512] {
    let mut h = [0u8; 512];
    let nb = name.as_bytes();
    let take = nb.len().min(100);
    h[..take].copy_from_slice(&nb[..take]);
    tar_write_octal(&mut h[100..108], mode as u64);
    tar_write_octal(&mut h[108..116], 0);
    tar_write_octal(&mut h[116..124], 0);
    tar_write_octal(&mut h[124..136], size);
    tar_write_octal(&mut h[136..148], mtime);
    h[148..156].fill(b' ');
    h[156] = typeflag;
    h[257..263].copy_from_slice(b"ustar\0");
    h[263..265].copy_from_slice(b"00");
    let sum: u32 = h.iter().map(|&b| b as u32).sum();
    let text = format!("{:06o}\0 ", sum);
    h[148..156].copy_from_slice(&text.as_bytes()[..8]);
    h
}

async fn channel_send_tar(
    channel: &mut russh::Channel<russh::client::Msg>,
    data: &[u8],
) -> Result<(), String> {
    channel
        .data(data)
        .await
        .map_err(|e| format!("发送 tar 数据失败：{e}"))
}

/// 目录上传：本地边打包边通过 SSH 通道写入远端 `tar -xf -`，先落临时目录再替换
#[tauri::command]
pub async fn sftp_upload_tar(
    app: AppHandle,
    state: State<'_, SshState>,
    fs_state: State<'_, FsState>,
    host_id: i64,
    local_dir: String,
    remote_dir: String,
    transfer_id: String,
) -> Result<u64, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    fs_state
        .cancels
        .lock()
        .unwrap()
        .insert(transfer_id.clone(), cancel.clone());
    let name = base_name(&local_dir);
    let result = async {
        let local_base = PathBuf::from(&local_dir);
        let mut entries = Vec::new();
        let total = collect_local_tar_entries(&local_base, &local_base, &mut entries)?;
        let handle = ssh::get_file_handle(&state, host_id, None).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("tar 上传通道打开失败：{e}"))?;
        let remote_clean = remote_dir.trim_end_matches('/');
        let safe = safe_id_part(&transfer_id);
        let tmp = format!("{remote_clean}.sshtools-part-{safe}");
        let rq = shell_quote(remote_clean);
        let tq = shell_quote(&tmp);
        let cmd = format!(
            "set -e; rm -rf {tq}; mkdir -p {tq}; tar -xf - -C {tq}; if [ -e {rq} ]; then mkdir -p {rq}; cp -a {tq}/. {rq}/; rm -rf {tq}; else mv {tq} {rq}; fi"
        );
        channel
            .exec(false, cmd)
            .await
            .map_err(|e| format!("tar 上传通道启动失败：{e}"))?;

        let mut sent: u64 = 0;
        let mut last = Instant::now();
        let mut aborted: Option<String> = None;
        for ent in &entries {
            if cancel.load(Ordering::Relaxed) {
                aborted = Some("已取消".into());
                break;
            }
            let mut rel = ent.rel.clone();
            let typeflag = if ent.is_dir { b'5' } else { b'0' };
            if ent.is_dir && !rel.ends_with('/') {
                rel.push('/');
            }
            // GNU 长文件名扩展，支持深层目录超过 100 字节的情况
            if rel.len() > 100 {
                let mut long = rel.clone();
                long.push('\0');
                let lh = build_tar_header("././@LongLink", b'L', long.len() as u64, 0o644, ent.mtime);
                channel_send_tar(&mut channel, &lh).await?;
                channel_send_tar(&mut channel, long.as_bytes()).await?;
                let pad = (512 - (long.len() % 512)) % 512;
                if pad > 0 {
                    channel_send_tar(&mut channel, &vec![0u8; pad]).await?;
                }
            }
            let header = build_tar_header(
                &rel,
                typeflag,
                if ent.is_dir { 0 } else { ent.size },
                ent.mode,
                ent.mtime,
            );
            channel_send_tar(&mut channel, &header).await?;
            if !ent.is_dir {
                let mut f = tokio::fs::File::open(&ent.path)
                    .await
                    .map_err(|e| format!("打开本地文件 {} 失败：{e}", ent.path.display()))?;
                let mut buf = vec![0u8; 128 * 1024];
                let mut written: u64 = 0;
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        aborted = Some("已取消".into());
                        break;
                    }
                    let n = f
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("读取本地文件失败：{e}"))?;
                    if n == 0 {
                        break;
                    }
                    channel_send_tar(&mut channel, &buf[..n]).await?;
                    written += n as u64;
                    sent += n as u64;
                    if last.elapsed() > Duration::from_millis(150) {
                        emit(
                            &app,
                            TransferProgress {
                                transfer_id: transfer_id.clone(),
                                name: name.clone(),
                                transferred: sent,
                                total,
                                state: "running".into(),
                                message: "tar 流式上传".into(),
                            },
                        );
                        last = Instant::now();
                    }
                }
                if aborted.is_some() {
                    break;
                }
                let pad = (512 - (written % 512) as usize % 512) % 512;
                if pad > 0 {
                    channel_send_tar(&mut channel, &vec![0u8; pad]).await?;
                }
            }
        }
        if let Some(e) = aborted {
            let _ = channel.close().await;
            return Err(e);
        }
        // 归档结束：两个全零块
        channel_send_tar(&mut channel, &vec![0u8; 1024]).await?;
        let _ = channel.eof().await;

        let mut stderr = Vec::new();
        let mut exit: i32 = -1;
        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = channel.close().await;
                return Err("已取消".into());
            }
            match tokio::time::timeout(Duration::from_millis(250), channel.wait()).await {
                Ok(Some(ChannelMsg::ExtendedData { data, .. })) => stderr.extend_from_slice(&data),
                Ok(Some(ChannelMsg::Data { data })) => stderr.extend_from_slice(&data),
                Ok(Some(ChannelMsg::ExitStatus { exit_status })) => exit = exit_status as i32,
                Ok(Some(ChannelMsg::Eof)) => {}
                Ok(Some(ChannelMsg::Close) | None) => break,
                Ok(Some(_)) => {}
                Err(_) => {}
            }
        }
        let _ = channel.close().await;
        if exit != 0 {
            return Err(format!(
                "远端解包失败（exit {exit}）：{}",
                String::from_utf8_lossy(&stderr).trim()
            ));
        }
        Ok(sent)
    }
    .await;
    fs_state.cancels.lock().unwrap().remove(&transfer_id);
    match &result {
        Ok(done) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: *done,
                total: *done,
                state: "done".into(),
                message: remote_dir.clone(),
            },
        ),
        Err(e) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: 0,
                total: 0,
                state: if e.contains("已取消") { "cancelled" } else { "error" }.into(),
                message: e.to_string(),
            },
        ),
    }
    result
}

/// 批量探测本地路径是否已存在，供前端在下载前一次性询问覆盖策略
#[tauri::command]
pub async fn local_exists(paths: Vec<String>) -> Result<Vec<bool>, String> {
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        out.push(tokio::fs::try_exists(&p).await.unwrap_or(false));
    }
    Ok(out)
}

enum SkipMark {
    Done(u64, String),
    Skipped,
}

/// 同名时找下一个可用名：`name (1).ext`、`name (2).ext` …
fn free_local_path(path: &Path) -> PathBuf {
    let parent = path.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    for i in 1..1000 {
        let cand = parent.join(format!("{stem} ({i}){ext}"));
        if !cand.exists() {
            return cand;
        }
    }
    parent.join(format!("{stem} (copy){ext}"))
}

#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<TextFile, String> {
    if let Some(reason) = edit_block_reason(&path) {
        return Err(reason.to_string());
    }
    let sftp = sftp_for(&state, host_id).await?;
    let meta = sftp
        .metadata(path.as_str())
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.file_type().is_dir() {
        return Err("目录不能在编辑器中打开".to_string());
    }
    if meta.size.unwrap_or(0) > MAX_EDIT_BYTES {
        let _ = sftp.close().await;
        return Err(format!(
            "文件超过 {} MB，暂不支持在编辑器中打开",
            MAX_EDIT_BYTES / 1024 / 1024
        ));
    }
    let mut remote = sftp
        .open(path.as_str())
        .await
        .map_err(|e| format!("打开远程文件失败：{e}"))?;
    let mut bytes = Vec::new();
    remote
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("读取远程文件失败：{e}"))?;
    let _ = sftp.close().await;
    text_file_from_bytes(&path, bytes)
}

#[tauri::command]
pub async fn sftp_read_binary(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
) -> Result<BinaryFile, String> {
    let sftp = sftp_for(&state, host_id).await?;
    let meta = sftp
        .metadata(path.as_str())
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.file_type().is_dir() {
        let _ = sftp.close().await;
        return Err("目录不能作为点云文件预览".to_string());
    }
    if meta.size.unwrap_or(0) > MAX_CLOUD_BYTES {
        let _ = sftp.close().await;
        return Err(format!(
            "点云文件超过 {} MB，暂不支持预览",
            MAX_CLOUD_BYTES / 1024 / 1024
        ));
    }
    let mut remote = sftp
        .open(path.as_str())
        .await
        .map_err(|e| format!("打开远程文件失败：{e}"))?;
    let mut bytes = Vec::new();
    remote
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("读取远程文件失败：{e}"))?;
    let _ = sftp.close().await;
    binary_file_from_bytes(&path, bytes)
}

fn cloud_size_guard(total: u64) -> Result<(), String> {
    if total > MAX_CLOUD_BYTES {
        return Err(format!(
            "点云文件超过 {} MB，暂不支持预览",
            MAX_CLOUD_BYTES / 1024 / 1024
        ));
    }
    Ok(())
}

fn cloud_chunk_response(total: u64, bytes: Vec<u8>) -> tauri::ipc::Response {
    // 原始二进制 IPC：前 8 字节为小端文件总大小，后面是当前分块数据
    let mut payload = Vec::with_capacity(8 + bytes.len());
    payload.extend_from_slice(&total.to_le_bytes());
    payload.extend_from_slice(&bytes);
    tauri::ipc::Response::new(payload)
}

async fn sftp_read_chunk_inner(
    state: &SshState,
    host_id: i64,
    path: &str,
    offset: u64,
    len: u32,
    cancel: Option<&AtomicBool>,
) -> Result<(u64, Vec<u8>), String> {
    if len == 0 || len > MAX_CLOUD_CHUNK {
        return Err(format!("无效的分块大小：{len}"));
    }
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err("__cancelled__".into());
    }
    let sftp = sftp_for_reads(state, host_id, SFTP_READS_PREVIEW).await?;
    let meta = sftp
        .metadata(path)
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.file_type().is_dir() {
        let _ = sftp.close().await;
        return Err("目录不能作为点云文件预览".to_string());
    }
    let total = meta.size.unwrap_or(0);
    if let Err(e) = cloud_size_guard(total) {
        let _ = sftp.close().await;
        return Err(e);
    }
    if offset >= total {
        let _ = sftp.close().await;
        return Ok((total, Vec::new()));
    }
    let want = (total - offset).min(len as u64) as usize;
    let mut remote = sftp
        .open(path)
        .await
        .map_err(|e| format!("打开远程文件失败：{e}"))?;
    remote
        .seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| format!("定位远程文件失败：{e}"))?;
    let mut bytes = Vec::with_capacity(want);
    let mut buf = [0u8; 64 * 1024];
    while bytes.len() < want {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            let _ = sftp.close().await;
            return Err("__cancelled__".into());
        }
        let take = (want - bytes.len()).min(buf.len());
        let n = remote
            .read(&mut buf[..take])
            .await
            .map_err(|e| format!("读取远程文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buf[..n]);
        // 预览读取已在独立文件连接上，不再人为 sleep，避免拖慢点云/图片加载
    }
    let _ = sftp.close().await;
    Ok((total, bytes))
}

#[tauri::command]
pub async fn sftp_read_chunk(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
    offset: u64,
    len: u32,
) -> Result<FileChunk, String> {
    let (total_size, bytes) =
        sftp_read_chunk_inner(&state, host_id, &path, offset, len, None).await?;
    let read = bytes.len();
    let data_b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(FileChunk {
        data_b64,
        total_size,
        read,
    })
}

#[tauri::command]
pub async fn sftp_read_chunk_raw(
    fs_state: State<'_, FsState>,
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
    offset: u64,
    len: u32,
    cancel_id: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let cancel = cloud_cancel_flag(&fs_state, &cancel_id)?;
    let (total_size, bytes) = sftp_read_chunk_inner(
        &state,
        host_id,
        &path,
        offset,
        len,
        cancel.as_deref(),
    )
    .await?;
    Ok(cloud_chunk_response(total_size, bytes))
}

/// 远端二进制 PCD 等步长均匀采样：在独立文件连接上执行固定 Python 采样脚本，
/// 仅回传采样后的原始记录（74MB → 约 4.6MB），避免整文件传输拖高设备延迟；
/// 远端无 python3 时由前端自动回退到完整读取。
#[tauri::command]
pub async fn sftp_sample_pcd_raw(
    fs_state: State<'_, FsState>,
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
    data_offset: u64,
    record_size: u32,
    max_points: u64,
    stride: u32,
    cancel_id: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    if record_size == 0 || record_size > 4096 {
        return Err(format!("无效的点云记录长度：{record_size}"));
    }
    if max_points == 0 || stride == 0 {
        return Err("无效的采样参数".into());
    }
    let sampled_points = (max_points - 1) / stride as u64 + 1;
    let expected_bytes = sampled_points
        .checked_mul(record_size as u64)
        .ok_or_else(|| "采样数据长度溢出".to_string())?;
    if expected_bytes > MAX_CLOUD_SAMPLE_BYTES {
        return Err(format!(
            "点云采样结果超过 {} MB，暂不支持远端采样",
            MAX_CLOUD_SAMPLE_BYTES / 1024 / 1024
        ));
    }
    let cancel = cloud_cancel_flag(&fs_state, &cancel_id)?;
    let script = r#"import sys
path = sys.argv[1]
data_off = int(sys.argv[2])
rec = int(sys.argv[3])
max_points = int(sys.argv[4])
stride = int(sys.argv[5])
out = sys.stdout.buffer
try:
    with open(path, 'rb') as f:
        f.seek(data_off)
        left = (max_points + stride - 1) // stride
        batch = 4096
        step = stride * rec
        while left > 0:
            take = batch if left > batch else left
            raw = f.read(take * step)
            if not raw:
                break
            parts = []
            i = 0
            n = len(raw)
            while i + rec <= n:
                parts.append(raw[i:i + rec])
                i += step
            if not parts:
                break
            out.write(b''.join(parts))
            left -= len(parts)
            if len(raw) < take * step:
                break
        out.flush()
except BrokenPipeError:
    try:
        sys.stdout.close()
    except Exception:
        pass
"#;
    let command = format!(
        "python3 -c {} {} {} {} {} {}",
        shell_quote(script),
        shell_quote(&path),
        data_offset,
        record_size,
        max_points,
        stride
    );
    let (bytes, stderr, exit) = ssh::exec_binary_file(
        &state,
        host_id,
        &command,
        cancel.clone(),
        expected_bytes as usize + 1024,
    )
    .await?;
    if cancel
        .as_deref()
        .is_some_and(|c| c.load(Ordering::Relaxed))
    {
        return Err("__cancelled__".into());
    }
    if exit != 0 {
        return Err(format!("远端采样不可用：{}", stderr.trim()));
    }
    if bytes.len() as u64 != expected_bytes {
        return Err(format!(
            "远端采样数据长度异常：{} / {} 字节",
            bytes.len(),
            expected_bytes
        ));
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
    content: String,
    eol: String,
    bom: bool,
) -> Result<u64, String> {
    if let Some(reason) = edit_block_reason(&path) {
        return Err(reason.to_string());
    }
    let bytes = text_to_bytes(&content, &eol, bom)?;
    let sftp = sftp_for(&state, host_id).await?;
    let mut remote = sftp
        .create(path.as_str())
        .await
        .map_err(|e| format!("打开远程文件失败：{e}"))?;
    remote
        .write_all(&bytes)
        .await
        .map_err(|e| format!("写入远程文件失败：{e}"))?;
    // 某些 SFTP 服务端在 flush/close 返回 Unknown/EOF，但写入已完成；真正的写错误在 write_all 已拦截。
    let _ = remote.flush().await;
    let _ = remote.close().await;
    let _ = sftp.close().await;
    Ok(bytes.len() as u64)
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, SshState>,
    fs_state: State<'_, FsState>,
    host_id: i64,
    local_path: String,
    remote_path: String,
    transfer_id: String,
) -> Result<u64, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    fs_state
        .cancels
        .lock()
        .unwrap()
        .insert(transfer_id.clone(), cancel.clone());

    let name = Path::new(&local_path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| local_path.clone());

    let result = async {
        let meta = tokio::fs::metadata(&local_path)
            .await
            .map_err(|e| format!("读取本地文件失败：{e}"))?;
        if meta.is_dir() {
            return Err("暂不支持直接上传目录，请选择文件".to_string());
        }
        let total = meta.len();
        let mut local = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| format!("打开本地文件失败：{e}"))?;
        let sftp = sftp_for(&state, host_id).await?;
        let mut remote = sftp
            .create(remote_path.as_str())
            .await
            .map_err(|e| format!("创建远程文件失败：{e}"))?;

        let mut buf = vec![0u8; 256 * 1024];
        let mut done: u64 = 0;
        let mut last = Instant::now();
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("已取消".to_string());
            }
            let n = local
                .read(&mut buf)
                .await
                .map_err(|e| format!("读取本地数据失败：{e}"))?;
            if n == 0 {
                break;
            }
            remote
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("写入远程文件失败：{e}"))?;
            done += n as u64;
            if last.elapsed() > Duration::from_millis(150) || done >= total {
                emit(
                    &app,
                    TransferProgress {
                        transfer_id: transfer_id.clone(),
                        name: name.clone(),
                        transferred: done,
                        total,
                        state: "running".into(),
                        message: String::new(),
                    },
                );
                last = Instant::now();
            }
        }
        // 部分 SFTP 服务端在 flush/close 时返回 Unknown/EOF，但数据已落盘；写失败在 write_all 已拦截
        let _ = remote.flush().await;
        let _ = remote.close().await;
        let _ = sftp.close().await;
        Ok(done)
    }
    .await;

    fs_state.cancels.lock().unwrap().remove(&transfer_id);
    match &result {
        Ok(done) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: *done,
                total: *done,
                state: "done".into(),
                message: remote_path.clone(),
            },
        ),
        Err(e) => emit(
            &app,
            TransferProgress {
                transfer_id: transfer_id.clone(),
                name: name.clone(),
                transferred: 0,
                total: 0,
                state: if e.contains("已取消") { "cancelled" } else { "error" }.into(),
                message: e.to_string(),
            },
        ),
    }
    result
}

#[tauri::command]
pub fn transfer_cancel(fs_state: State<'_, FsState>, transfer_id: String) {
    if let Some(flag) = fs_state.cancels.lock().unwrap().get(&transfer_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

// ==================== 日志 ====================

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 用 tail 读取文件尾部，避免整文件传输；返回 (内容, 实际路径)
#[tauri::command]
pub async fn log_tail(
    state: State<'_, SshState>,
    host_id: i64,
    path: String,
    lines: u32,
) -> Result<String, String> {
    let q = shell_quote(&path);
    let lower = path.to_ascii_lowercase();
    let line_count = lines.to_string();

    // 压缩日志/归档：不要直接把二进制丢给 UTF-8 解码，否则会显示乱码。
    // 单文件压缩流解压后取尾部；归档文件先列出内容，保证任何情况下都有可读预览。
    let cmd = if lower.ends_with(".tar.gz")
        || lower.ends_with(".tgz")
        || lower.ends_with(".tar.bz2")
        || lower.ends_with(".tbz")
        || lower.ends_with(".tbz2")
        || lower.ends_with(".tar.xz")
        || lower.ends_with(".txz")
        || lower.ends_with(".tar")
    {
        format!("tar -tf {q} | head -n {line_count}")
    } else if lower.ends_with(".zip")
        || lower.ends_with(".jar")
        || lower.ends_with(".war")
    {
        format!("unzip -l {q} | head -n {line_count}")
    } else if lower.ends_with(".7z") {
        format!("7z l {q} | head -n {line_count}")
    } else if lower.ends_with(".rar") {
        format!("unrar l {q} | head -n {line_count}")
    } else if lower.ends_with(".gz") {
        format!("gzip -cd {q} | tail -n {line_count}")
    } else if lower.ends_with(".bz2") {
        format!("bzip2 -cd {q} | tail -n {line_count}")
    } else if lower.ends_with(".xz") {
        format!("xz -cd {q} | tail -n {line_count}")
    } else if lower.ends_with(".zst") {
        format!("zstd -dc {q} | tail -n {line_count}")
    } else {
        format!("tail -n {lines} -- {q} 2>/dev/null || tail -n {lines} {q}")
    };

    ssh::exec_command(&state, host_id, None, &cmd).await
}

/// 日志目录里带 .log 或常见日志名的文件列表（复用 sftp_list，前端过滤）
#[tauri::command]
pub async fn log_open_hint(state: State<'_, SshState>, host_id: i64) -> Result<Vec<String>, String> {
    let cmd = "ls -1 /var/log 2>/dev/null | head -60";
    let out = ssh::exec_command(&state, host_id, None, cmd).await?;
    Ok(out
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect())
}

// ==================== 本地 ====================

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRoots {
    pub home: String,
    pub roots: Vec<String>,
}

#[tauri::command]
pub fn local_roots() -> LocalRoots {
    let home = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .to_string();
    let mut roots = vec![home.clone()];
    #[cfg(target_os = "windows")]
    {
        for c in b'A'..=b'Z' {
            let p = format!("{}:\\", c as char);
            if Path::new(&p).exists() {
                roots.push(p);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        roots.push("/".to_string());
    }
    LocalRoots { home, roots }
}

fn local_entry(path: &Path) -> Option<FsEntry> {
    let md = std::fs::symlink_metadata(path).ok()?;
    let name = path.file_name()?.to_string_lossy().to_string();
    let ft = md.file_type();
    let perms = if ft.is_symlink() {
        "l"
    } else if ft.is_dir() {
        "d"
    } else {
        "-"
    }
    .to_string();
    Some(FsEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir: ft.is_dir(),
        is_symlink: ft.is_symlink(),
        size: md.len(),
        mtime: md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
        perms,
    })
}

#[tauri::command]
pub fn local_list(path: String) -> Result<Vec<FsEntry>, String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("路径不存在：{path}"));
    }
    if !p.is_dir() {
        return Err(format!("不是目录：{path}"));
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&p).map_err(|e| format!("读取目录失败：{e}"))? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(item) = local_entry(&entry.path()) {
            out.push(item);
        }
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

#[tauri::command]
pub async fn local_dir_size(path: String) -> Result<u64, String> {
    let p = PathBuf::from(path);
    tokio::task::spawn_blocking(move || -> Result<u64, String> {
        if !p.exists() {
            return Err(format!("路径不存在：{}", p.display()));
        }
        if !p.is_dir() {
            return Err(format!("不是目录：{}", p.display()));
        }
        let mut total = 0u64;
        let mut stack = vec![p];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).map_err(|e| format!("读取目录 {} 失败：{e}", dir.display()))? {
                let entry = match entry {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let meta = match std::fs::symlink_metadata(entry.path()) {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    stack.push(entry.path());
                } else {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        Ok(total)
    })
    .await
    .map_err(|e| format!("统计目录失败：{e}"))?
}

#[tauri::command]
pub async fn local_read_text(path: String) -> Result<TextFile, String> {
    if let Some(reason) = edit_block_reason(&path) {
        return Err(reason.to_string());
    }
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.is_dir() {
        return Err("目录不能在编辑器中打开".to_string());
    }
    if meta.len() > MAX_EDIT_BYTES {
        return Err(format!(
            "文件超过 {} MB，暂不支持在编辑器中打开",
            MAX_EDIT_BYTES / 1024 / 1024
        ));
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| format!("读取文件失败：{e}"))?;
    text_file_from_bytes(&path, bytes)
}

#[tauri::command]
pub async fn local_read_binary(path: String) -> Result<BinaryFile, String> {
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.is_dir() {
        return Err("目录不能作为点云文件预览".to_string());
    }
    if meta.len() > MAX_CLOUD_BYTES {
        return Err(format!(
            "点云文件超过 {} MB，暂不支持预览",
            MAX_CLOUD_BYTES / 1024 / 1024
        ));
    }
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| format!("读取文件失败：{e}"))?;
    binary_file_from_bytes(&path, bytes)
}

async fn local_read_chunk_inner(
    path: &str,
    offset: u64,
    len: u32,
) -> Result<(u64, Vec<u8>), String> {
    if len == 0 || len > MAX_CLOUD_CHUNK {
        return Err(format!("无效的分块大小：{len}"));
    }
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|e| format!("读取 {path} 失败：{e}"))?;
    if meta.is_dir() {
        return Err("目录不能作为点云文件预览".to_string());
    }
    let total = meta.len();
    cloud_size_guard(total)?;
    if offset >= total {
        return Ok((total, Vec::new()));
    }
    let want = (total - offset).min(len as u64) as usize;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("打开文件失败：{e}"))?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| format!("定位文件失败：{e}"))?;
    let mut bytes = vec![0u8; want];
    let mut filled = 0usize;
    while filled < want {
        let n = file
            .read(&mut bytes[filled..])
            .await
            .map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    bytes.truncate(filled);
    Ok((total, bytes))
}

#[tauri::command]
pub async fn local_read_chunk(path: String, offset: u64, len: u32) -> Result<FileChunk, String> {
    let (total_size, bytes) = local_read_chunk_inner(&path, offset, len).await?;
    let read = bytes.len();
    let data_b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(FileChunk {
        data_b64,
        total_size,
        read,
    })
}

#[tauri::command]
pub async fn local_read_chunk_raw(
    path: String,
    offset: u64,
    len: u32,
) -> Result<tauri::ipc::Response, String> {
    let (total_size, bytes) = local_read_chunk_inner(&path, offset, len).await?;
    Ok(cloud_chunk_response(total_size, bytes))
}

#[tauri::command]
pub async fn local_write_text(
    path: String,
    content: String,
    eol: String,
    bom: bool,
) -> Result<u64, String> {
    if let Some(reason) = edit_block_reason(&path) {
        return Err(reason.to_string());
    }
    let bytes = text_to_bytes(&content, &eol, bom)?;
    tokio::fs::write(&path, &bytes)
        .await
        .map_err(|e| format!("写入文件失败：{e}"))?;
    Ok(bytes.len() as u64)
}

#[tauri::command]
pub fn local_downloads_dir() -> String {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|home| home.join("Downloads")))
        .unwrap_or_else(|| PathBuf::from("Downloads"))
        .to_string_lossy()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn partial_file_stays_beside_target_and_is_unique_per_transfer() {
        let target = std::env::temp_dir().join("downloads").join("a.log");
        let first = partial_download_path(&target, "down-1");
        let second = partial_download_path(&target, "down-2");
        assert_eq!(first.parent(), target.parent());
        assert_ne!(first, second);
        assert!(first.file_name().unwrap().to_string_lossy().starts_with("a.log.down-1"));
        assert!(first.to_string_lossy().ends_with(".sshtools-part"));
    }

    #[test]
    fn only_remote_failures_are_retried() {
        assert!(retryable_download_error("读取远程数据失败：request timed out"));
        assert!(!retryable_download_error("写入本地文件失败：disk full"));
        assert!(!retryable_download_error("已取消"));
        assert!(!retryable_download_error("暂不支持直接下载目录"));
    }

    #[test]
    fn renamed_download_is_a_file_not_a_nested_directory() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("sshtools-path-test-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("a.txt");
        std::fs::write(&target, b"old").unwrap();
        let renamed = free_local_path(&target);
        assert_eq!(renamed.parent(), Some(dir.as_path()));
        assert_eq!(renamed.file_name().unwrap().to_string_lossy(), "a (1).txt");
        std::fs::write(&renamed, b"new").unwrap();
        assert_eq!(free_local_path(&target).file_name().unwrap().to_string_lossy(), "a (2).txt");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
