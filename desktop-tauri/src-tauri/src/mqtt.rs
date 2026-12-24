//! MQTT：连接 / 订阅 / 发布，事件回传前端
//!
//! 设计参照 HexHub 的 MQTT 面板：一个 broker = 一个会话，
//! 连接状态、收到的消息都通过事件推送，前端不做轮询。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use rumqttc::{AsyncClient, Event, Incoming, MqttOptions, QoS};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

use crate::db;
use crate::secrets;

#[derive(Default, Clone)]
pub struct MqttState {
    pub clients: Arc<Mutex<HashMap<String, ClientEntry>>>,
}

pub struct ClientEntry {
    pub client: AsyncClient,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MqttEvent {
    session_id: String,
    kind: String,
    topic: Option<String>,
    payload: Option<String>,
    qos: Option<u8>,
    retain: Option<bool>,
    ts: String,
    message: Option<String>,
}

fn resolve_endpoint(host: &str, port: u16) -> String {
    use std::net::ToSocketAddrs;
    if let Ok(addrs) = (host, port).to_socket_addrs() {
        if let Some(addr) = addrs.filter(|a| a.is_ipv4()).next() {
            return addr.ip().to_string();
        }
    }
    host.to_string()
}

fn now_ts() -> String {
    chrono::Local::now().format("%H:%M:%S%.3f").to_string()
}

fn qos_from(v: u8) -> QoS {
    match v {
        0 => QoS::AtMostOnce,
        1 => QoS::AtLeastOnce,
        _ => QoS::ExactlyOnce,
    }
}

#[tauri::command]
pub async fn mqtt_connect(
    app: AppHandle,
    state: tauri::State<'_, MqttState>,
    broker_id: i64,
) -> Result<String, String> {
    let sid = format!("mqtt-{broker_id}");
    if state.clients.lock().await.contains_key(&sid) {
        return Ok(sid);
    }

    let broker = db::get_broker(broker_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Broker id={broker_id} 不存在"))?;

    if broker.scheme.to_lowercase().contains("ssl") || broker.scheme.to_lowercase() == "mqtts" {
        return Err("暂不支持 TLS（mqtts）连接".into());
    }

    let client_id = if broker.client_id.trim().is_empty() {
        format!("sshtools-{}-{}", std::process::id(), broker_id)
    } else {
        broker.client_id.clone()
    };

    // 域名优先解析 IPv4：部分网络 IPv6 无路由时，rumqttc 直连会一直 network timeout
    let endpoint = resolve_endpoint(&broker.host, broker.port as u16);
    let mut opts = MqttOptions::new(client_id, endpoint, broker.port as u16);
    opts.set_keep_alive(Duration::from_secs(broker.keepalive.max(5) as u64));
    opts.set_clean_session(true);
    if !broker.username.trim().is_empty() {
        let pw = secrets::resolve_password(&broker.password).unwrap_or_default();
        opts.set_credentials(broker.username.clone(), pw);
    }

    let (client, mut eventloop) = AsyncClient::new(opts, 256);
    state.clients.lock().await.insert(
        sid.clone(),
        ClientEntry {
            client: client.clone(),
        },
    );

    let sid_ev = sid.clone();
    // 150ms 批量推送：高频心跳不会一条一条触发前端重渲染
    let (batch_tx, mut batch_rx) = tokio::sync::mpsc::unbounded_channel::<MqttEvent>();
    let app_batch = app.clone();
    let sid_batch = sid.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(150));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            let mut batch: Vec<MqttEvent> = Vec::new();
            let mut closed = false;
            loop {
                match batch_rx.try_recv() {
                    Ok(ev) => {
                        batch.push(ev);
                        if batch.len() >= 2000 {
                            break;
                        }
                    }
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                        closed = true;
                        break;
                    }
                }
            }
            if !batch.is_empty() {
                let _ = app_batch.emit("mqtt:batch", &batch);
            }
            if closed {
                let _ = sid_batch;
                break;
            }
        }
    });
    tokio::spawn(async move {
        loop {
            match eventloop.poll().await {
                Ok(event) => match event {
                    Event::Incoming(Incoming::ConnAck(_)) => {
                        let _ = app.emit(
                            "mqtt:event",
                            MqttEvent {
                                session_id: sid_ev.clone(),
                                kind: "connected".into(),
                                topic: None,
                                payload: None,
                                qos: None,
                                retain: None,
                                ts: now_ts(),
                                message: Some("连接成功".into()),
                            },
                        );
                    }
                    Event::Incoming(Incoming::Publish(p)) => {
                        let _ = batch_tx.send(MqttEvent {
                            session_id: sid_ev.clone(),
                            kind: "message".into(),
                            topic: Some(p.topic.clone()),
                            payload: Some(String::from_utf8_lossy(&p.payload).to_string()),
                            qos: Some(match p.qos {
                                QoS::AtMostOnce => 0,
                                QoS::AtLeastOnce => 1,
                                QoS::ExactlyOnce => 2,
                            }),
                            retain: Some(p.retain),
                            ts: now_ts(),
                            message: None,
                        });
                    }
                    Event::Incoming(Incoming::Disconnect) => {
                        let _ = app.emit(
                            "mqtt:event",
                            MqttEvent {
                                session_id: sid_ev.clone(),
                                kind: "disconnected".into(),
                                topic: None,
                                payload: None,
                                qos: None,
                                retain: None,
                                ts: now_ts(),
                                message: Some("连接已断开".into()),
                            },
                        );
                        break;
                    }
                    _ => {}
                },
                Err(e) => {
                    let _ = app.emit(
                        "mqtt:event",
                        MqttEvent {
                            session_id: sid_ev.clone(),
                            kind: "error".into(),
                            topic: None,
                            payload: None,
                            qos: None,
                            retain: None,
                            ts: now_ts(),
                            message: Some(e.to_string()),
                        },
                    );
                    // rumqttc 内部会自动重连，这里只退避避免刷屏
                    tokio::time::sleep(Duration::from_millis(800)).await;
                }
            }
        }
    });

    Ok(sid)
}

#[tauri::command]
pub async fn mqtt_subscribe(
    state: tauri::State<'_, MqttState>,
    session_id: String,
    topic: String,
    qos: u8,
) -> Result<(), String> {
    let guard = state.clients.lock().await;
    let entry = guard.get(&session_id).ok_or("MQTT 会话不存在")?;
    entry
        .client
        .subscribe(topic, qos_from(qos))
        .await
        .map_err(|e| format!("订阅失败：{e}"))
}

#[tauri::command]
pub async fn mqtt_unsubscribe(
    state: tauri::State<'_, MqttState>,
    session_id: String,
    topic: String,
) -> Result<(), String> {
    let guard = state.clients.lock().await;
    let entry = guard.get(&session_id).ok_or("MQTT 会话不存在")?;
    entry
        .client
        .unsubscribe(topic)
        .await
        .map_err(|e| format!("取消订阅失败：{e}"))
}

#[tauri::command]
pub async fn mqtt_publish(
    state: tauri::State<'_, MqttState>,
    session_id: String,
    topic: String,
    payload: String,
    qos: u8,
    retain: bool,
) -> Result<(), String> {
    let guard = state.clients.lock().await;
    let entry = guard.get(&session_id).ok_or("MQTT 会话不存在")?;
    entry
        .client
        .publish(topic, qos_from(qos), retain, payload.into_bytes())
        .await
        .map_err(|e| format!("发布失败：{e}"))
}

#[tauri::command]
pub async fn mqtt_disconnect(
    state: tauri::State<'_, MqttState>,
    session_id: String,
) -> Result<(), String> {
    let entry = state.clients.lock().await.remove(&session_id);
    if let Some(e) = entry {
        let _ = e.client.disconnect().await;
    }
    Ok(())
}
