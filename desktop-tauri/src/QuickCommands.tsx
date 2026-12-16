import { useEffect, useRef, useState } from "react";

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
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(items));
    } catch {
      // localStorage 不可用时只在当前会话生效
    }
  }, [items]);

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
    const width = 344;
    setPos({
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: r.bottom + 6,
    });
    setOpen(true);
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
      onToast("已有同名命令", false);
      return;
    }
    save([{ id: `qc-${Date.now().toString(36)}`, name: n, command: c }, ...items]);
    setName("");
    setCommand("");
  }

  return (
    <div className="qcmd-wrap">
      <button
        ref={btnRef}
        className="ctx-btn qcmd-trigger"
        title="常用命令：点击填入终端，按 Enter 执行"
        onClick={toggle}
      >
        <IcBolt />
        常用命令
      </button>
      {open && (
        <div
          ref={panelRef}
          className="qcmd-pop"
          style={{ left: pos.left, top: pos.top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="qcmd-head">
            <span>常用命令</span>
            <em>点击填入终端，按 Enter 执行</em>
          </div>
          <div className="qcmd-list">
            {items.length === 0 && <div className="qcmd-empty">还没有命令，下面添加一条</div>}
            {items.map((item) => (
              <div className="qcmd-row" key={item.id}>
                <button
                  className="qcmd-run"
                  title={`填入终端：${item.command}`}
                  onClick={() => {
                    setOpen(false);
                    onRun(item.command);
                  }}
                >
                  <span className="qcmd-name">{item.name}</span>
                  <span className="qcmd-code">{item.command}</span>
                </button>
                <button
                  className="qcmd-del"
                  title="删除这条命令"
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
