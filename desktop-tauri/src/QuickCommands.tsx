import { useEffect, useMemo, useRef, useState } from "react";

export interface QuickCommand {
  id: string;
  name: string;
  command: string;
}

const STORE_KEY = "sshtools.quickCommands.v1";

const DEFAULT_COMMANDS: QuickCommand[] = [
  { id: "qc-disk", name: "看磁盘", command: "df -h" },
  { id: "qc-mem", name: "看内存", command: "free -h" },
  { id: "qc-proc", name: "看进程", command: "ps aux --sort=-%cpu | head -n 20" },
  { id: "qc-net", name: "看网络", command: "ip -br addr" },
];

function loadCommands(): QuickCommand[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((x) => x && typeof x.name === "string" && typeof x.command === "string")
          .map((x, i) => ({
            id: typeof x.id === "string" ? x.id : `qc-${i}-${Date.now().toString(36)}`,
            name: x.name,
            command: x.command,
          }));
      }
    }
  } catch {
    // 配置损坏时回到默认命令
  }
  return DEFAULT_COMMANDS;
}

const IcBolt = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 2L4.5 13.5H11l-1 8.5L19.5 10H13l0-8z" />
  </svg>
);

export default function QuickCommands({
  onRun,
  onToast,
}: {
  onRun: (command: string) => void;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<QuickCommand[]>(loadCommands);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (x) => x.name.toLowerCase().includes(q) || x.command.toLowerCase().includes(q)
    );
  }, [items, query]);

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(items));
    } catch {
      // localStorage 不可用时只在当前会话生效
    }
  }, [items]);

  useEffect(() => {
    setSel(0);
  }, [query, open]);

  const openPanel = () => {
    const r = btnRef.current?.getBoundingClientRect();
    const width = 388;
    const left = r
      ? Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))
      : Math.max(8, (window.innerWidth - width) / 2);
    const top = r ? Math.min(r.bottom + 6, window.innerHeight - 380) : 90;
    setPos({ left, top });
    setQuery("");
    setOpen(true);
    window.setTimeout(() => searchRef.current?.focus(), 20);
  };

  const closePanel = () => setOpen(false);

  // 快捷键 / 命令面板按需唤起快捷指令面板
  useEffect(() => {
    const onToggle = () => {
      if (open) closePanel();
      else openPanel();
    };
    window.addEventListener("sshtools:quick-toggle", onToggle);
    return () => window.removeEventListener("sshtools:quick-toggle", onToggle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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
    openPanel();
  }

  function save(next: QuickCommand[]) {
    setItems(next);
  }

  function add() {
    const n = name.trim();
    const c = command.trim();
    if (!n || !c) {
      onToast("名称和命令都要填", false);
      return;
    }
    if (items.some((x) => x.name === n)) {
      onToast("已有同名指令", false);
      return;
    }
    save([{ id: `qc-${Date.now().toString(36)}`, name: n, command: c }, ...items]);
    setName("");
    setCommand("");
  }

  function runItem(item: QuickCommand) {
    setOpen(false);
    onRun(item.command);
  }

  return (
    <div className="qcmd-wrap">
      <button
        ref={btnRef}
        className="ctx-btn qcmd-trigger"
        title="快捷指令（Ctrl+Shift+P）：点击填入终端，按 Enter 执行"
        onClick={toggle}
      >
        <IcBolt />
        快捷指令
        <span className="qcmd-key">Ctrl+Shift+P</span>
      </button>
      {open && (
        <div
          ref={panelRef}
          className="qcmd-pop"
          style={{ left: pos.left, top: pos.top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="qcmd-head">
            <span>快捷指令</span>
            <em>↑↓ 选择 · Enter 填入 · Esc 关闭</em>
          </div>
          <div className="qcmd-search">
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setOpen(false);
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel((s) => Math.min(s + 1, Math.max(0, filtered.length - 1)));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel((s) => Math.max(0, s - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const item = filtered[sel];
                  if (item) runItem(item);
                }
              }}
              placeholder="搜索指令名称或命令…"
              spellCheck={false}
            />
          </div>
          <div className="qcmd-list">
            {items.length === 0 && <div className="qcmd-empty">还没有指令，下面添加一条</div>}
            {items.length > 0 && filtered.length === 0 && (
              <div className="qcmd-empty">没有匹配的快捷指令</div>
            )}
            {filtered.map((item, idx) => (
              <div className={"qcmd-row" + (idx === sel ? " sel" : "")} key={item.id}>
                <button
                  className="qcmd-run"
                  title={`填入终端：${item.command}`}
                  onMouseEnter={() => setSel(idx)}
                  onClick={() => runItem(item)}
                >
                  <span className="qcmd-name">{item.name}</span>
                  <span className="qcmd-code">{item.command}</span>
                </button>
                <button
                  className="qcmd-del"
                  title="删除这条指令"
                  onClick={() => save(items.filter((x) => x.id !== item.id))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="qcmd-add">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="名称，如看磁盘"
              spellCheck={false}
            />
            <input
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add();
              }}
              placeholder="命令，如 df -h"
              spellCheck={false}
            />
            <button className="qcmd-add-btn" onClick={add}>
              添加
            </button>
          </div>
        </div>
      )}
    </div>
  );
}