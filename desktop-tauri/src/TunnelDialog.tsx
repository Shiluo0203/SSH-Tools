import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import CtxIcon from "./CtxIcon";
import { useResizableColumns, ResizableTh, type ColSpec } from "./resizableColumns";

const TUNNEL_COLUMNS_KEY = "sshtools.table.tunnels.v1";
const TUNNEL_COLUMNS: ColSpec[] = [
  { key: "local", defaultWidth: 88, min: 56 },
  { key: "dest", defaultWidth: 250, min: 96 },
  { key: "state", defaultWidth: 78, min: 62 },
  { key: "ops", defaultWidth: 110, min: 88 },
];

type Def = { localPort: number; destHost: string; destPort: number };
type Status = "idle" | "running" | "error";

type Row = Def & { key: string; status: Status; tunnelId?: string; msg?: string };

type TunnelInfo = { id: string; localPort: number; dest: string };

const destTag = (d: Def) => `${d.destHost}:${d.destPort}`;

function loadRows(key: string): Row[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const arr = JSON.parse(raw) as Def[];
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((d) => d && d.localPort && d.destHost && d.destPort)
      .map((d, i) => ({ ...d, key: `k${i}${Date.now().toString(36)}`, status: "idle" as Status }));
  } catch {
    return [];
  }
}

export default function TunnelDialog({
  hostId,
  hostName,
  onToast,
  onClose,
}: {
  hostId: number;
  hostName: string;
  onToast: (text: string, ok?: boolean) => void;
  onClose: () => void;
}) {
  const storeKey = `sshtools.tunnels.v2.${hostId}`;
  const [rows, setRows] = useState<Row[]>(() => loadRows(storeKey));
  const [localPort, setLocalPort] = useState("");
  const [destHost, setDestHost] = useState("127.0.0.1");
  const [destPort, setDestPort] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const tunnelCols = useResizableColumns(TUNNEL_COLUMNS_KEY, TUNNEL_COLUMNS);

  // 已有转发可能在上次打开面板时启动，打开时同步一次状态
  useEffect(() => {
    let alive = true;
    invoke<TunnelInfo[]>("tunnel_list")
      .then((list) => {
        if (!alive) return;
        setRows((prev) =>
          prev.map((r) => {
            const hit = list.find(
              (t) => t.localPort === r.localPort && t.dest === destTag(r)
            );
            return hit
              ? { ...r, status: "running", tunnelId: hit.id, msg: undefined }
              : { ...r, status: r.status === "running" ? "idle" : r.status, tunnelId: undefined };
          })
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // 只存定义，运行时状态由后端掌握；刷新页面后仍能看到条目
  useEffect(() => {
    const defs: Def[] = rows.map(({ localPort, destHost, destPort }) => ({
      localPort,
      destHost,
      destPort,
    }));
    try {
      localStorage.setItem(storeKey, JSON.stringify(defs));
    } catch {
      /* 存不下时只在本窗口生效 */
    }
  }, [rows, storeKey]);

  const runningCount = useMemo(() => rows.filter((r) => r.status === "running").length, [rows]);

  function patch(key: string, next: Partial<Row>) {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...next } : r)));
  }

  async function start(row: Row) {
    setBusyKey(row.key);
    try {
      const info = await invoke<TunnelInfo>("tunnel_start", {
        hostId,
        localPort: row.localPort,
        destHost: row.destHost,
        destPort: row.destPort,
      });
      patch(row.key, { status: "running", tunnelId: info.id, msg: undefined });
      onToast(`127.0.0.1:${info.localPort} → ${info.dest} 已启动`);
    } catch (e: any) {
      patch(row.key, { status: "error", msg: String(e) });
      onToast(`启动失败：${e}`, false);
    } finally {
      setBusyKey("");
    }
  }

  async function stop(row: Row) {
    if (!row.tunnelId) {
      patch(row.key, { status: "idle", msg: undefined });
      return;
    }
    setBusyKey(row.key);
    try {
      await invoke("tunnel_stop", { id: row.tunnelId });
      patch(row.key, { status: "idle", tunnelId: undefined, msg: undefined });
      onToast(`已停止 127.0.0.1:${row.localPort}`);
    } catch (e: any) {
      onToast(`停止失败：${e}`, false);
    } finally {
      setBusyKey("");
    }
  }

  function add() {
    const lp = Number(localPort.trim());
    const dp = Number(destPort.trim());
    const dh = destHost.trim();
    if (!Number.isInteger(lp) || lp < 1 || lp > 65535) return onToast("本地端口需为 1-65535", false);
    if (!Number.isInteger(dp) || dp < 1 || dp > 65535) return onToast("目标端口需为 1-65535", false);
    if (!dh) return onToast("目标地址不能为空", false);
    if (rows.some((r) => r.localPort === lp)) return onToast(`本地端口 ${lp} 已存在`, false);
    setRows((prev) => [
      ...prev,
      { localPort: lp, destHost: dh, destPort: dp, key: `k${Date.now().toString(36)}`, status: "idle" },
    ]);
    setLocalPort("");
    setDestPort("");
  }

  async function remove(row: Row) {
    if (row.status === "running") await stop(row);
    setRows((prev) => prev.filter((r) => r.key !== row.key));
  }

  return (
    <div className="dlg-mask" onClick={onClose}>
      <div className="dlg tn-dlg" onClick={(e) => e.stopPropagation()}>
        <div className="dlg-title">
          端口转发
          <span className="tn-sub">{hostName}</span>
        </div>
        <div className="tn-tip">
          只监听本机 <code>127.0.0.1</code>，流量经当前 SSH 连接转到远端，适合把机器人内部 Web / MQTT / 调试端口映射到本机。
        </div>

        <div className="tn-list" style={tunnelCols.style}>
          <div className="tn-head">
            <ResizableTh cols={tunnelCols} index={0}>本地</ResizableTh>
            <ResizableTh cols={tunnelCols} index={1}>远端目标</ResizableTh>
            <ResizableTh cols={tunnelCols} index={2}>状态</ResizableTh>
            <ResizableTh cols={tunnelCols} index={3}>操作</ResizableTh>
          </div>
          {rows.length === 0 && <div className="tn-empty">还没有转发规则，先在下面添加一条</div>}
          {rows.map((r) => (
            <div className="tn-row" key={r.key}>
              <span className="tn-port">{r.localPort}</span>
              <span className="tn-dest" title={destTag(r)}>
                {destTag(r)}
              </span>
              <span className={"tn-state " + r.status} title={r.msg || ""}>
                {r.status === "running" ? "运行中" : r.status === "error" ? "失败" : "未启动"}
              </span>
              <span className="tn-ops">
                <button
                  className={"btn-mini" + (r.status === "running" ? "" : " primary")}
                  disabled={busyKey === r.key}
                  onClick={() => (r.status === "running" ? stop(r) : start(r))}
                >
                  {r.status === "running" ? "停止" : "启动"}
                </button>
                <button className="tn-del" title="删除规则" onClick={() => remove(r)}>
                  <CtxIcon name="trash" />
                </button>
              </span>
            </div>
          ))}
        </div>

        <div className="tn-add">
          <input
            className="tn-in"
            value={localPort}
            placeholder="本地端口"
            inputMode="numeric"
            onChange={(e) => setLocalPort(e.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <input
            className="tn-in tn-in-host"
            value={destHost}
            placeholder="目标地址"
            spellCheck={false}
            onChange={(e) => setDestHost(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <input
            className="tn-in tn-in-port"
            value={destPort}
            placeholder="目标端口"
            inputMode="numeric"
            onChange={(e) => setDestPort(e.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <button className="btn-primary tn-addbtn" onClick={add}>
            添加
          </button>
        </div>

        <div className="dlg-foot">
          <span className="tn-foot-note">
            {rows.length} 条规则 · {runningCount} 条运行中
          </span>
          <button className="btn-primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
