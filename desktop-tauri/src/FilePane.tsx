import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FsEntry, formatSize, formatTime, isLogLikePath, parentLocal, parentRemote } from "./FsTypes";
import { isPointCloudPath } from "./pointcloud";
import { isImagePath, isSvgPath } from "./image";
import { isDocumentPath } from "./document";
import PathBookmarks from "./PathBookmarks";
import CtxIcon from "./CtxIcon";
import ConfirmDialog from "./ConfirmDialog";
import InputDialog from "./InputDialog";
import { useResizableColumns, ResizableTh, type ColSpec } from "./resizableColumns";

const IcFolder = ({ open }: { open?: boolean }) => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    {open ? (
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3v-3zM3 10h18l-2 8H5l-2-8z" />
    ) : (
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    )}
  </svg>
);

const IcFile = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3h8l4 4v14H6V3z" />
    <path d="M14 3v4h4" />
  </svg>
);

const IcLink = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
    <path d="M9 15l6-6" />
    <path d="M7.5 12.5l-1.8 1.8a3.5 3.5 0 0 0 5 5l1.8-1.8" />
    <path d="M16.5 11.5l1.8-1.8a3.5 3.5 0 0 0-5-5l-1.8 1.8" />
  </svg>
);

const IcUp = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" />
  </svg>
);

const IcRefresh = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
    <path d="M20 12a8 8 0 1 1-3-6.2" />
    <path d="M20 4v5h-5" />
  </svg>
);

const IcPlus = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

const IcRename = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
    <path d="M4 20h4l10-10-4-4-10 10v4z" />
    <path d="M14 6l4 4" />
  </svg>
);

const IcTrash = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
  </svg>
);

const isLogLike = (path: string) => isLogLikePath(path);

const FILE_COLS_LOCAL: ColSpec[] = [
  { key: "name", defaultWidth: 300, min: 110 },
  { key: "size", defaultWidth: 86, min: 60 },
  { key: "time", defaultWidth: 138, min: 96 },
];
const FILE_COLS_REMOTE: ColSpec[] = [
  ...FILE_COLS_LOCAL,
  { key: "perm", defaultWidth: 72, min: 54 },
];
const FILE_COLS_COMPACT: ColSpec[] = [
  { key: "name", defaultWidth: 230, min: 100 },
  { key: "size", defaultWidth: 68, min: 54 },
  { key: "time", defaultWidth: 112, min: 88 },
];

interface Props {
  mode: "local" | "remote";
  hostId?: number;
  path: string;
  onPath: (p: string) => void;
  onSelection: (entries: FsEntry[]) => void;
  reloadKey?: number;
  onToast: (text: string, ok?: boolean) => void;
  title?: string;
  extraHeader?: React.ReactNode;
  compact?: boolean;
  onEntryContextMenu?: (e: React.MouseEvent, entry: FsEntry) => void;
  onBlankContextMenu?: (e: React.MouseEvent) => void;
  onEntryDragStart?: (e: React.DragEvent, entry: FsEntry) => void;
  onEditFile?: (mode: "local" | "remote", entry: FsEntry) => void;
  onPreviewCloud?: (mode: "local" | "remote", entry: FsEntry) => void;
  onPreviewImage?: (mode: "local" | "remote", entry: FsEntry) => void;
  onPreviewDoc?: (mode: "local" | "remote", entry: FsEntry) => void;
}

export default function FilePane({
  mode,
  hostId,
  path,
  onPath,
  onSelection,
  reloadKey = 0,
  onToast,
  title,
  extraHeader,
  compact = false,
  onEntryContextMenu,
  onBlankContextMenu,
  onEntryDragStart,
  onEditFile,
  onPreviewCloud,
  onPreviewImage,
  onPreviewDoc,
}: Props) {
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  /** Shift 连选时的锚点（上次单击的行在筛选列表里的下标） */
  const anchorRef = useRef<number | null>(null);
  const [pathInput, setPathInput] = useState(path);
  const [dirSizes, setDirSizes] = useState<Record<string, number | "loading" | null>>({});
  const [pendingDelete, setPendingDelete] = useState<FsEntry | null>(null);
  const [pendingInput, setPendingInput] = useState<
    | { kind: "mkdir" }
    | { kind: "rename"; target: FsEntry }
    | null
  >(null);
  const reqRef = useRef(0);
  const showPerm = mode === "remote" && !compact;
  const fileCols = useResizableColumns(
    `sshtools.table.files.${mode}.${compact ? "compact" : "full"}.v1`,
    compact ? FILE_COLS_COMPACT : showPerm ? FILE_COLS_REMOTE : FILE_COLS_LOCAL
  );

  useEffect(() => setPathInput(path), [path]);

  const load = async (p: string) => {
    const my = ++reqRef.current;
    setLoading(true);
    setError("");
    try {
      const list =
        mode === "local"
          ? await invoke<FsEntry[]>("local_list", { path: p })
          : await invoke<FsEntry[]>("sftp_list", { hostId: hostId ?? 0, path: p });
      if (my !== reqRef.current) return;
      setEntries(list ?? []);
    } catch (e: any) {
      if (my !== reqRef.current) return;
      setEntries([]);
      setError(String(e));
    } finally {
      if (my === reqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (mode === "remote" && !hostId) return;
    if (!path) return;
    setSelected(new Set());
    onSelection([]);
    load(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, hostId, path, reloadKey]);

  // 文件夹大小异步递归统计，3 个一组并发，避免阻塞目录列表
  useEffect(() => {
    const dirs = entries.filter((e) => e.isDir && !e.isSymlink);
    if (!dirs.length) {
      setDirSizes({});
      return;
    }
    let alive = true;
    setDirSizes(Object.fromEntries(dirs.map((e) => [e.path, "loading" as const])));
    let cursor = 0;
    const worker = async () => {
      while (alive) {
        const idx = cursor++;
        if (idx >= dirs.length) return;
        const entry = dirs[idx];
        try {
          const size =
            mode === "remote"
              ? await invoke<number>("sftp_dir_size", { hostId: hostId ?? 0, path: entry.path })
              : await invoke<number>("local_dir_size", { path: entry.path });
          if (!alive) return;
          setDirSizes((prev) => ({ ...prev, [entry.path]: size }));
        } catch {
          if (!alive) return;
          setDirSizes((prev) => ({ ...prev, [entry.path]: null }));
        }
      }
    };
    for (let i = 0; i < Math.min(3, dirs.length); i++) worker();
    return () => {
      alive = false;
    };
  }, [entries, mode, hostId]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filter]);

  const goto = (p: string) => {
    if (!p) return;
    onPath(p);
  };

  const toggleSelect = (e: React.MouseEvent, entry: FsEntry) => {
    e.stopPropagation();
    const next = new Set(selected);
    const idx = filtered.findIndex((x) => x.path === entry.path);
    if (e.shiftKey && anchorRef.current != null) {
      // Shift 连选：从锚点到当前行整段加进选择（Ctrl+Shift 时是追加，否则替换）
      if (!(e.ctrlKey || e.metaKey)) next.clear();
      const a = Math.min(anchorRef.current, idx);
      const b = Math.max(anchorRef.current, idx);
      for (const row of filtered.slice(a, b + 1)) next.add(row.path);
      setSelected(next);
      onSelection(entries.filter((x) => next.has(x.path)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
    } else {
      next.clear();
      next.add(entry.path);
    }
    anchorRef.current = idx >= 0 ? idx : null;
    setSelected(next);
    onSelection(entries.filter((x) => next.has(x.path)));
  };

  const openEntry = async (entry: FsEntry) => {
    if (entry.isDir) {
      goto(entry.path);
      return;
    }
    // 点云文件双击直接进入 3D 预览；图片文件双击进入图片预览
    if (onPreviewCloud && isPointCloudPath(entry.path)) {
      setSelected(new Set([entry.path]));
      onSelection([entry]);
      onPreviewCloud(mode, entry);
      return;
    }
    if (onPreviewImage && isImagePath(entry.path)) {
      setSelected(new Set([entry.path]));
      onSelection([entry]);
      onPreviewImage(mode, entry);
      return;
    }
    if (onPreviewDoc && isDocumentPath(entry.path)) {
      setSelected(new Set([entry.path]));
      onSelection([entry]);
      onPreviewDoc(mode, entry);
      return;
    }
    // 文件：双击 = 同名单选中，方便直接点上传/下载
    setSelected(new Set([entry.path]));
    onSelection([entry]);
  };

  const doMkdir = () => {
    setPendingInput({ kind: "mkdir" });
  };

  const doRename = () => {
    const target = entries.find((x) => selected.has(x.path));
    if (!target) return onToast("先选择一个文件或文件夹", false);
    setPendingInput({ kind: "rename", target });
  };

  const submitMkdir = async (name: string) => {
    try {
      await invoke("sftp_mkdir", {
        hostId,
        path: path.endsWith("/") ? path + name : path + "/" + name,
      });
      onToast(`已创建 ${name}`);
      await load(path);
      return true;
    } catch (e: any) {
      onToast(`创建失败：${e}`, false);
      return false;
    }
  };

  const submitRename = async (target: FsEntry, name: string) => {
    if (name === target.name) return true;
    const dir = path.endsWith("/") ? path : path + "/";
    try {
      await invoke("sftp_rename", {
        hostId,
        from: target.path,
        to: dir + name,
      });
      onToast("已重命名");
      await load(path);
      return true;
    } catch (e: any) {
      onToast(`重命名失败：${e}`, false);
      return false;
    }
  };

  const doDelete = () => {
    const target = entries.find((x) => selected.has(x.path));
    if (!target) return onToast("先选择一个文件或文件夹", false);
    setPendingDelete(target);
  };

  const confirmDelete = async () => {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    try {
      await invoke("sftp_delete", { hostId, path: target.path });
      onToast("已删除");
      await load(path);
    } catch (e: any) {
      onToast(`删除失败：${e}`, false);
    }
  };

  const sizeLabel = (e: FsEntry) => {
    if (!e.isDir) return formatSize(e.size);
    const size = dirSizes[e.path];
    if (size === "loading") return "…";
    return typeof size === "number" ? formatSize(size) : "—";
  };

  return (
    <>
    <div className="fp">
      <div className="fp-head">
        <div className="fp-title">
          {title || (mode === "remote" ? <span className="fp-badge">远程</span> : <span className="fp-badge local">本地</span>)}
        </div>
        <div className="fp-tools">
          {extraHeader}
          {mode === "remote" && (
            <>
              <button className="icon-btn" title="新建文件夹" onClick={doMkdir}><IcPlus /></button>
              <button className="icon-btn" title="重命名" onClick={doRename}><IcRename /></button>
              <button className="icon-btn danger" title="删除" onClick={doDelete}><IcTrash /></button>
            </>
          )}
          <button className="icon-btn" title="刷新" onClick={() => load(path)}><IcRefresh /></button>
        </div>
      </div>

      <div className="fp-pathbar">
        <button
          className="icon-btn"
          title="上级目录"
          onClick={() => goto(mode === "remote" ? parentRemote(path) : parentLocal(path))}
        >
          <IcUp />
        </button>
        <input
          className="fp-path-input"
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") goto(pathInput.trim());
          }}
          spellCheck={false}
        />
        <PathBookmarks
          mode={mode}
          currentPath={path}
          onPick={goto}
          onToast={onToast}
        />
        <div className="fp-filter">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="过滤"
          />
        </div>
      </div>

      <div className="fp-table-wrap">
        <div className="fp-table" style={fileCols.style}>
          <div className="fp-headrow">
            <ResizableTh cols={fileCols} index={0} className="c-name">名称</ResizableTh>
            <ResizableTh cols={fileCols} index={1} className="c-size">大小</ResizableTh>
            <ResizableTh cols={fileCols} index={2} className="c-time">修改时间</ResizableTh>
            {showPerm && <ResizableTh cols={fileCols} index={3} className="c-perm">权限</ResizableTh>}
          </div>

          <div
            className="fp-list"
        onContextMenu={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest(".fp-row")) return;
          if (!onBlankContextMenu) return;
          e.preventDefault();
          onBlankContextMenu(e);
        }}
      >
        {loading && <div className="fp-tip">读取中…</div>}
        {!loading && error && <div className="fp-tip err">{error}</div>}
        {!loading && !error && filtered.length === 0 && (
          <div className="fp-tip">{filter ? "没有匹配的条目" : "空目录"}</div>
        )}
        {!loading &&
          !error &&
          filtered.map((e) => (
            <div
              key={e.path}
              className={"fp-row" + (selected.has(e.path) ? " selected" : "")}
              onClick={(ev) => toggleSelect(ev, e)}
              onDoubleClick={() => openEntry(e)}
              onContextMenu={(ev) => onEntryContextMenu?.(ev, e)}
              draggable={!!onEntryDragStart}
              onDragStart={(ev) => onEntryDragStart?.(ev, e)}
              title={`${e.path}${e.isSymlink ? "（软链接）" : ""}`}
            >
              <span className="c-name">
                <span className={"fp-ico" + (e.isDir ? " dir" : "")}>
                  {e.isSymlink ? <IcLink /> : e.isDir ? <IcFolder open /> : <IcFile />}
                </span>
                <span className="fp-name">{e.name}</span>
                {!e.isDir && onPreviewCloud && isPointCloudPath(e.path) && (
                  <button
                    className="fp-row-edit fp-row-cloud"
                    title="3D 点云预览"
                    onClick={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      onPreviewCloud(mode, e);
                    }}
                  >
                    3D
                  </button>
                )}
                {!e.isDir && onPreviewImage && isImagePath(e.path) && (
                  <button
                    className="fp-row-edit fp-row-image"
                    title="图片预览"
                    onClick={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      onPreviewImage(mode, e);
                    }}
                  >
                    <CtxIcon name="eye" />
                  </button>
                )}
                {!e.isDir && onPreviewDoc && isDocumentPath(e.path) && (
                  <button
                    className="fp-row-edit fp-row-doc"
                    title="文档预览（PDF / Word / Excel / PPT）"
                    onClick={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      onPreviewDoc(mode, e);
                    }}
                  >
                    <CtxIcon name="file" />
                  </button>
                )}
                {!e.isDir && onEditFile && !isLogLike(e.path) && !isPointCloudPath(e.path) && !isDocumentPath(e.path) && (!isImagePath(e.path) || isSvgPath(e.path)) && (
                  <button
                    className="fp-row-edit"
                    title="在编辑器中编辑"
                    onClick={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      onEditFile(mode, e);
                    }}
                  >
                    <CtxIcon name="edit" />
                  </button>
                )}
              </span>
              <span className="c-size">{sizeLabel(e)}</span>
              <span className="c-time">{formatTime(e.mtime)}</span>
              {showPerm && <span className="c-perm">{e.perms}</span>}
            </div>
          ))}
          </div>
        </div>
      </div>

      <div className="fp-foot">
        {selected.size > 0 ? `已选 ${selected.size} 项` : `${entries.length} 项`}
        {filter ? ` · 显示 ${filtered.length} 项` : ""}
      </div>
    </div>
    {pendingDelete && (
      <ConfirmDialog
        title={pendingDelete.isDir ? "删除远程目录" : "删除远程文件"}
        message={`确定删除远程${pendingDelete.isDir ? "目录" : "文件"}「${pendingDelete.name}」？此操作不可恢复。`}
        confirmLabel="删除"
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
      />
    )}
    {pendingInput && (
      <InputDialog
        title={pendingInput.kind === "mkdir" ? "新建文件夹" : "重命名"}
        label={pendingInput.kind === "mkdir" ? "文件夹名称" : "新名称"}
        initialValue={pendingInput.kind === "rename" ? pendingInput.target.name : ""}
        confirmLabel={pendingInput.kind === "mkdir" ? "创建" : "保存"}
        onCancel={() => setPendingInput(null)}
        onSubmit={(name) =>
          pendingInput.kind === "mkdir"
            ? submitMkdir(name)
            : submitRename(pendingInput.target, name)
        }
      />
    )}
    </>
  );
}
