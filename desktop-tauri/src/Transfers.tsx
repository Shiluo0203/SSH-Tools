import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { TransferItem, formatSize } from "./FsTypes";

interface ProgressPayload {
  transferId: string;
  name: string;
  transferred: number;
  total: number;
  state: "running" | "done" | "error" | "cancelled" | "skipped";
  message: string;
}

export function useTransfers() {
  const [items, setItems] = useState<TransferItem[]>([]);

  useEffect(() => {
    const un = listen<ProgressPayload>("transfer:progress", (e) => {
      const p = e.payload;
      setItems((prev) => {
        const idx = prev.findIndex((x) => x.transferId === p.transferId);
        if (idx === -1) {
          return [
            ...prev,
            {
              transferId: p.transferId,
              name: p.name,
              transferred: p.transferred,
              total: p.total,
              state: p.state,
              message: p.message,
              direction: p.transferId.startsWith("up") ? "up" : "down",
              startedAt: Date.now(),
            },
          ];
        }
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          transferred: p.transferred,
          total: p.total || next[idx].total,
          state: p.state,
          message: p.message,
        };
        return next;
      });
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  const register = (
    transferId: string,
    name: string,
    direction: "up" | "down"
  ) => {
    setItems((prev) => [
      ...prev,
      {
        transferId,
        name,
        transferred: 0,
        total: 0,
        state: "running",
        message: "",
        direction,
        startedAt: Date.now(),
      },
    ]);
  };

  const cancel = (transferId: string) => {
    invoke("transfer_cancel", { transferId }).catch(() => {});
  };

  const clearDone = () => {
    setItems((prev) => prev.filter((x) => x.state === "running"));
  };

  return { items, register, cancel, clearDone };
}

export function TransfersPanel({
  items,
  onCancel,
  onClear,
}: {
  items: TransferItem[];
  onCancel: (id: string) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(true);
  const running = items.filter((x) => x.state === "running").length;
  const failed = items.filter((x) => x.state === "error").length;

  // 没有任务时不占位置（Edge / HexHub 都是传输时才浮出进度）
  if (items.length === 0) return null;

  return (
    <div className={"transfers" + (open ? "" : " collapsed")}>
      <div className="transfers-head" onClick={() => setOpen((o) => !o)}>
        <span className="transfers-title">
          传输队列
          {running > 0 && <b className="tag running">{running} 进行中</b>}
          {failed > 0 && <b className="tag fail">{failed} 失败</b>}
        </span>
        <span className="transfers-actions">
          {open && (
            <button
              className="btn-mini"
              onClick={(e) => {
                e.stopPropagation();
                onClear();
              }}
            >
              清理已完成
            </button>
          )}
          <span className="chev">{open ? "▾" : "▸"}</span>
        </span>
      </div>
      {open && (
        <div className="transfers-body">
          {items.length === 0 && <div className="fp-tip">暂无传输任务</div>}
          {items.map((t) => {
            const pct = t.total > 0 ? Math.min(100, (t.transferred / t.total) * 100) : 0;
            const cls =
              t.state === "done"
                ? "ok"
                : t.state === "error"
                ? "err"
                : t.state === "skipped"
                ? "warn"
                : t.state === "cancelled"
                ? "warn"
                : "";
            return (
              <div className="transfer-row" key={t.transferId}>
                <span className={"transfer-arrow " + t.direction}>
                  {t.direction === "up" ? "↑" : "↓"}
                </span>
                <span className="transfer-name" title={t.name}>
                  {t.name}
                </span>
                <div className="transfer-track">
                  <div className={"transfer-fill " + cls} style={{ width: `${pct}%` }} />
                </div>
                <span className="transfer-bytes">
                  {t.total > 0
                    ? `${formatSize(t.transferred)} / ${formatSize(t.total)}`
                    : formatSize(t.transferred)}
                </span>
                {t.state === "running" ? (
                  <button className="btn-mini" onClick={() => onCancel(t.transferId)}>
                    取消
                  </button>
                ) : (
                  <span className={"transfer-state " + cls}>
                    {t.state === "done"
                      ? "完成"
                      : t.state === "skipped"
                      ? "已跳过"
                      : t.state === "cancelled"
                      ? "已取消"
                      : `失败：${t.message.slice(0, 40)}`}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
