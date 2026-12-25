import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { beginPaneResize } from "./paneResize";

export interface ColSpec {
  key: string;
  /** 默认宽度权重（按 fr 比例自适应容器） */
  defaultWidth: number;
  /** 最小像素宽度，窄屏或继续拖拽时不会小于该值 */
  min?: number;
}

const STORE_VERSION = 1;

function loadWeights(key: string, defs: ColSpec[]): number[] {
  const fallback = defs.map((d) => d.defaultWidth);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.v !== STORE_VERSION ||
      !Array.isArray(parsed.w) ||
      parsed.w.length !== defs.length
    ) {
      return fallback;
    }
    const out: number[] = [];
    for (let i = 0; i < defs.length; i++) {
      const n = Number(parsed.w[i]);
      if (!Number.isFinite(n) || n <= 0) return fallback;
      out.push(n);
    }
    return out;
  } catch {
    return fallback;
  }
}

function saveWeights(key: string, weights: number[]) {
  try {
    localStorage.setItem(key, JSON.stringify({ v: STORE_VERSION, w: weights }));
  } catch {
    /* localStorage 不可用时只在当前窗口生效 */
  }
}

/**
 * 表格列宽拖拽：所有列按 fr 权重自适应容器，拖动表头右边缘调整该列权重，
 * 双击恢复默认；每张表独立持久化。
 */
export function useResizableColumns(storageKey: string, defs: ColSpec[]) {
  const signature = useMemo(
    () => defs.map((d) => `${d.key}:${d.defaultWidth}:${d.min ?? 0}`).join("|"),
    [defs]
  );
  const defsRef = useRef(defs);
  defsRef.current = defs;

  const [weights, setWeights] = useState<number[]>(() => loadWeights(storageKey, defs));
  const weightsRef = useRef(weights);
  weightsRef.current = weights;

  useEffect(() => {
    const next = loadWeights(storageKey, defsRef.current);
    weightsRef.current = next;
    setWeights(next);
  }, [storageKey, signature]);

  function apply(next: number[]) {
    weightsRef.current = next;
    setWeights(next);
    saveWeights(storageKey, next);
  }

  function beginResize(index: number, e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    const cell = handle.parentElement as HTMLElement | null;
    const row = cell?.parentElement as HTMLElement | null;
    if (!cell || !row) return;
    const cells = Array.from(row.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains("tbl-th")
    );
    const defsNow = defsRef.current;
    const pxWidths = cells.map((el) => el.getBoundingClientRect().width);
    if (pxWidths.length !== defsNow.length || pxWidths.some((w) => w <= 0)) return;
    const sum = pxWidths.reduce((a, b) => a + b, 0);
    const startPx = pxWidths[index];
    if (!startPx || sum <= 0) return;

    // 只在这列和相邻列之间转移宽度，其他列保持原宽，避免拖动一列时挤压整张表。
    const neighbor = index < cells.length - 1 ? index + 1 : index > 0 ? index - 1 : -1;
    const targetMin = defsNow[index]?.min ?? 32;
    const neighborMin = neighbor >= 0 ? defsNow[neighbor]?.min ?? 32 : targetMin;
    const neighborStart = neighbor >= 0 ? pxWidths[neighbor] : startPx;
    const minDelta = targetMin - startPx;
    const maxDelta = neighbor >= 0 ? neighborStart - neighborMin : 0;

    beginPaneResize(
      e,
      "x",
      (delta) => {
        if (neighbor < 0) return;
        const d = Math.max(minDelta, Math.min(maxDelta, delta));
        const next = pxWidths.slice();
        next[index] = startPx + d;
        next[neighbor] = neighborStart - d;
        weightsRef.current = next;
        setWeights(next);
      },
      () => {
        saveWeights(storageKey, weightsRef.current);
      }
    );
  }

  function resetAll() {
    apply(defsRef.current.map((d) => d.defaultWidth));
  }

  const template = weights
    .map((w, i) => `minmax(${defs[i]?.min ?? 32}px, ${Math.max(0.0001, w).toFixed(4)}fr)`)
    .join(" ");

  return {
    template,
    style: { "--tbl-cols": template } as CSSProperties,
    beginResize,
    resetAll,
  };
}

export type ColumnResizeApi = ReturnType<typeof useResizableColumns>;

export function ResizableTh({
  cols,
  index,
  className,
  title,
  children,
}: {
  cols: ColumnResizeApi;
  index: number;
  className?: string;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <span className={"tbl-th" + (className ? " " + className : "")} title={title}>
      {children}
      <span
        className="col-resize-handle"
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整列宽，双击恢复默认"
        onPointerDown={(e) => cols.beginResize(index, e)}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          cols.resetAll();
        }}
      />
    </span>
  );
}