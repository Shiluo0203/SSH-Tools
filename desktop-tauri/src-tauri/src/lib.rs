use serde::Serialize;
use tauri::AppHandle;

mod db;
mod fs;
mod mqtt;
mod secrets;
mod ssh;
mod tunnel;
mod update;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostView {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub username: String,
    pub auth_type: String,
    pub group_id: Option<i64>,
    pub jump_chain: String,
    pub routes: String,
    pub notes: String,
    pub startup_commands: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupView {
    pub id: i64,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerView {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub username: String,
    pub notes: String,
}

// ========== 数据库查询 ==========

#[tauri::command]
fn list_hosts() -> Result<Vec<HostView>, String> {
    let rows = db::list_hosts().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|h| HostView {
            id: h.id,
            name: h.name,
            host: h.host,
            port: h.port,
            username: h.username,
            auth_type: h.auth_type,
            group_id: h.group_id,
            jump_chain: h.jump_chain,
            routes: h.routes,
            notes: h.notes,
            startup_commands: h.startup_commands,
        })
        .collect())
}

#[tauri::command]
fn list_groups() -> Result<Vec<GroupView>, String> {
    let rows = db::list_groups().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(id, name)| GroupView { id, name })
        .collect())
}

#[tauri::command]
fn list_brokers() -> Result<Vec<BrokerView>, String> {
    let rows = db::list_brokers().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|b| BrokerView {
            id: b.id,
            name: b.name,
            host: b.host,
            port: b.port,
            username: b.username,
            notes: b.notes,
        })
        .collect())
}

#[tauri::command]
fn db_location() -> String {
    db::db_path().to_string_lossy().to_string()
}

#[tauri::command]
fn list_audit(limit: Option<i64>) -> Result<Vec<db::AuditRow>, String> {
    db::list_audit(limit.unwrap_or(200)).map_err(|e| e.to_string())
}

// ========== 主机 CRUD ==========

#[tauri::command]
fn save_host(input: db::HostInput) -> Result<i64, String> {
    let is_new = input.id.is_none();
    let brief = format!(
        "{} · {}@{}:{}",
        input.name, input.username, input.host, input.port
    );
    let id = db::save_host(input).map_err(|e| e.to_string())?;
    db::audit(
        if is_new { "host_create" } else { "host_update" },
        &brief,
        if is_new { "已新建主机" } else { "已更新主机配置" },
    );
    Ok(id)
}

#[tauri::command]
fn delete_host(id: i64) -> Result<(), String> {
    let brief = db::host_brief(id).unwrap_or_else(|| format!("主机 #{id}"));
    db::delete_host(id).map_err(|e| e.to_string())?;
    db::audit("host_delete", &brief, "已删除主机");
    Ok(())
}

/// 拓扑卡/多路由切换：只更新连接端点与跳板链
#[tauri::command]
fn update_host_endpoint(
    id: i64,
    host: String,
    port: i64,
    jump_chain: String,
) -> Result<(), String> {
    db::update_host_endpoint(id, &host, port, &jump_chain)?;
    let brief = db::host_brief(id).unwrap_or_else(|| format!("主机 #{id}"));
    db::audit("host_route", &brief, &format!("切换连接端点 {host}:{port}"));
    Ok(())
}

#[tauri::command]
fn update_host_routes(id: i64, routes: String) -> Result<(), String> {
    db::update_host_routes(id, &routes)
}

#[tauri::command]
fn move_host(id: i64, group_id: Option<i64>) -> Result<(), String> {
    db::move_host(id, group_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn create_group(name: String) -> Result<i64, String> {
    let id = db::create_group(&name).map_err(|e| e.to_string())?;
    db::audit("group_create", &name, "已新建分组");
    Ok(id)
}

#[tauri::command]
fn rename_group(id: i64, name: String) -> Result<(), String> {
    db::rename_group(id, &name).map_err(|e| e.to_string())?;
    db::audit("group_rename", &name, "已重命名分组");
    Ok(())
}

#[tauri::command]
fn delete_group(id: i64) -> Result<(), String> {
    db::delete_group(id).map_err(|e| e.to_string())?;
    db::audit("group_delete", &format!("分组 #{id}"), "已删除分组");
    Ok(())
}

// ========== MQTT Broker CRUD ==========

#[tauri::command]
fn save_broker(input: db::BrokerInput) -> Result<i64, String> {
    let is_new = input.id.is_none();
    let brief = format!("{} · {}:{}", input.name, input.host, input.port);
    let id = db::save_broker(input).map_err(|e| e.to_string())?;
    db::audit(
        "broker_save",
        &brief,
        if is_new { "已新建 MQTT Broker" } else { "已更新 MQTT Broker" },
    );
    Ok(id)
}

#[tauri::command]
fn delete_broker(id: i64) -> Result<(), String> {
    let brief = db::get_broker(id)
        .ok()
        .flatten()
        .map(|b| format!("{} · {}:{}", b.name, b.host, b.port))
        .unwrap_or_else(|| format!("Broker #{id}"));
    db::delete_broker(id).map_err(|e| e.to_string())?;
    db::audit("broker_delete", &brief, "已删除 MQTT Broker");
    Ok(())
}

// ========== SSH ==========

#[tauri::command]
async fn ssh_connect(
    app: AppHandle,
    state: tauri::State<'_, ssh::SshState>,
    host_id: i64,
    password: Option<String>,
    cols: u32,
    rows: u32,
    session_id: Option<String>,
) -> Result<String, String> {
    let sid = ssh::open_session(
        app,
        state.inner().clone(),
        host_id,
        password,
        cols,
        rows,
        session_id,
    )
    .await?;
    let target = db::host_brief(host_id).unwrap_or(sid.clone());
    db::audit("connect", &target, "终端会话已建立");
    Ok(sid)
}

#[tauri::command]
fn ssh_write(
    state: tauri::State<'_, ssh::SshState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    ssh::write(state.inner(), &session_id, &data)
}

#[tauri::command]
fn ssh_resize(
    state: tauri::State<'_, ssh::SshState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    ssh::resize(state.inner(), &session_id, cols, rows)
}

#[tauri::command]
fn ssh_close(state: tauri::State<'_, ssh::SshState>, session_id: String) {
    ssh::close(state.inner(), &session_id);
    db::audit("disconnect", &session_id, "终端会话已断开");
}

#[tauri::command]
async fn ssh_exec(
    state: tauri::State<'_, ssh::SshState>,
    host_id: i64,
    password: Option<String>,
    command: String,
) -> Result<String, String> {
    ssh::exec_command(state.inner(), host_id, password, &command).await
}

#[tauri::command]
async fn ssh_latency(
    state: tauri::State<'_, ssh::SshState>,
    host_id: i64,
    password: Option<String>,
) -> Result<u64, String> {
    ssh::latency(state.inner(), host_id, password).await
}

#[tauri::command]
async fn ssh_test(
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
    ssh::test_connection(
        host_id,
        host,
        port,
        username,
        auth_type,
        password,
        private_key,
        passphrase,
        jump_chain,
    )
    .await
}

// ========== 端口转发（本地 → 远端）==========

#[tauri::command]
async fn tunnel_start(
    tunnel_state: tauri::State<'_, tunnel::TunnelState>,
    ssh_state: tauri::State<'_, ssh::SshState>,
    host_id: i64,
    local_port: u16,
    dest_host: String,
    dest_port: u16,
) -> Result<tunnel::TunnelInfo, String> {
    let info = tunnel::start(
        tunnel_state.inner(),
        ssh_state.inner(),
        host_id,
        local_port,
        dest_host,
        dest_port,
    )
    .await?;
    db::audit(
        "tunnel_start",
        &format!("{} -> {}", info.local_port, info.dest),
        "端口转发已启动",
    );
    Ok(info)
}

#[tauri::command]
async fn tunnel_stop(
    state: tauri::State<'_, tunnel::TunnelState>,
    id: String,
) -> Result<bool, String> {
    let stopped = tunnel::stop(state.inner(), &id).await;
    if stopped {
        db::audit("tunnel_stop", &id, "端口转发已停止");
    }
    Ok(stopped)
}

#[tauri::command]
async fn tunnel_list(state: tauri::State<'_, tunnel::TunnelState>) -> Result<Vec<tunnel::TunnelInfo>, String> {
    Ok(tunnel::list(state.inner()).await)
}

struct ClipboardState(std::sync::Mutex<Option<arboard::Clipboard>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[tauri::command]
fn clipboard_get(state: tauri::State<'_, ClipboardState>) -> Result<String, String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
    }
    guard
        .as_mut()
        .expect("clipboard state initialized")
        .get_text()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn clipboard_set(state: tauri::State<'_, ClipboardState>, text: String) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
    }
    guard
        .as_mut()
        .expect("clipboard state initialized")
        .set_text(text)
        .map_err(|e| e.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ssh::SshState::default())
        .manage(ClipboardState(std::sync::Mutex::new(None)))
        .manage(fs::FsState::default())
        .manage(mqtt::MqttState::default())
        .manage(tunnel::TunnelState::default())
        .invoke_handler(tauri::generate_handler![
            list_hosts,
            list_groups,
            list_brokers,
            db_location,
            list_audit,
            save_host,
            delete_host,
            move_host,
            update_host_endpoint,
            update_host_routes,
            create_group,
            rename_group,
            delete_group,
            save_broker,
            delete_broker,
            ssh_connect,
            ssh_write,
            ssh_resize,
            ssh_close,
            ssh_exec,
            ssh_latency,
            ssh_test,
            tunnel_start,
            tunnel_stop,
            tunnel_list,
            clipboard_get,
            clipboard_set,
            fs::sftp_home,
            fs::sftp_list,
            fs::sftp_stat,
            fs::sftp_download_tar,
            fs::sftp_upload_tar,
            fs::sftp_dir_size,
            fs::sftp_mkdir,
            fs::sftp_rename,
            fs::sftp_delete,
            fs::sftp_download,
            fs::local_exists,
            fs::sftp_upload,
            fs::sftp_read_text,
            fs::sftp_write_text,
            fs::sftp_read_binary,
            fs::sftp_read_chunk,
            fs::sftp_read_chunk_raw,
            fs::sftp_sample_pcd_raw,
            fs::cloud_cancel_start,
            fs::cloud_cancel_end,
            fs::local_read_text,
            fs::local_write_text,
            fs::local_read_binary,
            fs::local_read_chunk,
            fs::local_read_chunk_raw,
            update::github_check_update,
            update::download_github_update,
            update::update_download_size,
            update::open_external_url,
            update::apply_update,
            fs::transfer_cancel,
            fs::log_tail,
            fs::log_open_hint,
            fs::local_roots,
            fs::local_list,
            fs::local_dir_size,
            fs::local_downloads_dir,
            mqtt::mqtt_connect,
            mqtt::mqtt_subscribe,
            mqtt::mqtt_unsubscribe,
            mqtt::mqtt_publish,
            mqtt::mqtt_disconnect
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
