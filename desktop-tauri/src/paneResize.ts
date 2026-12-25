import type React from "react";

/**
 * 通用分栏拖拽：按下后监听 window 的 pointermove / pointerup，
 * 回调参数为相对起点的像素位移（向右 / 向下为正）。
 */
export function beginPaneResize(
  e: React.PointerEvent,
  axis: "x" | "y",
  onMove: (delta: number) => void,
  onEnd?: () => void
) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const startX = e.clientX;
  const startY = e.clientY;
  const bodyClass = axis === "x" ? "col-resizing" : "row-resizing";
  const handle = e.currentTarget as HTMLElement;
  handle.classList.add("dragging");
  document.body.classList.add(bodyClass);

  const move = (ev: PointerEvent) => {
    onMove(axis === "x" ? ev.clientX - startX : ev.clientY - startY);
  };
  const finish = () => {
    handle.classList.remove("dragging");
    document.body.classList.remove(bodyClass);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    onEnd?.();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
}

export function readStoredSize(key: string, fallback: number, min: number, max: number) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(max, Math.max(min, n));
  } catch {
    return fallback;
  }
}

export function storeSize(key: string, value: number | null) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(Math.round(value)));
  } catch {
    /* localStorage 不可用时只在当前窗口生效 */
  }
}