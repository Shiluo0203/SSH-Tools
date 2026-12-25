use rusqlite::{Connection, Result, TransactionBehavior};
use std::time::Duration;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRow {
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

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct HostConn {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub username: String,
    pub auth_type: String,
    pub password: String,
    pub private_key: String,
    pub passphrase: String,
    pub jump_chain: String,
    pub routes: String,
    pub startup_commands: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInput {
    pub id: Option<i64>,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub username: String,
    pub auth_type: String,
    pub password: String,
    pub private_key: String,
    pub passphrase: String,
    pub jump_chain: String,
    #[serde(default)]
    pub routes: String,
    pub group_id: Option<i64>,
    pub notes: String,
    #[serde(default)]
    pub startup_commands: String,
}

pub fn db_path() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    #[cfg(not(target_os = "windows"))]
    let base = dirs::config_dir().unwrap_or_else(|| {
        dirs::home_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join(".config")
    });
    base.join("SSHTools").join("hosts.db")
}

fn migrate_audit_logs(conn: &mut Connection) -> Result<()> {
    // CREATE TABLE IF NOT EXISTS 不会给旧表补新字段。使用立即事务，避免应用启动时
    // 主机/分组/Broker 并发查询同时执行迁移而出现 duplicate column 或数据库锁冲突。
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old_columns = {
        let mut stmt = tx.prepare("PRAGMA table_info(audit_logs)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>>>()?;
        columns
    };
    let has = |name: &str| old_columns.iter().any(|c| c.eq_ignore_ascii_case(name));

    for (name, definition) in [
        ("ts", "TEXT NOT NULL DEFAULT ''"),
        ("level", "TEXT NOT NULL DEFAULT 'info'"),
        ("category", "TEXT NOT NULL DEFAULT 'legacy'"),
        ("target", "TEXT"),
        ("message", "TEXT NOT NULL DEFAULT ''"),
    ] {
        if !has(name) {
            tx.execute(
                &format!("ALTER TABLE audit_logs ADD COLUMN {name} {definition}"),
                [],
            )?;
        }
    }

    // 尽量承接更早期版本的列名；没有可对应的历史列时保留默认空值，不伪造时间。
    for (target, candidates) in [
        ("ts", &["created_at", "timestamp", "time"][..]),
        ("category", &["action", "kind"][..]),
        ("target", &["host", "host_name"][..]),
        ("message", &["details", "detail", "description"][..]),
    ] {
        if has(target) {
            continue;
        }
        if let Some(source) = candidates.iter().find(|name| has(name)) {
            tx.execute(
                &format!("UPDATE audit_logs SET {target} = {source}"),
                [],
            )?;
        }
    }

    // 旧版表还有 NOT NULL 且无默认值的列（如 actor/action/target_type/detail_json）。
    // 新版写入只填 ts/level/category/target/message，若不重建表，所有新审计都会因约束失败被丢弃。
    let blocking_legacy = {
        let mut stmt = tx.prepare("PRAGMA table_info(audit_logs)")?;
        let cols = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>>>()?;
        cols.iter().any(|(name, notnull, dflt)| {
            *notnull != 0
                && dflt.is_none()
                && (name.eq_ignore_ascii_case("action")
                    || name.eq_ignore_ascii_case("target_type"))
        })
    };
    if blocking_legacy {
        if has("detail_json") {
            // 把旧版 detail_json 里的主机地址/原因/用户补成可读的目标与内容，避免迁移后出现空列。
            let _ = tx.execute(
                "UPDATE audit_logs SET
                    target = CASE
                        WHEN COALESCE(target, '') = '' AND json_valid(COALESCE(detail_json, '{}'))
                        THEN COALESCE(json_extract(detail_json, '$.host'), '')
                        ELSE target END,
                    message = CASE
                        WHEN COALESCE(message, '') = '' AND json_valid(COALESCE(detail_json, '{}'))
                        THEN COALESCE(
                            json_extract(detail_json, '$.reason'),
                            json_extract(detail_json, '$.message'),
                            json_extract(detail_json, '$.user'),
                            ''
                        )
                        ELSE message END",
                [],
            );
        }
        let cat_expr = if has("action") {
            "COALESCE(NULLIF(category, ''), NULLIF(action, ''), 'legacy')"
        } else {
            "COALESCE(NULLIF(category, ''), 'legacy')"
        };
        tx.execute_batch(&format!(
            "CREATE TABLE audit_logs_rebuild (
                id       INTEGER PRIMARY KEY AUTOINCREMENT,
                ts       TEXT NOT NULL,
                level    TEXT NOT NULL DEFAULT 'info',
                category TEXT NOT NULL,
                target   TEXT,
                message  TEXT NOT NULL
            );
            INSERT INTO audit_logs_rebuild (id, ts, level, category, target, message)
            SELECT id,
                   COALESCE(ts, ''),
                   COALESCE(NULLIF(level, ''), 'info'),
                   {cat_expr},
                   COALESCE(target, ''),
                   COALESCE(message, '')
              FROM audit_logs;
            DROP TABLE audit_logs;
            ALTER TABLE audit_logs_rebuild RENAME TO audit_logs;"
        ))?;
    }
    tx.commit()
}

fn migrate_hosts(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old_columns = {
        let mut stmt = tx.prepare("PRAGMA table_info(hosts)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>>>()?;
        columns
    };
    let has = |name: &str| old_columns.iter().any(|c| c.eq_ignore_ascii_case(name));

    for (name, definition) in [
        ("private_key", "TEXT DEFAULT ''"),
        ("passphrase", "TEXT DEFAULT ''"),
        ("jump_chain", "TEXT DEFAULT '[]'"),
        ("notes", "TEXT DEFAULT ''"),
        ("group_id", "INTEGER"),
        ("startup_commands", "TEXT DEFAULT ''"),
        ("routes", "TEXT DEFAULT '[]'"),
    ] {
        if !has(name) {
            tx.execute(
                &format!("ALTER TABLE hosts ADD COLUMN {name} {definition}"),
                [],
            )?;
        }
    }
    tx.commit()
}

fn open() -> Result<Connection> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut conn = Connection::open(&path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS host_groups (
            id     INTEGER PRIMARY KEY AUTOINCREMENT,
            name   TEXT NOT NULL UNIQUE,
            sort   INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS hosts (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            name          TEXT NOT NULL,
            host          TEXT NOT NULL,
            port          INTEGER DEFAULT 22,
            username      TEXT NOT NULL,
            auth_type     TEXT DEFAULT 'password',
            password      TEXT DEFAULT '',
            private_key   TEXT DEFAULT '',
            passphrase    TEXT DEFAULT '',
            jump_host_id  INTEGER,
            jump_chain    TEXT DEFAULT '[]',
            tunnels       TEXT DEFAULT '[]',
            notes         TEXT DEFAULT '',
            group_id      INTEGER,
            startup_commands TEXT DEFAULT '',
            routes        TEXT DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS mqtt_brokers (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            name      TEXT NOT NULL,
            host      TEXT NOT NULL,
            port      INTEGER DEFAULT 1883,
            scheme    TEXT DEFAULT 'mqtt',
            client_id TEXT DEFAULT '',
            username  TEXT DEFAULT '',
            password  TEXT DEFAULT '',
            keepalive INTEGER DEFAULT 60,
            protocol  TEXT DEFAULT '3.1.1',
            topics    TEXT DEFAULT '[]',
            notes     TEXT DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS preferences (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS audit_logs (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            ts         TEXT NOT NULL,
            level      TEXT NOT NULL,
            category   TEXT NOT NULL,
            target     TEXT,
            message    TEXT NOT NULL
        );",
    )?;
    migrate_hosts(&mut conn)?;
    migrate_audit_logs(&mut conn)?;
    Ok(conn)
}

// ========== 查询 ==========

pub fn list_hosts() -> Result<Vec<HostRow>> {
    let conn = open()?;
    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, username, auth_type, group_id,
                COALESCE(jump_chain, '[]'), COALESCE(routes, '[]'), COALESCE(notes, ''),
                COALESCE(startup_commands, '')
           FROM hosts ORDER BY name COLLATE NOCASE",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(HostRow {
                id: r.get(0)?,
                name: r.get(1)?,
                host: r.get(2)?,
                port: r.get(3)?,
                username: r.get(4)?,
                auth_type: r.get(5)?,
                group_id: r.get(6)?,
                jump_chain: r.get(7)?,
                routes: r.get(8)?,
                notes: r.get(9)?,
                startup_commands: r.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn list_groups() -> Result<Vec<(i64, String)>> {
    let conn = open()?;
    let mut stmt = conn.prepare("SELECT id, name FROM host_groups ORDER BY sort, name")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerRow {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub username: String,
    pub notes: String,
}

pub fn list_brokers() -> Result<Vec<BrokerRow>> {
    let conn = open()?;
    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, COALESCE(username, ''), COALESCE(notes, '')
           FROM mqtt_brokers ORDER BY name COLLATE NOCASE",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(BrokerRow {
                id: r.get(0)?,
                name: r.get(1)?,
                host: r.get(2)?,
                port: r.get(3)?,
                username: r.get(4)?,
                notes: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_host(id: i64) -> Result<Option<HostConn>> {
    let conn = open()?;
    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, username, auth_type,
                COALESCE(password, ''), COALESCE(private_key, ''), COALESCE(passphrase, ''),
                COALESCE(jump_chain, '[]'), COALESCE(routes, '[]'), COALESCE(startup_commands, '')
           FROM hosts WHERE id = ?1",
    )?;
    let mut rows = stmt.query_map([id], |r| {
        Ok(HostConn {
            id: r.get(0)?,
            name: r.get(1)?,
            host: r.get(2)?,
            port: r.get(3)?,
            username: r.get(4)?,
            auth_type: r.get(5)?,
            password: r.get(6)?,
            private_key: r.get(7)?,
            passphrase: r.get(8)?,
            jump_chain: r.get(9)?,
            routes: r.get(10)?,
            startup_commands: r.get(11)?,
        })
    })?;
    match rows.next() {
        Some(row) => Ok(Some(row?)),
        None => Ok(None),
    }
}

pub fn host_brief(id: i64) -> Option<String> {
    let conn = open().ok()?;
    conn.query_row(
        "SELECT name || ' · ' || username || '@' || host || ':' || port FROM hosts WHERE id = ?1",
        [id],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

// ========== 写入 ==========

pub fn save_host(input: HostInput) -> Result<i64> {
    let conn = open()?;
    if let Some(id) = input.id {
        // 留空表示沿用已保存的凭据（与编辑弹窗占位提示一致）
        let (old_pw, old_key, old_pp): (String, String, String) = conn
            .query_row(
                "SELECT COALESCE(password,''), COALESCE(private_key,''), COALESCE(passphrase,'') FROM hosts WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or_default();
        let password = if input.password.is_empty() { old_pw } else { crate::secrets::encrypt(&input.password) };
        let private_key = if input.private_key.is_empty() { old_key } else { crate::secrets::encrypt(&input.private_key) };
        let passphrase = if input.passphrase.is_empty() { old_pp } else { crate::secrets::encrypt(&input.passphrase) };
        let routes = if input.routes.trim().is_empty() { "[]".to_string() } else { input.routes.clone() };
        conn.execute(
            "UPDATE hosts SET name=?1, host=?2, port=?3, username=?4, auth_type=?5,
                  password=?6, private_key=?7, passphrase=?8, jump_chain=?9,
                  notes=?10, group_id=?11, startup_commands=?12, routes=?13 WHERE id=?14",
            rusqlite::params![
                input.name, input.host, input.port, input.username, input.auth_type,
                password, private_key, passphrase, input.jump_chain,
                input.notes, input.group_id, input.startup_commands, routes, id
            ],
        )?;
        Ok(id)
    } else {
        let password = crate::secrets::encrypt(&input.password);
        let private_key = crate::secrets::encrypt(&input.private_key);
        let passphrase = crate::secrets::encrypt(&input.passphrase);
        let routes = if input.routes.trim().is_empty() { "[]".to_string() } else { input.routes.clone() };
        conn.execute(
            "INSERT INTO hosts (name, host, port, username, auth_type, password,
                 private_key, passphrase, jump_chain, notes, group_id, startup_commands, routes)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                input.name, input.host, input.port, input.username, input.auth_type,
                password, private_key, passphrase, input.jump_chain,
                input.notes, input.group_id, input.startup_commands, routes
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }
}

/// 拓扑卡/多路由切换：只改连接地址与跳板链，不触碰凭据
pub fn update_host_endpoint(
    id: i64,
    host: &str,
    port: i64,
    jump_chain: &str,
) -> Result<(), String> {
    let conn = open().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE hosts SET host=?1, port=?2, jump_chain=?3 WHERE id=?4",
        rusqlite::params![host, port, jump_chain, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn update_host_routes(id: i64, routes: &str) -> Result<(), String> {
    let conn = open().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE hosts SET routes=?1 WHERE id=?2",
        rusqlite::params![routes, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_host(id: i64) -> Result<()> {
    let conn = open()?;
    conn.execute("DELETE FROM hosts WHERE id=?1", [id])?;
    Ok(())
}

pub fn move_host(id: i64, group_id: Option<i64>) -> Result<()> {
    let conn = open()?;
    conn.execute("UPDATE hosts SET group_id=?1 WHERE id=?2", rusqlite::params![group_id, id])?;
    Ok(())
}

pub fn create_group(name: &str) -> Result<i64> {
    let conn = open()?;
    conn.execute("INSERT INTO host_groups (name, sort) VALUES (?1, 0)", [name])?;
    Ok(conn.last_insert_rowid())
}

pub fn rename_group(id: i64, name: &str) -> Result<()> {
    let conn = open()?;
    conn.execute("UPDATE host_groups SET name=?1 WHERE id=?2", rusqlite::params![name, id])?;
    Ok(())
}

pub fn delete_group(id: i64) -> Result<()> {
    let conn = open()?;
    conn.execute("UPDATE hosts SET group_id=NULL WHERE group_id=?1", [id])?;
    conn.execute("DELETE FROM host_groups WHERE id=?1", [id])?;
    Ok(())
}

// ========== 审计日志 ==========

pub fn audit(category: &str, target: &str, message: &str) {
    let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let conn = match open() {
        Ok(c) => c,
        Err(_) => return,
    };
    if let Err(e) = conn.execute(
        "INSERT INTO audit_logs (ts, level, category, target, message)
         VALUES (?1, 'info', ?2, ?3, ?4)",
        rusqlite::params![ts, category, target, message],
    ) {
        eprintln!("audit write failed: {e}");
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRow {
    pub id: i64,
    pub ts: String,
    pub category: String,
    pub target: String,
    pub message: String,
}

pub fn list_audit(limit: i64) -> Result<Vec<AuditRow>> {
    let conn = open()?;
    list_audit_from(&conn, limit)
}

fn list_audit_from(conn: &Connection, limit: i64) -> Result<Vec<AuditRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, ts, category, COALESCE(target, ''), message
           FROM audit_logs ORDER BY id DESC LIMIT ?1",
    )?;
    let rows = stmt
        .query_map([limit], |r| {
            Ok(AuditRow {
                id: r.get(0)?,
                ts: r.get(1)?,
                category: r.get(2)?,
                target: r.get(3)?,
                message: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

// ========== MQTT Broker ==========

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct BrokerConn {
    pub id: i64,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub scheme: String,
    pub client_id: String,
    pub username: String,
    pub password: String,
    pub keepalive: i64,
    pub protocol: String,
    pub topics: String,
    pub notes: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerInput {
    pub id: Option<i64>,
    pub name: String,
    pub host: String,
    pub port: i64,
    pub scheme: String,
    pub client_id: String,
    pub username: String,
    pub password: String,
    pub keepalive: i64,
    pub protocol: String,
    pub notes: String,
}

pub fn get_broker(id: i64) -> Result<Option<BrokerConn>> {
    let conn = open()?;
    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, COALESCE(scheme, 'mqtt'), COALESCE(client_id, ''),
                COALESCE(username, ''), COALESCE(password, ''), COALESCE(keepalive, 60),
                COALESCE(protocol, '3.1.1'), COALESCE(topics, '[]'), COALESCE(notes, '')
           FROM mqtt_brokers WHERE id = ?1",
    )?;
    let mut rows = stmt.query_map([id], |r| {
        Ok(BrokerConn {
            id: r.get(0)?,
            name: r.get(1)?,
            host: r.get(2)?,
            port: r.get(3)?,
            scheme: r.get(4)?,
            client_id: r.get(5)?,
            username: r.get(6)?,
            password: r.get(7)?,
            keepalive: r.get(8)?,
            protocol: r.get(9)?,
            topics: r.get(10)?,
            notes: r.get(11)?,
        })
    })?;
    match rows.next() {
        Some(row) => Ok(Some(row?)),
        None => Ok(None),
    }
}

pub fn save_broker(input: BrokerInput) -> Result<i64> {
    let conn = open()?;
    if let Some(id) = input.id {
        let old_pw: String = conn
            .query_row(
                "SELECT COALESCE(password,'') FROM mqtt_brokers WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .unwrap_or_default();
        let raw_pw = if input.password.is_empty() { old_pw } else { input.password.clone() };
        let password = crate::secrets::encrypt(&raw_pw);
        conn.execute(
            "UPDATE mqtt_brokers SET name=?1, host=?2, port=?3, scheme=?4, client_id=?5,
                  username=?6, password=?7, keepalive=?8, protocol=?9, notes=?10 WHERE id=?11",
            rusqlite::params![
                input.name,
                input.host,
                input.port,
                input.scheme,
                input.client_id,
                input.username,
                password,
                input.keepalive,
                input.protocol,
                input.notes,
                id
            ],
        )?;
        Ok(id)
    } else {
        let password = crate::secrets::encrypt(&input.password);
        conn.execute(
            "INSERT INTO mqtt_brokers (name, host, port, scheme, client_id, username,
                 password, keepalive, protocol, topics, notes)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'[]',?10)",
            rusqlite::params![
                input.name,
                input.host,
                input.port,
                input.scheme,
                input.client_id,
                input.username,
                password,
                input.keepalive,
                input.protocol,
                input.notes
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }
}

pub fn delete_broker(id: i64) -> Result<()> {
    let conn = open()?;
    conn.execute("DELETE FROM mqtt_brokers WHERE id=?1", [id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_audit_table_missing_ts_without_losing_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                target TEXT,
                message TEXT NOT NULL
            );
            INSERT INTO audit_logs(category, target, message)
            VALUES ('ssh', '3.1', '旧记录仍然存在');",
        )
        .unwrap();
        migrate_audit_logs(&mut conn).unwrap();
        migrate_audit_logs(&mut conn).unwrap();
        let rows = list_audit_from(&conn, 300).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].category, "ssh");
        assert_eq!(rows[0].target, "3.1");
        assert_eq!(rows[0].message, "旧记录仍然存在");
        assert_eq!(rows[0].ts, "");
        conn.execute(
            "INSERT INTO audit_logs(ts, level, category, target, message)
             VALUES ('2026-12-14 19:10:00', 'info', 'ssh', '3.1', '新记录')",
            [],
        )
        .unwrap();
        let rows = list_audit_from(&conn, 300).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].message, "新记录");
        assert_eq!(rows[1].message, "旧记录仍然存在");
    }

    #[test]
    fn migrates_legacy_audit_column_names() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT, action TEXT, host TEXT, details TEXT
            );
            INSERT INTO audit_logs(created_at, action, host, details)
            VALUES ('2026-12-14 18:00:00', 'connect', 'B2', '历史连接');",
        )
        .unwrap();
        migrate_audit_logs(&mut conn).unwrap();
        let rows = list_audit_from(&conn, 10).unwrap();
        assert_eq!(rows[0].ts, "2026-12-14 18:00:00");
        assert_eq!(rows[0].category, "connect");
        assert_eq!(rows[0].target, "B2");
        assert_eq!(rows[0].message, "历史连接");
    }

    #[test]
    fn current_audit_schema_and_values_are_unchanged() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL, level TEXT NOT NULL, category TEXT NOT NULL,
                target TEXT, message TEXT NOT NULL
            );
            INSERT INTO audit_logs(ts, level, category, target, message)
            VALUES ('2026-12-14 19:00:00', 'info', 'sftp', 'A2', '下载完成');",
        )
        .unwrap();
        migrate_audit_logs(&mut conn).unwrap();
        let rows = list_audit_from(&conn, 10).unwrap();
        assert_eq!(rows[0].ts, "2026-12-14 19:00:00");
        assert_eq!(rows[0].category, "sftp");
        assert_eq!(rows[0].message, "下载完成");
    }

    #[test]
    fn rebuilds_legacy_audit_table_so_new_rows_can_be_written() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor TEXT NOT NULL DEFAULT 'local',
                action TEXT NOT NULL,
                target_type TEXT NOT NULL,
                target_id TEXT NOT NULL DEFAULT '',
                detail_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO audit_logs(action, target_type, target_id, detail_json, created_at)
            VALUES ('connect', 'host', '2', '{\"host\":\"192.168.3.1\",\"user\":\"erc2500\"}', '2026-12-04 08:30:04');",
        )
        .unwrap();
        migrate_audit_logs(&mut conn).unwrap();
        // 迁移后必须能按新版字段写入，否则审计会在旧库上静默停止更新。
        conn.execute(
            "INSERT INTO audit_logs(ts, level, category, target, message)
             VALUES ('2026-12-25 10:00:00', 'info', 'connect', 'bdcd-Wifi · erc2500@192.168.21.40:22', '终端会话已建立')",
            [],
        )
        .unwrap();
        let rows = list_audit_from(&conn, 10).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].message, "终端会话已建立");
        assert_eq!(rows[1].ts, "2026-12-04 08:30:04");
        assert_eq!(rows[1].category, "connect");
        assert_eq!(rows[1].target, "192.168.3.1");
        assert_eq!(rows[1].message, "erc2500");
    }
}

