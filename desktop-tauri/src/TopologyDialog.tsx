import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Host, HostRoute } from "./types";

function parseIds(raw?: string): number[] {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

function parseRoutes(raw?: string): HostRoute[] {
  try {
    const arr = JSON.parse(raw || "[]");
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((r) => r && typeof r === "object" && r.name && r.host)
      .map((r) => ({
        name: String(r.name),
        host: String(r.host),
        port: Number(r.port) || 22,
        jumpChain: Array.isArray(r.jumpChain) ? r.jumpChain.map(Number) : [],
      }));
  } catch {
    return [];
  }
}

export default function TopologyDialog({
  open,
  host,
  hosts,
  onClose,
  onToast,
  onChanged,
  onOpenHost,
  onReconnect,
}: {
  open: boolean;
  host: Host | null;
  hosts: Host[];
  onClose: () => void;
  onToast: (text: string, ok?: boolean) => void;
  onChanged: () => void | Promise<void>;
  onOpenHost: (h: Host) => void;
  onReconnect: (updated: Host) => void;
}) {
  const [ip, setIp] = useState("");
  const [port, setPort] = useState(22);
  const [routes, setRoutes] = useState<HostRoute[]>([]);
  const [rName, setRName] = useState("");
  const [rHost, setRHost] = useState("");
  const [rPort, setRPort] = useState(22);
  const [rJumps, setRJumps] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !host) return;
    setIp(host.host);
    setPort(host.port);
    setRoutes(parseRoutes(host.routes));
    setRName("");
    setRHost("");
    setRPort(22);
    setRJumps("");
  }, [open, host?.id, host?.host, host?.port, host?.routes]);

  const jumpIds = useMemo(() => parseIds(host?.jumpChain), [host?.jumpChain]);
  const jumpHosts = jumpIds.map((id) => hosts.find((h) => h.id === id)).filter((x): x is Host => !!x);
  const boards = useMemo(() => {
    if (!host) return [];
    return hosts.filter(
      (h) => h.id !== host.id && (host.groupId != null && h.groupId === host.groupId)
    );
  }, [hosts, host]);
  const dependents = useMemo(() => {
    if (!host) return [];
    return hosts.filter((h) => h.id !== host.id && parseIds(h.jumpChain).includes(host.id));
  }, [hosts, host]);

  if (!open || !host) return null;

  async function saveEndpoint() {
    if (!host) return;
    const nextHost = ip.trim();
    const nextPort = Number(port) || 22;
    if (!nextHost) {
      onToast("请填写主机地址", false);
      return;
    }
    setBusy(true);
    try {
      await invoke("update_host_endpoint", {
        id: host.id,
        host: nextHost,
        port: nextPort,
        jumpChain: host.jumpChain,
      });
      const updated: Host = { ...host, host: nextHost, port: nextPort };
      await onChanged();
      onReconnect(updated);
      onToast(`已更新为 ${nextHost}:${nextPort} 并重连本机`);
    } catch (e: any) {
      onToast(`更新失败：${e}`, false);
    } finally {
      setBusy(false);
    }
  }

  async function applyRoute(r: HostRoute) {
    if (!host) return;
    setBusy(true);
    try {
      const jumpChain = JSON.stringify(r.jumpChain);
      await invoke("update_host_endpoint", {
        id: host.id,
        host: r.host,
        port: r.port,
        jumpChain,
      });
      const updated: Host = { ...host, host: r.host, port: r.port, jumpChain };
      await onChanged();
      onReconnect(updated);
      onToast(`已切换到方案「${r.name}」并重连本机`);
    } catch (e: any) {
      onToast(`切换失败：${e}`, false);
    } finally {
      setBusy(false);
    }
  }

  async function addRoute() {
    if (!host) return;
    if (!rName.trim() || !rHost.trim()) {
      onToast("请填写方案名称和主机地址", false);
      return;
    }
    const chain = rJumps
      .split(/[,，\s]+/)
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    const next: HostRoute[] = [
      ...routes,
      { name: rName.trim(), host: rHost.trim(), port: Number(rPort) || 22, jumpChain: chain },
    ];
    setBusy(true);
    try {
      await invoke("update_host_routes", { id: host.id, routes: JSON.stringify(next) });
      setRoutes(next);
      setRName("");
      setRHost("");
      setRPort(22);
      setRJumps("");
      await onChanged();
      onToast("已保存路由方案");
    } catch (e: any) {
      onToast(`保存失败：${e}`, false);
    } finally {
      setBusy(false);
    }
  }

  async function removeRoute(idx: number) {
    if (!host) return;
    const next = routes.filter((_, i) => i !== idx);
    setBusy(true);
    try {
      await invoke("update_host_routes", { id: host.id, routes: JSON.stringify(next) });
      setRoutes(next);
      await onChanged();
      onToast("已删除路由方案");
    } catch (e: any) {
      onToast(`删除失败：${e}`, false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="topo-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="topo-head">
          <div>
            <h3>整机拓扑</h3>
            <p className="topo-sub">{host.name} · 原地改地址、切换网络路由、跳转同机板卡</p>
          </div>
          <button className="icon-btn" title="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="topo-section">
          <div className="topo-label">当前节点</div>
          <div className="topo-current">
            <span className="topo-pill current">{host.name}</span>
            {jumpHosts.length > 0 && (
              <>
                <span className="topo-link">经</span>
                {jumpHosts.map((j) => (
                  <button key={j.id} className="topo-pill jump" title={`跳板机 ${j.username}@${j.host}`} onClick={() => onOpenHost(j)}>
                    {j.name}
                  </button>
                ))}
              </>
            )}
            <span className="topo-endpoint">{host.username}@{host.host}:{host.port}</span>
          </div>
          <div className="topo-row">
            <label>IP</label>
            <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="主机地址" spellCheck={false} />
            <label>端口</label>
            <input
              className="topo-port"
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(Number(e.target.value))}
            />
            <button className="btn-primary" onClick={saveEndpoint} disabled={busy}>
              保存并重连本机
            </button>
          </div>
        </div>

        {(boards.length > 0 || dependents.length > 0) && (
          <div className="topo-section">
            <div className="topo-label">同机 / 下级节点</div>
            <div className="topo-pills">
              {boards.map((b) => (
                <button key={b.id} className="topo-pill" title={`打开 ${b.name}（${b.host}）`} onClick={() => onOpenHost(b)}>
                  {b.name}
                  <small>{b.host}</small>
                </button>
              ))}
              {dependents
                .filter((d) => !boards.some((b) => b.id === d.id))
                .map((b) => (
                  <button key={b.id} className="topo-pill child" title={`经本机跳转：${b.name}`} onClick={() => onOpenHost(b)}>
                    {b.name}
                    <small>经本机</small>
                  </button>
                ))}
            </div>
          </div>
        )}

        <div className="topo-section">
          <div className="topo-label">多路由方案（办公网直连 / 现场跳板等）</div>
          {routes.length === 0 && <div className="fp-tip">还没有方案，可在下方把当前连接或另一套网络保存为方案</div>}
          {routes.map((r, i) => {
            const active =
              r.host === host.host && r.port === host.port && JSON.stringify(r.jumpChain) === JSON.stringify(jumpIds);
            return (
              <div className={"topo-route" + (active ? " active" : "")} key={`${r.name}-${i}`}>
                <div className="topo-route-info">
                  <b>{r.name}</b>
                  <span>{r.host}:{r.port}</span>
                  <span className="topo-route-jump">
                    {r.jumpChain.length ? `跳板 #${r.jumpChain.join(" → #")}` : "直连"}
                  </span>
                </div>
                <button className="btn-mini" disabled={busy || active} onClick={() => applyRoute(r)}>
                  {active ? "当前使用" : "切换并重连"}
                </button>
                <button className="btn-mini" disabled={busy} onClick={() => removeRoute(i)}>
                  删除
                </button>
              </div>
            );
          })}
          <div className="topo-row topo-route-add">
            <input placeholder="方案名，如 办公网直连" value={rName} onChange={(e) => setRName(e.target.value)} />
            <input placeholder="主机地址" value={rHost} onChange={(e) => setRHost(e.target.value)} spellCheck={false} />
            <input
              className="topo-port"
              type="number"
              value={rPort}
              onChange={(e) => setRPort(Number(e.target.value))}
              title="端口"
            />
            <input
              className="topo-jumps"
              placeholder="跳板 ID，逗号分隔（留空直连）"
              value={rJumps}
              onChange={(e) => setRJumps(e.target.value)}
            />
            <button className="btn-mini" onClick={addRoute} disabled={busy}>
              添加方案
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}