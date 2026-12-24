import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatSize } from "./FsTypes";
import { previewCacheGet, previewCacheKey, previewCachePut } from "./previewCache";
import { imageFormatLabel, imageMime, imageExt } from "./image";

export interface ImageTarget {
  mode: "local" | "remote";
  hostId?: number;
  path: string;
  name: string;
}

const IMAGE_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MIN_SCALE = 0.02;
const MAX_SCALE = 32;
const SUPPORT_HINT = "支持 PNG / JPG / GIF / BMP / WebP / SVG / ICO / AVIF";

function rawChunkBytes(resp: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (resp instanceof ArrayBuffer) return new Uint8Array(resp);
  if (ArrayBuffer.isView(resp)) {
    return new Uint8Array(resp.buffer, resp.byteOffset, resp.byteLength);
  }
  return new Uint8Array(resp);
}

export default function ImageViewer({
  target,
  onClose,
}: {
  target: ImageTarget;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loadNote, setLoadNote] = useState("正在读取图片…");
  const [fileSize, setFileSize] = useState(0);
  const [objectUrl, setObjectUrl] = useState("");
  const [dim, setDim] = useState<{ w: number; h: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [fitMode, setFitMode] = useState(true);
  const [dragging, setDragging] = useState(false);

  const seqRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const dimRef = useRef({ w: 0, h: 0 });
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const rotRef = useRef(0);
  const fitRef = useRef(true);
  const dragRef = useRef<{
    id: number;
    x: number;
    y: number;
    ox: number;
    oy: number;
  } | null>(null);
  const applyFitRef = useRef<() => void>(() => {});

  const fitScale = (w: number, h: number, rot: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    const sw = Math.max(60, (rect?.width || 560) - 32);
    const sh = Math.max(60, (rect?.height || 420) - 32);
    const effW = rot % 180 === 0 ? w : h;
    const effH = rot % 180 === 0 ? h : w;
    return Math.max(MIN_SCALE, Math.min(sw / effW, sh / effH, 4));
  };

  const setScaleValue = (v: number) => {
    scaleRef.current = v;
    setScale(v);
  };
  const setOffsetValue = (v: { x: number; y: number }) => {
    offsetRef.current = v;
    setOffset(v);
  };

  const applyFit = (rot = rotRef.current) => {
    const { w, h } = dimRef.current;
    if (!w || !h) return;
    setScaleValue(fitScale(w, h, rot));
    setOffsetValue({ x: 0, y: 0 });
    fitRef.current = true;
    setFitMode(true);
  };
  applyFitRef.current = () => applyFit();

  // 读取图片原始字节并创建 Blob URL
  useEffect(() => {
    const my = ++seqRef.current;
    let createdUrl = "";
    setLoading(true);
    setError("");
    setLoadNote("正在读取图片…");
    setFileSize(0);
    setObjectUrl("");
    setDim(null);
    dimRef.current = { w: 0, h: 0 };
    setRotation(0);
    rotRef.current = 0;
    setOffsetValue({ x: 0, y: 0 });
    setScaleValue(1);
    fitRef.current = true;
    setFitMode(true);
    setDragging(false);
    dragRef.current = null;

    (async () => {
      try {
        const readAll = async () => {
          let offset = 0;
          let total = 0;
          let out: Uint8Array | null = null;
          while (true) {
            const resp =
              target.mode === "remote"
                ? await invoke<ArrayBuffer | Uint8Array | number[]>("sftp_read_chunk_raw", {
                    hostId: target.hostId ?? 0,
                    path: target.path,
                    offset,
                    len: IMAGE_CHUNK_BYTES,
                  })
                : await invoke<ArrayBuffer | Uint8Array | number[]>("local_read_chunk_raw", {
                    path: target.path,
                    offset,
                    len: IMAGE_CHUNK_BYTES,
                  });
            if (my !== seqRef.current) throw new Error("__cancelled__");
            const rawBytes = rawChunkBytes(resp);
            if (rawBytes.byteLength < 8) throw new Error("读取图片分块返回数据异常");
            const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, 8);
            const chunkTotal = dv.getUint32(0, true) + dv.getUint32(4, true) * 4294967296;
            if (!out) {
              total = chunkTotal || 0;
              if (!total) throw new Error("无法获取图片文件大小");
              if (total > MAX_IMAGE_BYTES) {
                throw new Error(`图片文件超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，暂不支持预览`);
              }
              out = new Uint8Array(total);
            }
            const part = rawBytes.subarray(8);
            if (offset + part.length > out.length) {
              throw new Error("图片文件在读取过程中发生变化，请重试");
            }
            out.set(part, offset);
            offset += part.length;
            if (part.length === 0) {
              if (offset < total) throw new Error("图片文件读取不完整，请重试");
              break;
            }
            const pct = total > 0 ? Math.min(100, Math.round((offset / total) * 100)) : 0;
            setLoadNote(`正在读取图片 ${formatSize(total)}（${pct}%）…`);
            if (offset >= total) break;
          }
          if (!out) throw new Error("读取图片文件失败：没有数据");
          return { bytes: out, size: total };
        };

        let cachedBytes: Uint8Array | null = null;
        let cacheId = "";
        let cachedSize = 0;
        if (target.mode === "remote" && target.hostId != null) {
          try {
            const stat = await invoke<{ size: number; mtime: number }>("sftp_stat", {
              hostId: target.hostId,
              path: target.path,
            });
            if (my !== seqRef.current) return;
            cacheId = previewCacheKey(target.hostId, target.path, stat.size, stat.mtime, "image");
            cachedSize = stat.size;
            cachedBytes = await previewCacheGet(cacheId);
            if (my !== seqRef.current) return;
            if (cachedBytes) setLoadNote("正在解码本地缓存图片…");
          } catch {
            cachedBytes = null;
          }
        }
        let bytes: Uint8Array;
        let size: number;
        if (cachedBytes) {
          bytes = cachedBytes;
          size = cachedSize;
        } else {
          const got = await readAll();
          bytes = got.bytes;
          size = got.size;
          if (target.mode === "remote" && cacheId && bytes.byteLength <= MAX_IMAGE_BYTES) {
            void previewCachePut(cacheId, bytes);
          }
        }
        if (my !== seqRef.current) return;
        const blob = new Blob([bytes as unknown as BlobPart], { type: imageMime(target.name || target.path) });
        const url = URL.createObjectURL(blob);
        createdUrl = url;
        if (my !== seqRef.current) {
          URL.revokeObjectURL(url);
          createdUrl = "";
          return;
        }
        setFileSize(size || bytes.length);
        setLoadNote("正在解码图片…");
        setObjectUrl(url);
      } catch (e: any) {
        if (my !== seqRef.current) return;
        if (String(e?.message ?? e) === "__cancelled__") return;
        setError(String(e?.message ?? e));
        setLoading(false);
      }
    })();

    return () => {
      if (seqRef.current === my) seqRef.current++;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.mode, target.hostId, target.path, target.name]);

  // 面板尺寸变化时，若处于「适应窗口」则重新计算缩放
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (fitRef.current && dimRef.current.w) applyFitRef.current();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 滚轮缩放（以光标位置为中心）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const { w, h } = dimRef.current;
      if (!w || !h) return;
      const oldScale = scaleRef.current;
      const minScale = Math.max(MIN_SCALE, fitScale(w, h, rotRef.current) * 0.25);
      const nextScale = Math.min(
        MAX_SCALE,
        Math.max(minScale, oldScale * Math.exp(-ev.deltaY * 0.0012))
      );
      if (Math.abs(nextScale - oldScale) < 1e-6) return;
      const rect = el.getBoundingClientRect();
      const px = ev.clientX - rect.left - rect.width / 2;
      const py = ev.clientY - rect.top - rect.height / 2;
      const ratio = nextScale / oldScale;
      const cur = offsetRef.current;
      setOffsetValue({
        x: px - (px - cur.x) * ratio,
        y: py - (py - cur.y) * ratio,
      });
      setScaleValue(nextScale);
      fitRef.current = false;
      setFitMode(false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleImgLoad = (ev: SyntheticEvent<HTMLImageElement>) => {
    const img = ev.currentTarget;
    const w = img.naturalWidth || img.width || 600;
    const h = img.naturalHeight || img.height || 400;
    dimRef.current = { w, h };
    setDim({ w, h });
    rotRef.current = 0;
    setRotation(0);
    fitRef.current = true;
    setFitMode(true);
    applyFit(0);
    setLoading(false);
    setError("");
  };

  const handleImgError = () => {
    const ext = imageExt(target.name || target.path);
    setObjectUrl("");
    setLoading(false);
    setError(`无法解码该图片${ext ? `（.${ext}）` : ""}，当前系统可能不支持此格式或文件已损坏`);
  };

  const zoomBy = (factor: number) => {
    if (loading || error) return;
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scaleRef.current * factor));
    setScaleValue(next);
    fitRef.current = false;
    setFitMode(false);
  };

  const actualSize = () => {
    if (loading || error) return;
    setScaleValue(1);
    setOffsetValue({ x: 0, y: 0 });
    fitRef.current = false;
    setFitMode(false);
  };

  const rotate90 = () => {
    if (loading || error) return;
    const next = (rotRef.current + 90) % 360;
    rotRef.current = next;
    setRotation(next);
    if (fitRef.current) {
      applyFit(next);
    } else {
      setOffsetValue({ x: 0, y: 0 });
    }
  };

  const resetAll = () => {
    if (loading || error) return;
    rotRef.current = 0;
    setRotation(0);
    applyFit(0);
  };

  const onPointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0 || loading || error || !dimRef.current.w) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    dragRef.current = {
      id: ev.pointerId,
      x: ev.clientX,
      y: ev.clientY,
      ox: offsetRef.current.x,
      oy: offsetRef.current.y,
    };
    setDragging(true);
    ev.preventDefault();
  };

  const onPointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== ev.pointerId) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 1) {
      fitRef.current = false;
      setFitMode(false);
    }
    setOffsetValue({ x: drag.ox + dx, y: drag.oy + dy });
  };

  const endDrag = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== ev.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      /* 指针已释放 */
    }
  };

  const onDoubleClick = () => {
    if (loading || error) return;
    if (fitRef.current) actualSize();
    else applyFit();
  };

  const formatLabel = imageFormatLabel(target.name || target.path);
  const ready = !loading && !error && !!objectUrl;
  const zoomPct = Math.round(scale * 100);

  return (
    <section className="pc-panel img-panel" aria-label="图片预览">
      <div className="pc-head">
        <div className="pc-title">
          <span className="pc-title-icon" aria-hidden="true">
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.2" y="3.2" width="13.6" height="11.6" rx="1.8" />
              <circle cx="6.3" cy="6.8" r="1.1" />
              <path d="M2.7 12.6l3.8-3.6 2.4 2.2 2.3-2.2 4.1 3.9" />
            </svg>
          </span>
          <span className="pc-name" title={target.path}>{target.name}</span>
          <span className="pc-badge">图片</span>
          <span className="pc-badge subtle">{formatLabel}</span>
        </div>
        <button className="icon-btn" title="关闭图片预览" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="pc-toolbar img-toolbar">
        <button
          className="img-btn icon"
          title="缩小"
          disabled={!ready}
          onClick={() => zoomBy(1 / 1.25)}
        >
          −
        </button>
        <span className="img-zoom" title="当前缩放比例">{zoomPct}%</span>
        <button
          className="img-btn icon"
          title="放大"
          disabled={!ready}
          onClick={() => zoomBy(1.25)}
        >
          +
        </button>
        <button
          className={"img-btn" + (fitMode ? " active" : "")}
          title="适应窗口"
          disabled={!ready}
          onClick={() => applyFit(rotRef.current)}
        >
          适应窗口
        </button>
        <button
          className={"img-btn" + (!fitMode && Math.abs(scale - 1) < 1e-6 ? " active" : "")}
          title="按原始像素 1:1 显示"
          disabled={!ready}
          onClick={actualSize}
        >
          1:1
        </button>
        <button
          className="img-btn"
          title="顺时针旋转 90°"
          disabled={!ready}
          onClick={rotate90}
        >
          旋转 90°
        </button>
        <button
          className="img-btn"
          title="恢复默认缩放、角度与位置"
          disabled={!ready}
          onClick={resetAll}
        >
          重置
        </button>
        <span className="pc-hint">滚轮缩放 · 拖动平移 · 双击切换适应/1:1</span>
      </div>

      <div
        className={"img-stage" + (dragging ? " dragging" : "")}
        ref={stageRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
        onContextMenu={(ev) => ev.preventDefault()}
      >
        {objectUrl && (
          <img
            className="img-img"
            src={objectUrl}
            alt={target.name}
            draggable={false}
            style={{
              width: dim ? `${dim.w}px` : undefined,
              height: dim ? `${dim.h}px` : undefined,
              transform: `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px)) rotate(${rotation}deg) scale(${scale})`,
              opacity: loading ? 0 : 1,
            }}
            onLoad={handleImgLoad}
            onError={handleImgError}
          />
        )}
        {loading && (
          <div className="img-state">
            <strong>{loadNote}</strong>
            <span className="img-state-sub">{SUPPORT_HINT}</span>
          </div>
        )}
        {error && (
          <div className="img-state err">
            <strong>{error}</strong>
            <span className="img-state-sub">{SUPPORT_HINT}</span>
          </div>
        )}
      </div>

      <div className="pc-foot">
        <span className="pc-foot-strong">{formatLabel}</span>
        <span className="pc-foot-sep" />
        <span className="img-foot-dim">
          {dim ? `${dim.w} × ${dim.h}` : "—"}
        </span>
        <span className="pc-foot-sep" />
        <span>{fileSize ? formatSize(fileSize) : "—"}</span>
        <span className="pc-foot-spacer" />
        <span>{ready ? `缩放 ${zoomPct}%` : "—"}</span>
      </div>
    </section>
  );
}