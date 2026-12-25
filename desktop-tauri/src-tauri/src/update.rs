//! GitHub 直连更新：检查最新 Release、下载当前平台安装包并启动更新。

use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Serialize;

/// Windows 下以 GUI 子系统启动时，调用 curl / cmd 等控制台程序会弹出黑色终端窗口。
/// 统一通过该辅助函数创建子进程并在 Windows 上附加 CREATE_NO_WINDOW。
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn quiet_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new(program);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new(program)
    }
}

const API_LATEST: &str = "https://api.github.com/repos/Shiluo0203/SSH-Tools/releases/latest";
const ATOM_LATEST: &str = "https://github.com/Shiluo0203/SSH-Tools/releases.atom";
const DOWNLOAD_PREFIX: &str = "https://github.com/Shiluo0203/SSH-Tools/releases/download/";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub html_url: String,
    pub published_at: String,
    pub asset: Option<UpdateAsset>,
    pub platform: String,
}

fn parse_version(v: &str) -> Vec<u32> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split('.')
        .map(|p| {
            p.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u32>()
                .unwrap_or(0)
        })
        .collect()
}

fn version_gt(latest: &str, current: &str) -> bool {
    let a = parse_version(latest);
    let b = parse_version(current);
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

fn friendly_curl_error(stderr: &str, fallback: &str) -> String {
    let low = stderr.to_lowercase();
    if low.contains("403") || low.contains("rate limit") {
        "GitHub API 访问受限（403），请稍后重试，或点击“查看 Release 页面”手动下载".to_string()
    } else if low.contains("timed out") || low.contains("timeout") || low.contains("(28)") {
        "连接 GitHub 超时，请检查网络后重试，或前往 Release 页面手动下载".to_string()
    } else if low.contains("could not resolve") || low.contains("resolve host") {
        "无法解析 GitHub 域名，请检查网络或代理设置".to_string()
    } else if low.contains("(22)") || low.contains("(56)") || low.contains("http") {
        format!("GitHub 返回错误：{}", fallback)
    } else {
        format!("无法连接 GitHub：{}", fallback)
    }
}

fn run_curl(args: &[String]) -> Result<Vec<u8>, String> {
    let output = quiet_command("curl")
        .args(args)
        .output()
        .map_err(|e| format!("调用系统 curl 失败：{e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(friendly_curl_error(
            &err,
            if err.is_empty() {
                "网络请求失败"
            } else {
                &err
            },
        ));
    }
    Ok(output.stdout)
}

fn platform_asset_suffix() -> (&'static str, &'static str) {
    if cfg!(target_os = "windows") {
        ("windows", ".exe")
    } else if cfg!(target_os = "linux") {
        ("linux", "-amd64.deb")
    } else {
        ("unknown", "")
    }
}

fn xml_text(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&amp;", "&")
}

fn html_to_text(html: &str) -> String {
    // GitHub Releases Atom 的 <content> 是实体转义后的 HTML：先还原实体，再按标签去壳
    let decoded = xml_text(html);
    let mut out = String::new();
    let mut in_tag = false;
    let mut tag = String::new();
    let mut last_nl = true;
    for ch in decoded.chars() {
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let t = tag.trim().to_ascii_lowercase();
                if t == "br" || t == "br/" || t == "/p" || t == "/li" || t == "/h1" || t == "/h2"
                    || t == "/h3" || t == "/h4" || t == "/div" || t == "/ul" || t == "/ol"
                {
                    if !last_nl {
                        out.push('\n');
                        last_nl = true;
                    }
                }
                tag.clear();
            } else {
                tag.push(ch);
            }
            continue;
        }
        if ch == '<' {
            in_tag = true;
            tag.clear();
            continue;
        }
        if ch == '\r' {
            continue;
        }
        if ch == '\n' {
            if !last_nl {
                out.push('\n');
                last_nl = true;
            }
        } else {
            out.push(ch);
            last_nl = false;
        }
    }
    out.trim().to_string()
}

fn between<'a>(s: &'a str, start: &str, end: &str) -> &'a str {
    if let Some(a) = s.find(start) {
        let rest = &s[a + start.len()..];
        if let Some(b) = rest.find(end) {
            return &rest[..b];
        }
    }
    ""
}

fn fetch_url_size(url: &str) -> u64 {
    let args = vec![
        "-fsSIL".to_string(),
        "--connect-timeout".to_string(),
        "10".to_string(),
        "--max-time".to_string(),
        "20".to_string(),
        "-H".to_string(),
        "User-Agent: SSH-Tools-Updater".to_string(),
        url.to_string(),
    ];
    let out = match run_curl(&args) {
        Ok(o) => o,
        Err(_) => return 0,
    };
    let mut size = 0u64;
    for line in String::from_utf8_lossy(&out).lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            if let Ok(v) = rest.trim().parse::<u64>() {
                size = v;
            }
        }
    }
    size
}

fn fetch_release_atom() -> Result<UpdateInfo, String> {
    let args = vec![
        "-fsSL".to_string(),
        "--connect-timeout".to_string(),
        "15".to_string(),
        "--max-time".to_string(),
        "40".to_string(),
        "-H".to_string(),
        "User-Agent: SSH-Tools-Updater".to_string(),
        ATOM_LATEST.to_string(),
    ];
    let raw = String::from_utf8_lossy(&run_curl(&args)?).to_string();
    let entry = between(&raw, "<entry>", "</entry>");
    if entry.is_empty() {
        return Err("GitHub Releases 页面数据异常（没有找到版本记录）".to_string());
    }
    let link_tag = between(entry, "<link", ">");
    let html_url = {
        let href = between(link_tag, "href=\"", "\"");
        if href.is_empty() {
            "https://github.com/Shiluo0203/SSH-Tools/releases".to_string()
        } else {
            xml_text(href)
        }
    };
    let tag = html_url
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let title = xml_text(between(entry, "<title>", "</title>").trim());
    let updated = entry
        .find("<updated>")
        .and_then(|i| {
            let rest = &entry[i + 9..];
            rest.find("</updated>").map(|j| rest[..j].to_string())
        })
        .unwrap_or_default();
    let content_html = between(entry, "<content type=\"html\">", "</content>");
    let notes = html_to_text(content_html).trim().to_string();
    let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
    if latest_version.is_empty() {
        return Err("GitHub Releases 页面缺少版本号".to_string());
    }
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let (platform, suffix) = platform_asset_suffix();
    let mut asset = None;
    if !suffix.is_empty() {
        let name = format!("SSHTools-{latest_version}{suffix}");
        let url = format!("{DOWNLOAD_PREFIX}{tag}/{name}");
        let size = fetch_url_size(&url);
        asset = Some(UpdateAsset { url, name, size });
    }
    Ok(UpdateInfo {
        has_update: version_gt(&latest_version, &current_version),
        current_version,
        latest_version,
        release_name: if title.is_empty() { tag.clone() } else { title },
        release_notes: notes,
        html_url,
        published_at: updated,
        asset,
        platform: platform.to_string(),
    })
}

#[tauri::command]
pub async fn github_check_update() -> Result<UpdateInfo, String> {
    tokio::task::spawn_blocking(|| {
        let args = vec![
            "-fsSL".to_string(),
            "--connect-timeout".to_string(),
            "15".to_string(),
            "--max-time".to_string(),
            "40".to_string(),
            "-H".to_string(),
            "User-Agent: SSH-Tools-Updater".to_string(),
            "-H".to_string(),
            "Accept: application/vnd.github+json".to_string(),
            API_LATEST.to_string(),
        ];
        let raw = match run_curl(&args) {
            Ok(r) => r,
            Err(api_err) => {
                // API 匿名额度受限（403）或网络受限时，回退到不限额度的 Releases Atom 源
                return fetch_release_atom()
                    .map_err(|atom_err| format!("{api_err}；备用 Releases 源也失败：{atom_err}"));
            }
        };
        let value: serde_json::Value =
            serde_json::from_slice(&raw).map_err(|e| format!("解析 GitHub Release 失败：{e}"))?;
        let latest_tag = value
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if latest_tag.is_empty() {
            return Err("GitHub Release 数据异常（缺少 tag_name）".to_string());
        }
        let latest_version = latest_tag.trim_start_matches(['v', 'V']).to_string();
        let current_version = env!("CARGO_PKG_VERSION").to_string();
        let (platform, suffix) = platform_asset_suffix();
        let mut asset: Option<UpdateAsset> = None;
        if let Some(arr) = value.get("assets").and_then(|v| v.as_array()) {
            for a in arr {
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if suffix.is_empty() || !name.ends_with(suffix) || !name.starts_with("SSHTools-") {
                    continue;
                }
                let url = a
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if url.starts_with(DOWNLOAD_PREFIX) {
                    asset = Some(UpdateAsset {
                        name: name.to_string(),
                        url,
                        size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                    });
                    break;
                }
            }
        }
        Ok(UpdateInfo {
            has_update: version_gt(&latest_version, &current_version),
            current_version,
            latest_version,
            release_name: value
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(&latest_tag)
                .to_string(),
            release_notes: value
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            html_url: value
                .get("html_url")
                .and_then(|v| v.as_str())
                .unwrap_or("https://github.com/Shiluo0203/SSH-Tools/releases")
                .to_string(),
            published_at: value
                .get("published_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            asset,
            platform: platform.to_string(),
        })
    })
    .await
    .map_err(|e| format!("检查更新任务失败：{e}"))?
}

fn downloads_dir() -> Result<PathBuf, String> {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .ok_or_else(|| "无法定位下载目录".to_string())
}

fn validate_update_filename(name: &str) -> Result<String, String> {
    let safe = match Path::new(name).file_name().and_then(|s| s.to_str()) {
        Some(s) if s == name && !s.is_empty() => s.to_string(),
        _ => return Err("更新包文件名非法".to_string()),
    };
    if !safe.starts_with("SSHTools-")
        || !(safe.ends_with(".exe") || safe.ends_with("-amd64.deb"))
    {
        return Err(format!("不支持的更新包：{safe}"));
    }
    Ok(safe)
}

#[tauri::command]
pub async fn download_github_update(url: String, file_name: String) -> Result<String, String> {
    if !url.starts_with(DOWNLOAD_PREFIX) {
        return Err("更新下载地址不是本项目 GitHub Release 地址".to_string());
    }
    let safe_name = validate_update_filename(&file_name)?;
    let dir = downloads_dir()?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("创建下载目录失败：{e}"))?;
    let dest = dir.join(&safe_name);
    let dest_arg = dest.to_string_lossy().to_string();
    let url_clone = url.clone();
    let dest_clone = dest_arg.clone();
    tokio::task::spawn_blocking(move || {
        let args = vec![
            "-fsSL".to_string(),
            "--connect-timeout".to_string(),
            "20".to_string(),
            "--max-time".to_string(),
            "1800".to_string(),
            "--retry".to_string(),
            "2".to_string(),
            "--retry-delay".to_string(),
            "2".to_string(),
            "-o".to_string(),
            dest_clone.clone(),
            url_clone,
        ];
        run_curl(&args).map(|_| ())
    })
    .await
    .map_err(|e| format!("下载任务失败：{e}"))??;
    let meta = tokio::fs::metadata(&dest)
        .await
        .map_err(|e| format!("下载完成但找不到文件：{e}"))?;
    if meta.len() == 0 {
        let _ = tokio::fs::remove_file(&dest).await;
        return Err("下载到的更新包为空，请重试".to_string());
    }
    Ok(dest_arg)
}

#[tauri::command]
pub fn update_download_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://github.com/Shiluo0203/SSH-Tools") {
        return Err("仅支持打开本项目 GitHub 链接".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        quiet_command("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        quiet_command("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn apply_update(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let _ = &app;
    let file = PathBuf::from(&path);
    if !file.is_file() {
        return Err("更新包文件不存在，请重新下载".to_string());
    }
    let name = file
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    validate_update_filename(&name)?;
    let dir = downloads_dir()?;
    let canonical_file = std::fs::canonicalize(&file).map_err(|e| format!("定位更新包失败：{e}"))?;
    let canonical_dir = std::fs::canonicalize(&dir).unwrap_or(dir);
    if !canonical_file.starts_with(&canonical_dir) {
        return Err("更新包必须位于下载目录".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        quiet_command(&canonical_file)
            .spawn()
            .map_err(|e| format!("启动新版本失败：{e}"))?;
        // 让新版本进程拉起来后关闭当前实例
        std::thread::sleep(std::time::Duration::from_millis(350));
        app.exit(0);
        Ok("正在重启并切换到新版本…".to_string())
    }
    #[cfg(target_os = "linux")]
    {
        // .deb 需要管理员权限，调用系统安装器处理
        quiet_command("xdg-open")
            .arg(&canonical_file)
            .spawn()
            .map_err(|e| format!("打开 deb 安装器失败：{e}"))?;
        Ok(format!(
            "已下载更新包并打开系统安装器：{}，请按提示完成安装后重启应用。",
            canonical_file.display()
        ))
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = app;
        Err("当前平台不支持自动更新".to_string())
    }
}