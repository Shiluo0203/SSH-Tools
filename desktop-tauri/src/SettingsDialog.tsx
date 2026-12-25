import { useEffect, useState, type ReactNode } from "react";
import { previewCacheClear, previewCacheStats, type PreviewCacheStats } from "./previewCache";
import { formatSize } from "./FsTypes";
import { APP_VERSION } from "./version";

export type SettingsTab = "about" | "update" | "data";

export interface UpdateInfoView {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  htmlUrl: string;
  publishedAt: string;
  asset: { name: string; url: string; size: number } | null;
  platform: string;
}

interface SettingsDialogProps {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  updateChecking: boolean;
  updateDownloading: boolean;
  updateApplying: boolean;
  updateInfo: UpdateInfoView | null;
  updateError: string;
  updateStatus: string;
  updatePath: string;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onApplyUpdate: () => void;
  onOpenRelease: (url: string) => void;
  onExportBundle: () => void;
  onImportBundle: () => void;
  onOpenShortcuts: () => void;
  onToast: (text: string, ok?: boolean) => void;
}

const NAV_ITEMS: { id: SettingsTab; label: string; hint: string; icon: ReactNode }[] = [
  {
    id: "about",
    label: "关于",
    hint: "版本与能力",
    icon: (
      <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="10" cy="10" r="7.6" />
        <path d="M10 9v5" />
        <circle cx="10" cy="6.1" r="0.9" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
  {
    id: "update",
    label: "软件更新",
    hint: "GitHub 直连",
    icon: (
      <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10 3v9" />
        <path d="M6.4 8.6L10 12.2l3.6-3.6" />
        <path d="M4 14.2v1.6a1.2 1.2 0 001.2 1.2h9.6a1.2 1.2 0 001.2-1.2v-1.6" />
      </svg>
    ),
  },
  {
    id: "data",
    label: "配置与数据",
    hint: "配置包与缓存",
    icon: (
      <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="10" cy="5.2" rx="6" ry="2.4" />
        <path d="M4 5.2v4.6c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4V5.2" />
        <path d="M4 9.8v4.6c0 1.3 2.7 2.4 6 2.4 1.1 0 2.2-.1 3.1-.4" />
        <path d="M15.3 12.2v3.4M13.6 13.9h3.4" />
      </svg>
    ),
  },
];

const FEATURE_GROUPS: { name: string; items: string[] }[] = [
  {
    name: "连接与终端",
    items: ["SSH 终端", "语义高亮", "多级跳板", "端口转发", "分屏", "终端广播", "会话重连"],
  },
  {
    name: "文件与预览",
    items: ["SFTP 文件", "流式 tar 传输", "内置编辑器", "PDF / Word / Excel / PPT 预览", "图片预览", "3D 点云预览", "压缩日志"],
  },
  {
    name: "调试与运维",
    items: ["日志查看器", "MQTT 调试", "拓扑与多路由", "机内板卡模板", "审计记录", "团队配置包"],
  },
];

export default function SettingsDialog({
  tab,
  onTabChange,
  onClose,
  updateChecking,
  updateDownloading,
  updateApplying,
  updateInfo,
  updateError,
  updateStatus,
  updatePath,
  onCheckUpdate,
  onDownloadUpdate,
  onApplyUpdate,
  onOpenRelease,
  onExportBundle,
  onImportBundle,
  onOpenShortcuts,
  onToast,
}: SettingsDialogProps) {
  const [cache, setCache] = useState<PreviewCacheStats | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);

  const refreshCache = async () => {
    const stats = await previewCacheStats();
    setCache(stats);
  };

  useEffect(() => {
    if (tab === "data") void refreshCache();
  }, [tab]);

  const clearCache = async () => {
    if (cacheBusy) return;
    setCacheBusy(true);
    try {
      await previewCacheClear();
      await refreshCache();
      onToast("预览缓存已清除");
    } finally {
      setCacheBusy(false);
    }
  };

  return (
    <div className="dlg-mask" onClick={onClose}>
      <div className="dlg settings-dlg" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <div className="settings-head-left">
            <div className="settings-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3.1" />
                <path d="M19.4 15a1.7 1.7 0 00.34 1.87l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1.03 1.56V21a2 2 0 11-4 0v-.09a1.7 1.7 0 00-1.11-1.55 1.7 1.7 0 00-1.87.34l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.7 1.7 0 00.34-1.87 1.7 1.7 0 00-1.56-1.03H3a2 2 0 110-4h.09A1.7 1.7 0 004.64 8.9a1.7 1.7 0 00-.34-1.87l-.06-.06a2 2 0 112.83-2.83l.06.06a1.7 1.7 0 001.87.34H9a1.7 1.7 0 001.03-1.56V3a2 2 0 114 0v.09a1.7 1.7 0 001.03 1.56 1.7 1.7 0 001.87-.34l.06-.06a2 2 0 112.83 2.83l-.06.06a1.7 1.7 0 00-.34 1.87V9c.31.61.92 1.02 1.56 1.03H21a2 2 0 110 4h-.09c-.67.01-1.28.41-1.51 1.02z" />
              </svg>
            </div>
            <div>
              <div className="settings-title">设置</div>
              <div className="settings-sub">SSH Tools 桌面版 v{APP_VERSION}</div>
            </div>
          </div>
          <button className="icon-btn" title="关闭设置" onClick={onClose}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <div className="settings-layout">
          <nav className="settings-nav" aria-label="设置分类">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                className={"settings-nav-item" + (tab === item.id ? " active" : "")}
                onClick={() => onTabChange(item.id)}
              >
                <span className="settings-nav-icon" aria-hidden="true">{item.icon}</span>
                <span className="settings-nav-text">
                  <span className="settings-nav-label">{item.label}</span>
                  <span className="settings-nav-hint">{item.hint}</span>
                </span>
              </button>
            ))}
            <div className="settings-nav-foot">
              <span className="settings-nav-version">v{APP_VERSION}</span>
              <span>本地桌面应用</span>
            </div>
          </nav>

          <div className="settings-content">
            {tab === "about" && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <div>
                    <h3>关于 SSH Tools</h3>
                    <p>面向嵌入式与机器人设备的本地 SSH 工作台，把终端、文件传输、预览与调试收进一个界面。</p>
                  </div>
                  <span className="settings-version-pill">v{APP_VERSION}</span>
                </div>

                <div className="about-brand-card">
                  <div className="about-mark">
                    <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="4.5" width="18" height="15" rx="3" />
                      <polyline points="7.5,10 10,12.5 7.5,15" />
                      <line x1="12.5" y1="15" x2="16.5" y2="15" />
                    </svg>
                  </div>
                  <div className="about-brand-text">
                    <div className="about-name">SSH Tools</div>
                    <div className="about-sub">Tauri 2 · React · Rust 桌面版</div>
                  </div>
                  <div className="about-brand-tags">
                    <span>本地优先</span>
                    <span>绿色轻量</span>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">功能能力</div>
                  <div className="feature-groups">
                    {FEATURE_GROUPS.map((group) => (
                      <div className="feature-group" key={group.name}>
                        <div className="feature-group-name">{group.name}</div>
                        <div className="feature-tags">
                          {group.items.map((item) => (
                            <span className="feature-tag" key={item}>{item}</span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">技术与数据</div>
                  <div className="about-row">
                    <span>技术栈</span>
                    <span>Rust（russh / russh-sftp / rumqttc）+ React + xterm.js + CodeMirror 6 + pdf.js / docx-preview / SheetJS / pptx-preview</span>
                  </div>
                  <div className="about-row">
                    <span>本地数据</span>
                    <span>主机、分组、Broker、目录书签与审计记录保存在本机 SQLite，凭据使用主密钥加密</span>
                  </div>
                  <div className="about-row">
                    <span>预览缓存</span>
                    <span>图片、点云与文档的远程预览结果缓存在本机，重复打开不再占用设备带宽</span>
                  </div>
                </div>

                <div className="about-tip about-tip-row">
                  <span>快捷键随时按 <kbd>Ctrl+/</kbd> 查看；编辑器内 <kbd>Ctrl+S</kbd> 保存，压缩日志会自动解压或列出归档内容。</span>
                  <button className="btn-ghost about-tip-btn" onClick={onOpenShortcuts}>查看快捷键</button>
                </div>
              </div>
            )}

            {tab === "update" && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <div>
                    <h3>软件更新</h3>
                    <p>直连 GitHub 最新 Release 检查版本，下载并切换到当前平台安装包。</p>
                  </div>
                  <span className="settings-version-pill">当前 v{APP_VERSION}</span>
                </div>

                <div className="about-update settings-card">
                  <div className="about-update-head">
                    <div>
                      <div className="about-update-title">GitHub 直连更新</div>
                      <div className="about-update-sub">更新源：github.com/Shiluo0203/SSH-Tools · Releases</div>
                    </div>
                    <button
                      className="btn-ghost about-update-check"
                      disabled={updateChecking || updateDownloading}
                      onClick={onCheckUpdate}
                    >
                      {updateChecking ? "检查中…" : "检查更新"}
                    </button>
                  </div>
                  {updateError && <div className="about-update-msg err">{updateError}</div>}
                  {updateInfo && (
                    <div className="about-update-card">
                      <div className="about-update-line">
                        <b>
                          {updateInfo.hasUpdate
                            ? `发现新版本 v${updateInfo.latestVersion}`
                            : `已是最新版本 v${updateInfo.currentVersion}`}
                        </b>
                        {updateInfo.hasUpdate && (
                          <span className="about-update-cur">当前 v{updateInfo.currentVersion}</span>
                        )}
                      </div>
                      {updateInfo.hasUpdate && (
                        <>
                          <div className="about-update-notes">
                            {updateInfo.releaseNotes || "该版本未填写更新说明。"}
                          </div>
                          <div className="about-update-meta">
                            {updateInfo.asset
                              ? `${updateInfo.asset.name}${updateInfo.asset.size > 0 ? ` · ${(updateInfo.asset.size / 1024 / 1024).toFixed(1)} MB` : ""}`
                              : `当前平台（${updateInfo.platform}）没有找到可下载的安装包`}
                          </div>
                          <div className="about-update-actions">
                            {!updatePath ? (
                              <button
                                className="btn-primary"
                                disabled={updateDownloading || !updateInfo.asset}
                                onClick={onDownloadUpdate}
                              >
                                {updateDownloading ? "正在下载更新包…" : "下载更新包"}
                              </button>
                            ) : (
                              <button
                                className="btn-primary"
                                disabled={updateApplying}
                                onClick={onApplyUpdate}
                              >
                                {updateApplying
                                  ? "正在启动…"
                                  : updateInfo.platform === "windows"
                                    ? "立即更新并重启"
                                    : "打开安装器"}
                              </button>
                            )}
                            <button
                              className="btn-ghost"
                              onClick={() => onOpenRelease(updateInfo.htmlUrl)}
                            >
                              查看 Release 页面
                            </button>
                          </div>
                        </>
                      )}
                      {!updateInfo.hasUpdate && (
                        <div className="about-update-actions">
                          <button
                            className="btn-ghost"
                            onClick={() => onOpenRelease(updateInfo.htmlUrl)}
                          >
                            查看 Release 页面
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {updateStatus && <div className="about-update-msg ok">{updateStatus}</div>}
                </div>

                <div className="settings-tip-card">
                  <div className="settings-section-title">更新说明</div>
                  <ul>
                    <li>检查更新通过系统网络直连 GitHub，不弹出命令行窗口。</li>
                    <li>Windows 下载完成后可一键重启并切换到新版本；Linux 会下载 deb 并打开系统安装器。</li>
                    <li>也可直接前往 GitHub Releases 页面手动下载最新安装包。</li>
                  </ul>
                </div>
              </div>
            )}

            {tab === "data" && (
              <div className="settings-pane">
                <div className="settings-pane-head">
                  <div>
                    <h3>配置与数据</h3>
                    <p>管理团队共享配置包与本地预览缓存；所有数据默认只保存在本机。</p>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-head">
                    <div>
                      <div className="about-update-title">团队配置包</div>
                      <div className="about-update-sub">共享主机、分组、路由与指令片段；导出自动剥离密码和私钥</div>
                    </div>
                    <div className="about-bundle-actions">
                      <button className="btn-ghost" onClick={onExportBundle}>导出</button>
                      <button className="btn-ghost" onClick={onImportBundle}>导入</button>
                    </div>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-head">
                    <div>
                      <div className="about-update-title">预览缓存</div>
                      <div className="about-update-sub">
                        图片、点云采样与文档的远程预览结果，本地最多保留 256 MB（自动淘汰最早使用项）
                      </div>
                    </div>
                    <div className="about-bundle-actions">
                      <button className="btn-ghost" disabled={cacheBusy} onClick={() => void clearCache()}>
                        {cacheBusy ? "清理中…" : "清除缓存"}
                      </button>
                    </div>
                  </div>
                  <div className="settings-cache-line">
                    <span className="settings-cache-label">当前缓存</span>
                    <span className="settings-cache-value">
                      {cache ? `${cache.count} 项 · ${formatSize(cache.bytes)}` : "读取中…"}
                    </span>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">本地数据说明</div>
                  <div className="about-row">
                    <span>SQLite</span>
                    <span>主机、分组、Broker、目录书签与审计记录保存在本机 SQLite</span>
                  </div>
                  <div className="about-row">
                    <span>凭据</span>
                    <span>密码与私钥使用本机主密钥加密保存；配置包导出不会包含敏感凭据</span>
                  </div>
                  <div className="about-row">
                    <span>预览缓存</span>
                    <span>保存在本机 IndexedDB，清除缓存不会影响主机、配置与审计记录</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="dlg-foot settings-foot">
          <span className="settings-foot-note">SSH Tools v{APP_VERSION} · 如需帮助可查看快捷键与 GitHub Releases</span>
          <button className="btn-primary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}