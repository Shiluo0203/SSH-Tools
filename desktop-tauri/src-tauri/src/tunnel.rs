//! 本地端口转发（对应 HexHub 的 SSHTunnel）：
//! 在本机 127.0.0.1 上监听一个端口，把进来的 TCP 连接经现有 SSH 连接的
//! direct-tcpip 通道送到远端地址，适合把机器人内部的 Web / MQTT / 调试端口
//! 映射到本机浏览器或工具里。

use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::Mutex as TokioMutex;
use tokio::task::AbortHandle;

use crate::ssh::{self, SshState};

struct Entry {
    local_port: u16,
    dest: String,
    abort: AbortHandle,
}

#[derive(Clone, Default)]
pub struct TunnelState {
    items: Arc<TokioMutex<HashMap<String, Entry>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
    pub id: String,
    pub local_port: u16,
    pub dest: String,
}

pub async fn start(
    state: &TunnelState,
    ssh_state: &SshState,
    host_id: i64,
    local_port: u16,
    dest_host: String,
    dest_port: u16,
) -> Result<TunnelInfo, String> {
    if local_port < 1 {
        return Err("本地端口需在 1-65535 之间".into());
    }
    if dest_port < 1 {
        return Err("目标端口需在 1-65535 之间".into());
    }
    let dest_host = dest_host.trim().to_string();
    if dest_host.is_empty() {
        return Err("目标地址不能为空".into());
    }
    let handle = ssh::get_handle(ssh_state, host_id, None).await?;

    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|e| format!("本地端口 {local_port} 监听失败：{e}"))?;
    let bound = listener
        .local_addr()
        .map(|a| a.port())
        .unwrap_or(local_port);
    let dest = format!("{dest_host}:{dest_port}");
    let id = format!("t{}", uuid_like());

    let accept_handle = handle.clone();
    let accept_host = dest_host.clone();
    let task = tokio::spawn(async move {
        loop {
            let (mut sock, _peer) = match listener.accept().await {
                Ok(v) => v,
                Err(_) => break,
            };
            let handle = accept_handle.clone();
            let target = accept_host.clone();
            tokio::spawn(async move {
                match handle
                    .channel_open_direct_tcpip(target, dest_port as u32, "127.0.0.1", bound as u32)
                    .await
                {
                    Ok(channel) => {
                        let mut stream = Box::pin(channel.into_stream());
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
                    }
                    Err(_) => {
                        // 远端拒绝或端口无人监听：这条本地连接直接断开，不拖垮整个转发
                    }
                }
            });
        }
    });

    state.items.lock().await.insert(
        id.clone(),
        Entry {
            local_port: bound,
            dest: dest.clone(),
            abort: task.abort_handle(),
        },
    );

    Ok(TunnelInfo {
        id,
        local_port: bound,
        dest,
    })
}

pub async fn stop(state: &TunnelState, id: &str) -> bool {
    let removed = state.items.lock().await.remove(id);
    match removed {
        Some(entry) => {
            entry.abort.abort();
            true
        }
        None => false,
    }
}

pub async fn list(state: &TunnelState) -> Vec<TunnelInfo> {
    let items = state.items.lock().await;
    let mut out: Vec<TunnelInfo> = items
        .iter()
        .map(|(id, e)| TunnelInfo {
            id: id.clone(),
            local_port: e.local_port,
            dest: e.dest.clone(),
        })
        .collect();
    out.sort_by_key(|t| t.local_port);
    out
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}", nanos)
}
