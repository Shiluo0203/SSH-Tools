import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import FilePane from "./FilePane";
import EditorPanel, { type EditorTarget } from "./EditorPanel";
import PointCloudViewer, { type CloudTarget } from "./PointCloudViewer";
import ImageViewer, { type ImageTarget } from "./ImageViewer";
import DocumentViewer, { type DocumentTarget } from "./DocumentViewer";
import { isPointCloudPath } from "./pointcloud";
import { isImagePath, isSvgPath } from "./image";
import { isDocumentPath } from "./document";
import {
  FsEntry,
  downloadBaseDir,
  fallbackLocalDir,
  isLogLikePath,
  joinLocal,
  joinRemote,
  normalizeLocalPath,
} from "./FsTypes";
import { TransfersPanel, useTransfers } from "./Transfers";
import CtxIcon from "./CtxIcon";
import { beginPaneResize } from "./paneResize";

const PREVIEW_WIDTH_KEY = "sshtools.layout.sftpPreviewWidth.v1";

function baseName(p: string) {
  const s = p.replace(/[\\/]+$/, "");
  return s.split(/[\\/]/).pop() || s || p;
}

function normLocal(p: string) {
  return normalizeLocalPath(p);
}

/** 同名文件的三种处理方式：覆盖 / 保留两份（加序号）/ 跳过 */
type DownloadPolicy = "overwrite" | "rename" | "skip";
type DownloadJob = { remotePath: string; localPath: string; name: string };

/** 两路文件并行，单文件内部再做流水线读取；避免嵌入式设备被请求队列打满 */
const DOWNLOAD_PARALLEL = 2;

export default function SftpView({
  hostId,
  onToast,
}: {
  hostId: number;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const [path, setPath] = useState("");
  const [sel, setSel] = useState<FsEntry[]>([]);
  const [reload, setReload] = useState(0);
  const [defaultDir, setDefaultDir] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; entry?: FsEntry } | null>(null);
  const [editing, setEditing] = useState<EditorTarget | null>(null);
  const [cloudTarget, setCloudTarget] = useState<CloudTarget | null>(null);
  const [imageTarget, setImageTarget] = useState<ImageTarget | null>(null);
  const [docTarget, setDocTarget] = useState<DocumentTarget | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(PREVIEW_WIDTH_KEY);
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  });
  const [osDrag, setOsDrag] = useState(false);
  const [, setBusy] = useState(false);
  const sftpMainRef = useRef<HTMLDivElement>(null);
  const previewHostRef = useRef<HTMLDivElement>(null);
  /** 同名文件处理询问：count 个冲突，用户一次性选择策略 */
  const [conflict, setConflict] = useState<{
    count: number;
    samples: string[];
    decide: (p: DownloadPolicy) => void;
  } | null>(null);
  const seq = useRef(0);
  const pathRef = useRef(path);
  const { items, register, cancel, clearDone } = useTransfers();

  pathRef.current = path;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let lastErr = "";
      // 刚连上主机时 SFTP 子系统偶发通道未就绪，重试几次再回退到根目录
      for (let i = 0; i < 4; i++) {
        try {
          const home = await invoke<string>("sftp_home", { hostId });
          if (!cancelled) setPath((x) => x || (home || "/"));
          return;
        } catch (e: any) {
          lastErr = String(e);
          if (i < 3) await new Promise((r) => window.setTimeout(r, 500));
        }
      }
      if (!cancelled) {
        setPath((x) => x || "/");
        onToast(`读取远程目录失败：${lastErr}`, false);
      }
    })();
    invoke<string>("local_downloads_dir")
      .then((d) => setDefaultDir((x) => x || d))
      .catch(() => setDefaultDir((x) => x || fallbackLocalDir()));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);

  // ---------- 上传 ----------

  async function uploadFile(localPath: string, remoteDir: string) {
    const id = `up-${Date.now()}-${++seq.current}`;
    register(id, baseName(localPath), "up");
    await invoke("sftp_upload", {
      hostId,
      localPath,
      remotePath: joinRemote(remoteDir, baseName(localPath)),
      transferId: id,
    });
  }

  async function uploadDirTar(localDir: string, remoteDir: string) {
    const id = `uptar-${Date.now()}-${++seq.current}`;
    register(id, baseName(localDir), "up");
    await invoke("sftp_upload_tar", {
      hostId,
      localDir,
      remoteDir,
      transferId: id,
    });
  }

  async function uploadLocalPath(localPath: string, remoteDir: string): Promise<number> {
    const clean = normLocal(localPath);
    const target = joinRemote(remoteDir, baseName(clean));
    let isDir = false;
    try {
      await invoke<FsEntry[]>("local_list", { path: clean });
      isDir = true;
    } catch {
      isDir = false;
    }
    if (!isDir) {
      await uploadFile(clean, remoteDir);
      return 1;
    }
    // 目录优先走 tar 流式上传：单通道打包回传远端解包，避免逐文件 SFTP 往返；
    // 远端没有 tar 或长路径失败时回退到逐文件递归上传。
    try {
      await uploadDirTar(clean, target);
      return 1;
    } catch (err) {
      onToast(`目录流式上传失败，回退逐文件上传：${err}`, false);
    }
    await invoke("sftp_mkdir", { hostId, path: target }).catch(() => {
      /* 目录已存在时忽略 */
    });
    let count = 0;
    const list = await invoke<FsEntry[]>("local_list", { path: clean });
    for (const e of list) {
      if (e.isSymlink) continue;
      if (e.isDir) count += await uploadLocalPath(e.path, target);
      else {
        await uploadFile(e.path, target);
        count += 1;
      }
    }
    return count;
  }

  async function uploadPaths(paths: string[], remoteDir = pathRef.current) {
    if (!remoteDir) {
      onToast("远程目录还没加载好", false);
      return;
    }
    if (!paths.length) return;
    setBusy(true);
    onToast(`正在上传 ${paths.length} 项…`);
    let ok = 0;
    let fail = 0;
    for (const p of paths) {
      try {
        ok += await uploadLocalPath(p, remoteDir);
      } catch (e: any) {
        fail += 1;
        onToast(`上传失败：${e}`, false);
      }
    }
    setBusy(false);
    setReload((v) => v + 1);
    if (fail === 0) onToast(`已上传 ${ok} 个文件到 ${remoteDir}`);
    else onToast(`上传完成：成功 ${ok} 个，失败 ${fail} 项`, false);
  }

  async function pickAndUploadFiles(remoteDir: string) {
    const picked = await open({
      title: `上传到 ${remoteDir}`,
      multiple: true,
      directory: false,
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    await uploadPaths(paths, remoteDir);
  }

  async function pickAndUploadFolder(remoteDir: string) {
    const picked = await open({
      title: `上传文件夹到 ${remoteDir}`,
      multiple: false,
      directory: true,
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    await uploadPaths(paths, remoteDir);
  }

  // OS 文件拖入窗口：上传到当前远程目录
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!alive) return;
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") {
          setOsDrag(true);
        } else if (p.type === "leave") {
          setOsDrag(false);
        } else if (p.type === "drop") {
          setOsDrag(false);
          const paths = (p as any).paths as string[] | undefined;
          if (paths?.length) uploadPaths(paths, pathRef.current);
        }
      })
      .then((f) => {
        unlisten = f;
      })
      .catch((e) => onToast(`拖拽上传不可用：${e}`, false));
    return () => {
      alive = false;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId]);

  // ---------- 下载 ----------

  /** 单个文件下载；policy 决定本地同名时覆盖 / 改名 / 跳过 */
  async function downloadFile(
    job: DownloadJob,
    policy: DownloadPolicy
  ): Promise<number> {
    const id = `down-${Date.now()}-${++seq.current}`;
    register(id, job.name, "down");
    return invoke<number>("sftp_download", {
      hostId,
      remotePath: job.remotePath,
      localPath: job.localPath,
      transferId: id,
      onExists: policy,
    });
  }

  /** 递归展开成待下载文件清单（目录只列不传，真正传输由并发池执行） */
  async function collectJobs(
    entry: FsEntry,
    localDir: string,
    jobs: DownloadJob[]
  ): Promise<void> {
    if (!entry.isDir) {
      jobs.push({
        remotePath: entry.path,
        localPath: joinLocal(localDir, entry.name),
        name: entry.name,
      });
      return;
    }
    const list = await invoke<FsEntry[]>("sftp_list", { hostId, path: entry.path });
    for (const child of list) {
      if (child.isSymlink) continue;
      await collectJobs(child, joinLocal(localDir, child.name), jobs);
    }
  }

  async function downloadDirTar(entry: FsEntry, localDir: string) {
    const id = `downtar-${Date.now()}-${++seq.current}`;
    register(id, entry.name, "down");
    return invoke<number>("sftp_download_tar", {
      hostId,
      remoteDir: entry.path,
      localDir,
      transferId: id,
    });
  }

  /** 批量探测本地路径是否已存在，供前端在下载前一次性询问覆盖策略 */
  function askConflictPolicy(items: Array<{ name: string }>): Promise<DownloadPolicy> {
    return new Promise((resolve) => {
      setConflict({
        count: items.length,
        samples: items.slice(0, 3).map((j) => j.name),
        decide: (p) => {
          setConflict(null);
          resolve(p);
        },
      });
    });
  }

  /** 多文件/目录并发池：N 路同时拉，单路失败不影响其他文件 */
  async function runDownloadJobs(
    jobs: DownloadJob[],
    policy: DownloadPolicy,
    conflicted: Set<string>
  ): Promise<{ ok: number; skip: number; fail: number }> {
    let cursor = 0;
    let ok = 0;
    let skip = 0;
    let fail = 0;
    const worker = async () => {
      while (true) {
        const i = cursor++;
        if (i >= jobs.length) return;
        const job = jobs[i];
        try {
          const written = await downloadFile(job, policy);
          if (policy === "skip" && written === 0 && conflicted.has(job.localPath)) skip += 1;
          else ok += 1;
        } catch (err: any) {
          fail += 1;
          onToast(`下载 ${job.name} 失败：${err}`, false);
        }
      }
    };
    const lanes = Math.min(DOWNLOAD_PARALLEL, jobs.length);
    await Promise.all(Array.from({ length: lanes }, () => worker()));
    return { ok, skip, fail };
  }

  async function downloadEntries(entries: FsEntry[]) {
    if (!entries.length) return;

    // 单文件走系统“另存为”；同名覆盖由系统对话框确认
    if (entries.length === 1 && !entries[0].isDir) {
      const entry = entries[0];
      const target = await save({
        title: `保存 ${entry.name}`,
        defaultPath: joinLocal(defaultDir || fallbackLocalDir(), entry.name),
      });
      if (!target) return;
      setBusy(true);
      try {
        await downloadFile(
          { remotePath: entry.path, localPath: normLocal(String(target)), name: entry.name },
          "overwrite"
        );
        onToast(`已保存 ${entry.name}`);
      } catch (err: any) {
        onToast(`下载 ${entry.name} 失败：${err}`, false);
      } finally {
        setBusy(false);
        setReload((v) => v + 1);
      }
      return;
    }

    const picked = await open({
      title: entries.length === 1 ? `选择「${entries[0].name}」保存位置` : "选择下载保存文件夹",
      multiple: false,
      directory: true,
    });
    if (!picked) return;
    const dir = normLocal(Array.isArray(picked) ? picked[0] : String(picked));
    setBusy(true);
    onToast("正在整理下载清单…");
    try {
      const dirEntries = entries.filter((e) => e.isDir);
      const fileEntries = entries.filter((e) => !e.isDir);
      let dirOk = 0;
      let dirSkip = 0;
      let dirFail = 0;
      if (dirEntries.length) {
        // 目录走远端 tar 流式回传：整目录单通道，避免逐文件 SFTP 往返
        const targets = dirEntries.map((e) => joinLocal(dir, e.name));
        const exists = await invoke<boolean[]>("local_exists", { paths: targets });
        const conflicts = dirEntries.filter((_, i) => exists[i]);
        const policy: DownloadPolicy = conflicts.length
          ? await askConflictPolicy(conflicts)
          : "overwrite";
        for (let i = 0; i < dirEntries.length; i++) {
          const e = dirEntries[i];
          let target = targets[i];
          if (exists[i]) {
            if (policy === "skip") {
              dirSkip += 1;
              continue;
            }
            if (policy === "rename") {
              for (let n = 1; n < 1000; n++) {
                const cand = `${target} (${n})`;
                const hit = await invoke<boolean[]>("local_exists", { paths: [cand] });
                if (!hit[0]) {
                  target = cand;
                  break;
                }
              }
            }
          }
          try {
            await downloadDirTar(e, target);
            dirOk += 1;
          } catch (err: any) {
            dirFail += 1;
            onToast(`下载目录 ${e.name} 失败：${err}`, false);
          }
        }
      }

      let fileResult = { ok: 0, skip: 0, fail: 0 };
      if (fileEntries.length) {
        onToast("正在整理下载清单…");
        const jobs: DownloadJob[] = [];
        for (const e of fileEntries) {
          // 文件直接落在用户选择的目录；只有文件夹才保留它自己的目录层级。
          const base = downloadBaseDir(dir, e);
          await collectJobs(e, base, jobs);
        }
        if (!jobs.length) {
          /* 没有文件需要传输 */
        } else {
          // 一次性查出哪些本地路径已存在，再让用户选处理方式
          const exists = await invoke<boolean[]>("local_exists", {
            paths: jobs.map((j) => j.localPath),
          });
          const conflicts = jobs.filter((_, i) => exists[i]);
          const policy: DownloadPolicy = conflicts.length
            ? await askConflictPolicy(conflicts)
            : "overwrite";
          const conflicted = new Set(conflicts.map((j) => j.localPath));

          onToast(
            `开始下载 ${jobs.length} 个文件（${Math.min(DOWNLOAD_PARALLEL, jobs.length)} 路并发）…`
          );
          fileResult = await runDownloadJobs(jobs, policy, conflicted);
        }
      }

      const ok = dirOk + fileResult.ok;
      const skip = dirSkip + fileResult.skip;
      const fail = dirFail + fileResult.fail;
      if (!ok && !skip && !fail) {
        onToast("所选内容里没有可下载的文件");
        return;
      }
      if (fail === 0) {
        onToast(
          skip
            ? `已下载 ${ok} 项，跳过 ${skip} 个同名项`
            : `已下载 ${ok} 项`
        );
      } else {
        onToast(`下载完成：成功 ${ok}，跳过 ${skip}，失败 ${fail}`, false);
      }
    } catch (err: any) {
      onToast(`下载失败：${err}`, false);
    } finally {
      setBusy(false);
      setReload((v) => v + 1);
    }
  }

  async function copyPath(p: string) {
    try {
      await invoke("clipboard_set", { text: p });
      onToast("远程路径已复制");
    } catch (e: any) {
      onToast(`复制失败：${e}`, false);
    }
  }

  function openEditor(mode: "local" | "remote", entry: FsEntry) {
    if (isLogLikePath(entry.path)) {
      onToast("日志文件不支持编辑", false);
      return;
    }
    if (editing && editorDirty) {
      onToast("请先保存或关闭当前编辑器", false);
      return;
    }
    setCloudTarget(null);
    setImageTarget(null);
    setDocTarget(null);
    setEditing({
      mode,
      hostId: mode === "remote" ? hostId : undefined,
      path: entry.path,
      name: entry.name,
    });
  }

  function openPointCloud(mode: "local" | "remote", entry: FsEntry) {
    if (editing && editorDirty) {
      onToast("请先保存或关闭当前编辑器", false);
      return;
    }
    setEditing(null);
    setEditorDirty(false);
    setImageTarget(null);
    setDocTarget(null);
    setCloudTarget({
      mode,
      hostId: mode === "remote" ? hostId : undefined,
      path: entry.path,
      name: entry.name,
    });
  }

  function openImage(mode: "local" | "remote", entry: FsEntry) {
    if (editing && editorDirty) {
      onToast("请先保存或关闭当前编辑器", false);
      return;
    }
    setEditing(null);
    setEditorDirty(false);
    setCloudTarget(null);
    setDocTarget(null);
    setImageTarget({
      mode,
      hostId: mode === "remote" ? hostId : undefined,
      path: entry.path,
      name: entry.name,
    });
  }

  function openDocument(mode: "local" | "remote", entry: FsEntry) {
    if (editing && editorDirty) {
      onToast("请先保存或关闭当前编辑器", false);
      return;
    }
    setEditing(null);
    setEditorDirty(false);
    setCloudTarget(null);
    setImageTarget(null);
    setDocTarget({
      mode,
      hostId: mode === "remote" ? hostId : undefined,
      path: entry.path,
      name: entry.name,
    });
  }

  const hasPreview = !!(editing || cloudTarget || imageTarget || docTarget);

  // 记住的预览宽度可能来自更宽的窗口；打开预览或窗口缩放时按当前可用宽度收敛。
  useEffect(() => {
    if (previewWidth == null || !hasPreview) return;
    const clamp = () => {
      const main = sftpMainRef.current;
      if (!main) return;
      const max = Math.max(320, Math.floor(main.getBoundingClientRect().width) - 366);
      setPreviewWidth((w) => (w != null && w > max ? max : w));
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [previewWidth, hasPreview]);

  function beginPreviewResize(e: ReactPointerEvent<HTMLDivElement>) {
    const main = sftpMainRef.current;
    const host = previewHostRef.current;
    if (!main || !host) return;
    const mainWidth = main.getBoundingClientRect().width;
    const startWidth = host.getBoundingClientRect().width;
    const minWidth = 320;
    const maxWidth = Math.max(minWidth, mainWidth - 360 - 6);
    let current = startWidth;
    beginPaneResize(
      e,
      "x",
      (delta) => {
        current = Math.max(minWidth, Math.min(maxWidth, startWidth - delta));
        setPreviewWidth(current);
      },
      () => {
        try {
          localStorage.setItem(PREVIEW_WIDTH_KEY, String(Math.round(current)));
        } catch {
          /* localStorage 不可用时只在当前窗口生效 */
        }
      }
    );
  }

  function resetPreviewWidth() {
    setPreviewWidth(null);
    try {
      localStorage.removeItem(PREVIEW_WIDTH_KEY);
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="sftp-view">
      <div className="sftp-main" ref={sftpMainRef}>
        <div className="sftp-pane">
          <FilePane
            mode="remote"
            hostId={hostId}
            path={path}
            onPath={setPath}
            onSelection={setSel}
            reloadKey={reload}
            onToast={onToast}
            title="远程文件"
            onEditFile={openEditor}
            onPreviewCloud={openPointCloud}
            onPreviewImage={openImage}
            onPreviewDoc={openDocument}
            onEntryContextMenu={(e, entry) => {
              e.preventDefault();
              e.stopPropagation();
              setMenu({
                x: Math.min(e.clientX, window.innerWidth - 220),
                y: Math.min(e.clientY, window.innerHeight - 300),
                entry,
              });
            }}
            onBlankContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenu({
                x: Math.min(e.clientX, window.innerWidth - 220),
                y: Math.min(e.clientY, window.innerHeight - 120),
              });
            }}
            extraHeader={
              <>
                <button
                  className="btn-mini"
                  disabled={!sel.length}
                  onClick={() => downloadEntries(sel)}
                  title="下载选中的文件或文件夹（Ctrl / Shift 可多选，2 路并发）"
                >
                  下载{sel.length > 1 ? ` (${sel.length})` : ""}
                </button>
                <button
                  className="btn-mini"
                  onClick={() => invoke<string>("sftp_home", { hostId }).then(setPath).catch(() => {})}
                  title="回到用户主目录"
                >
                  主目录
                </button>
              </>
            }
          />
          {osDrag && (
            <div className="sftp-drop-mask">
              <div>
                <strong>松开上传</strong>
                <span>{path || "当前目录"}</span>
              </div>
            </div>
          )}
        </div>
        {hasPreview && (
          <>
            <div
              className="pane-resizer vertical sftp-preview-resizer"
              role="separator"
              aria-orientation="vertical"
              title="拖拽调整预览面板宽度，双击恢复默认"
              onPointerDown={beginPreviewResize}
              onDoubleClick={resetPreviewWidth}
            />
            <div
              className="sftp-preview"
              ref={previewHostRef}
              style={
                previewWidth != null
                  ? { flex: `0 0 ${previewWidth}px`, width: `${previewWidth}px` }
                  : undefined
              }
            >
              {editing && (
                <EditorPanel
                  target={editing}
                  onClose={() => {
                    setEditing(null);
                    setEditorDirty(false);
                  }}
                  onSaved={() => setReload((v) => v + 1)}
                  onToast={onToast}
                  onDirtyChange={setEditorDirty}
                />
              )}
              {cloudTarget && (
                <PointCloudViewer
                  target={cloudTarget}
                  onClose={() => setCloudTarget(null)}
                  onToast={onToast}
                />
              )}
              {imageTarget && (
                <ImageViewer
                  target={imageTarget}
                  onClose={() => setImageTarget(null)}
                />
              )}
              {docTarget && (
                <DocumentViewer
                  target={docTarget}
                  onClose={() => setDocTarget(null)}
                />
              )}
            </div>
          </>
        )}
      </div>

      {menu && (
        <div
          className="ctx-menu sftp-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {!menu.entry ? (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  setMenu(null);
                  pickAndUploadFiles(path);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="upload" /></span>上传文件到当前目录
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setMenu(null);
                  pickAndUploadFolder(path);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="upload-folder" /></span>上传文件夹到当前目录
              </div>
            </>
          ) : menu.entry.isDir ? (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  const dir = menu.entry!.path;
                  setMenu(null);
                  pickAndUploadFiles(dir);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="upload" /></span>上传文件
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  const dir = menu.entry!.path;
                  setMenu(null);
                  pickAndUploadFolder(dir);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="upload-folder" /></span>上传文件夹
              </div>
              <div className="ctx-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  const entry = menu.entry!;
                  setMenu(null);
                  downloadEntries([entry]);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="download" /></span>下载
              </div>
            </>
          ) : (
            <>
              {isPointCloudPath(menu.entry.path) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const entry = menu.entry!;
                    setMenu(null);
                    openPointCloud("remote", entry);
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="eye" /></span>3D 点云预览
                </div>
              )}
              {isImagePath(menu.entry.path) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const entry = menu.entry!;
                    setMenu(null);
                    openImage("remote", entry);
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="eye" /></span>图片预览
                </div>
              )}
              {isDocumentPath(menu.entry.path) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const entry = menu.entry!;
                    setMenu(null);
                    openDocument("remote", entry);
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="eye" /></span>文档预览
                </div>
              )}
              {!isLogLikePath(menu.entry.path) && !isPointCloudPath(menu.entry.path) && !isDocumentPath(menu.entry.path) && (!isImagePath(menu.entry.path) || isSvgPath(menu.entry.path)) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const entry = menu.entry!;
                    setMenu(null);
                    openEditor("remote", entry);
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="edit" /></span>编辑
                </div>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  const entry = menu.entry!;
                  setMenu(null);
                  downloadEntries([entry]);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="download" /></span>下载
              </div>
            </>
          )}
          {menu.entry && (
            <>
              <div className="ctx-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  const p = menu.entry!.path;
                  setMenu(null);
                  copyPath(p);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="link" /></span>复制路径
              </div>
            </>
          )}
        </div>
      )}

      {conflict && (
        <div className="dlg-mask" onClick={() => conflict.decide("skip")}>
          <div className="dlg cf-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-title">本地已有同名文件</div>
            <div className="cf-body">
              <div className="cf-count">
                本次要下载的文件里有 <b>{conflict.count}</b> 个在目标目录已存在。
              </div>
              <div className="cf-samples">
                {conflict.samples.join("、")}
                {conflict.count > conflict.samples.length
                  ? ` 等 ${conflict.count} 个`
                  : ""}
              </div>
              <div className="cf-tip">选择一种处理方式，本次全部文件按同样规则处理。</div>
            </div>
            <div className="dlg-foot cf-foot">
              <button className="btn-ghost" onClick={() => conflict.decide("skip")}>
                跳过
              </button>
              <button className="btn-ghost" onClick={() => conflict.decide("rename")}>
                保留两份（加序号）
              </button>
              <button className="btn-primary" onClick={() => conflict.decide("overwrite")}>
                覆盖
              </button>
            </div>
          </div>
        </div>
      )}

      <TransfersPanel items={items} onCancel={cancel} onClear={clearDone} />
    </div>
  );
}
