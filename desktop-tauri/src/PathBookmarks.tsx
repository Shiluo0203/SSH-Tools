import { useEffect, useRef, useState } from "react";
import InputDialog from "./InputDialog";

export interface PathBookmark {
  id: string;
  name: string;
  path: string;
}

const DEFAULT_REMOTE: PathBookmark[] = [
  { id: "pb-logs", name: "日志目录", path: "/workspace/logs" },
  { id: "pb-varlog", name: "系统日志", path: "/var/log" },
  { id: "pb-opt", name: "应用目录", path: "/opt" },
  { id: "pb-home", name: "用户目录", path: "/home" },
];

const IcStar = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.2 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.2 5.9-.9z" />
  </svg>
);

function leaf(path: string) {
  const clean = path.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean || path;
}

export default function PathBookmarks({
  mode,
  currentPath,
  onPick,
  onToast,
}: {
  mode: "remote" | "local";
  currentPath: string;
  onPick: (path: string) => void;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const storeKey = `sshtools.pathBookmarks.${mode}.v1`;
  const [open, setOpen] = useState(false);
  const [nameDialogOpen, setNameDialogOpen] = useState(false);
  const [items, setItems] = useState<PathBookmark[]>(() => {
    try {
      const raw = localStorage.getItem(storeKey);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((x) => x && typeof x.name === "string" && typeof x.path === "string")
            .map((x, i) => ({
              id: typeof x.id === "string" ? x.id : `pb-${i}-${Date.now().toString(36)}`,
              name: x.name,
              path: x.path,
            }));
        }
      }
    } catch {
      // 配置损坏时使用默认书签
    }
    return mode === "remote" ? DEFAULT_REMOTE : [];
  });
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(storeKey, JSON.stringify(items));
    } catch {
      // localStorage 不可用时只在当前会话生效
    }
  }, [items, storeKey]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const reposition = () => setOpen(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("resize", reposition);
    };
  }, [open]);

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const width = 300;
    setPos({
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: r.bottom + 6,
    });
    setOpen(true);
  }

  function addCurrent() {
    const path = currentPath.trim();
    if (!path) {
      onToast("当前目录为空", false);
      return;
    }
    if (items.some((x) => x.path === path)) {
      onToast("当前目录已在书签里");
      return;
    }
    setOpen(false);
    setNameDialogOpen(true);
  }

  function saveBookmark(rawName: string) {
    const name = rawName.trim();
    const path = currentPath.trim();
    if (!name || !path) return false;
    setItems((prev) => [
      { id: `pb-${Date.now().toString(36)}`, name, path },
      ...prev,
    ]);
    onToast("已收藏当前目录");
    return true;
  }

  return (
    <>
    <span className="path-bookmarks">
      <button
        ref={btnRef}
        className="icon-btn pb-trigger"
        title="目录书签：快速跳到常用路径"
        onClick={toggle}
      >
        <IcStar />
      </button>
      {open && (
        <div
          ref={panelRef}
          className="pb-pop"
          style={{ left: pos.left, top: pos.top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="pb-head">
            <span>{mode === "remote" ? "远程目录书签" : "本机目录书签"}</span>
            <em>{items.length} 个</em>
          </div>
          <div className="pb-list">
            {items.length === 0 && <div className="pb-empty">还没有书签，先收藏当前目录</div>}
            {items.map((item) => (
              <div
                className={"pb-item" + (item.path === currentPath ? " cur" : "")}
                key={item.id}
                title={item.path}
              >
                <button
                  className="pb-jump"
                  onClick={() => {
                    setOpen(false);
                    onPick(item.path);
                  }}
                >
                  <span className="pb-name">{item.name}</span>
                  <span className="pb-path">{item.path}</span>
                </button>
                <button
                  className="pb-del"
                  title="删除书签"
                  onClick={() => setItems((prev) => prev.filter((x) => x.id !== item.id))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <button className="pb-save" onClick={addCurrent}>
            <IcStar />
            收藏当前目录
          </button>
        </div>
      )}
    </span>
    {nameDialogOpen && (
      <InputDialog
        title="收藏当前目录"
        label="书签名称"
        initialValue={leaf(currentPath)}
        confirmLabel="收藏"
        onCancel={() => setNameDialogOpen(false)}
        onSubmit={saveBookmark}
      />
    )}
    </>
  );
}
