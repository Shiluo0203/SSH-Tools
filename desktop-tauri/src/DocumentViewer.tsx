import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { PDFDocumentProxy } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { WorkBook, WorkSheet } from "xlsx";
import { formatSize } from "./FsTypes";
import { previewCacheGet, previewCacheKey, previewCachePut } from "./previewCache";
import {
  DOCUMENT_SUPPORT_HINT,
  documentFormatLabel,
  documentKind,
  type DocumentKind,
} from "./document";

type XlsxModule = typeof import("xlsx");

interface PptxPreviewer {
  slideCount: number;
  preview: (file: ArrayBuffer) => Promise<unknown>;
  destroy: () => void;
}

export interface DocumentTarget {
  mode: "local" | "remote";
  hostId?: number;
  path: string;
  name: string;
}

const DOC_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_DOC_BYTES = 128 * 1024 * 1024;
const MAX_CACHED_DOC_BYTES = 64 * 1024 * 1024;
const MIN_PDF_SCALE = 0.2;
const MAX_PDF_SCALE = 5;

interface SheetView {
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncated: boolean;
}

function rawChunkBytes(resp: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (resp instanceof ArrayBuffer) return new Uint8Array(resp);
  if (ArrayBuffer.isView(resp)) {
    return new Uint8Array(resp.buffer, resp.byteOffset, resp.byteLength);
  }
  return new Uint8Array(resp);
}

async function readDocumentBytes(
  target: DocumentTarget,
  onProgress: (loaded: number, total: number) => void
): Promise<{ bytes: Uint8Array; size: number; cached: boolean }> {
  let cacheId = "";
  let stat: { size: number; mtime: number } | null = null;
  if (target.mode === "remote" && target.hostId != null) {
    try {
      stat = await invoke<{ size: number; mtime: number }>("sftp_stat", {
        hostId: target.hostId,
        path: target.path,
      });
    } catch {
      stat = null;
    }
    if (stat) {
      if (stat.size > MAX_DOC_BYTES) {
        throw new Error(
          `文档大小 ${formatSize(stat.size)} 超过 ${MAX_DOC_BYTES / 1024 / 1024} MB，暂不支持在线预览`
        );
      }
      cacheId = previewCacheKey(target.hostId, target.path, stat.size, stat.mtime, "doc");
      const cached = await previewCacheGet(cacheId);
      if (cached) return { bytes: cached, size: stat.size, cached: true };
    }
  }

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
            len: DOC_CHUNK_BYTES,
          })
        : await invoke<ArrayBuffer | Uint8Array | number[]>("local_read_chunk_raw", {
            path: target.path,
            offset,
            len: DOC_CHUNK_BYTES,
          });
    const raw = rawChunkBytes(resp);
    if (raw.byteLength < 8) throw new Error("读取文档分块返回数据异常");
    const dv = new DataView(raw.buffer, raw.byteOffset, 8);
    const chunkTotal = dv.getUint32(0, true) + dv.getUint32(4, true) * 4294967296;
    if (!out) {
      total = chunkTotal || 0;
      if (!total) throw new Error("无法获取文档文件大小");
      if (total > MAX_DOC_BYTES) {
        throw new Error(
          `文档大小 ${formatSize(total)} 超过 ${MAX_DOC_BYTES / 1024 / 1024} MB，暂不支持在线预览`
        );
      }
      out = new Uint8Array(total);
    }
    const part = raw.subarray(8);
    if (offset + part.length > out.length) {
      throw new Error("文档在读取过程中发生变化，请重试");
    }
    out.set(part, offset);
    offset += part.length;
    onProgress(offset, total);
    if (part.length === 0) {
      if (offset < total) throw new Error("文档读取不完整，请重试");
      break;
    }
    if (offset >= total) break;
  }
  if (!out) throw new Error("读取文档失败：没有数据");
  if (target.mode === "remote" && cacheId && out.byteLength <= MAX_CACHED_DOC_BYTES) {
    void previewCachePut(cacheId, out.slice());
  }
  return { bytes: out, size: total, cached: false };
}

function buildSheetView(XLSX: XlsxModule, ws: WorkSheet): SheetView {
  const raw = XLSX.utils.sheet_to_json(ws, {
    header: 1,
    raw: false,
    defval: "",
    blankrows: false,
  }) as unknown[][];
  const totalRows = raw.length;
  let totalCols = 0;
  for (const row of raw) {
    if (Array.isArray(row) && row.length > totalCols) totalCols = row.length;
  }
  const maxRows = 3000;
  const maxCols = 80;
  const rowLimit = Math.min(totalRows, maxRows);
  const colLimit = Math.min(totalCols, maxCols);
  const rows: string[][] = [];
  for (let r = 0; r < rowLimit; r++) {
    const src = raw[r] || [];
    const line: string[] = [];
    for (let c = 0; c < colLimit; c++) {
      const v = src[c];
      line.push(v == null ? "" : String(v));
    }
    rows.push(line);
  }
  return {
    rows,
    totalRows,
    totalCols,
    truncated: totalRows > maxRows || totalCols > maxCols,
  };
}

export default function DocumentViewer({
  target,
  onClose,
}: {
  target: DocumentTarget;
  onClose: () => void;
}) {
  const kind: DocumentKind = documentKind(target.name || target.path);
  const formatLabel = documentFormatLabel(target.name || target.path);

  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadNote, setLoadNote] = useState("正在读取文档…");
  const [error, setError] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [fromCache, setFromCache] = useState(false);

  // PDF 状态
  const [pdfPages, setPdfPages] = useState(0);
  const [pageNum, setPageNum] = useState(1);
  const [pdfFit, setPdfFit] = useState(true);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [pdfScale, setPdfScale] = useState(1);
  const [pdfRendering, setPdfRendering] = useState(false);

  // Excel 状态
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [sheetView, setSheetView] = useState<SheetView | null>(null);

  // PPT 状态
  const [slideCount, setSlideCount] = useState(0);

  // 容器尺寸（PDF 适应窗口用）
  const [stageBox, setStageBox] = useState({ w: 0, h: 0 });

  const seqRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const docxHostRef = useRef<HTMLDivElement>(null);
  const pptxHostRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const pptxRef = useRef<PptxPreviewer | null>(null);
  const pptxBytesRef = useRef<Uint8Array | null>(null);
  const pptxWidthRef = useRef(0);
  const workbookRef = useRef<WorkBook | null>(null);
  const xlsxModRef = useRef<XlsxModule | null>(null);

  // 读取并解析文档
  useEffect(() => {
    const my = ++seqRef.current;
    const cleanupViewers = () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          /* ignore */
        }
        renderTaskRef.current = null;
      }
      if (pdfDocRef.current) {
        void pdfDocRef.current.destroy().catch(() => {});
        pdfDocRef.current = null;
      }
      if (pptxRef.current) {
        try {
          pptxRef.current.destroy();
        } catch {
          /* ignore */
        }
        pptxRef.current = null;
      }
      pptxBytesRef.current = null;
      pptxWidthRef.current = 0;
      if (docxHostRef.current) docxHostRef.current.innerHTML = "";
      if (pptxHostRef.current) pptxHostRef.current.innerHTML = "";
      workbookRef.current = null;
      xlsxModRef.current = null;
    };
    cleanupViewers();

    setPhase("loading");
    setError("");
    setLoadNote("正在读取文档…");
    setFileSize(0);
    setFromCache(false);
    setPdfPages(0);
    setPageNum(1);
    setPdfFit(true);
    setPdfZoom(1);
    setPdfScale(1);
    setPdfRendering(false);
    setSheetNames([]);
    setActiveSheet(0);
    setSheetView(null);
    setSlideCount(0);

    const k = documentKind(target.name || target.path);
    if (!k) {
      setError("不支持的文档格式");
      setPhase("error");
      return;
    }
    if (k === "doc") {
      setError("旧版 .doc 为二进制格式，暂不支持直接预览，请在 Word / WPS 中另存为 .docx 后重试");
      setPhase("error");
      return;
    }

    (async () => {
      try {
        const got = await readDocumentBytes(target, (loaded, total) => {
          if (my !== seqRef.current) return;
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          setLoadNote(`正在读取文档 ${formatSize(total)}（${pct}%）…`);
        });
        if (my !== seqRef.current) return;
        setFileSize(got.size || got.bytes.byteLength);
        setFromCache(got.cached);

        if (k === "pdf") {
          setLoadNote("正在解析 PDF…");
          const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
          if (my !== seqRef.current) return;
          pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
          const task = pdfjsLib.getDocument({ data: got.bytes });
          const doc = await task.promise;
          if (my !== seqRef.current) {
            void doc.destroy().catch(() => {});
            return;
          }
          pdfDocRef.current = doc;
          setPdfPages(doc.numPages || 1);
          setPageNum(1);
          setPdfFit(true);
          setPdfZoom(1);
          setPhase("ready");
        } else if (k === "docx") {
          setLoadNote("正在排版 Word 文档…");
          const host = docxHostRef.current;
          if (!host) throw new Error("文档预览容器尚未准备好");
          host.innerHTML = "";
          const { renderAsync } = await import("docx-preview");
          if (my !== seqRef.current) return;
          const buf = got.bytes.buffer.slice(
            got.bytes.byteOffset,
            got.bytes.byteOffset + got.bytes.byteLength
          ) as ArrayBuffer;
          await renderAsync(buf, host, host, {
            className: "docx",
            inWrapper: true,
            ignoreWidth: false,
            ignoreHeight: false,
            ignoreFonts: false,
            breakPages: true,
            experimental: false,
            useBase64URL: true,
            renderHeaders: true,
            renderFooters: true,
            renderFootnotes: true,
            renderEndnotes: true,
          });
          if (my !== seqRef.current) {
            host.innerHTML = "";
            return;
          }
          setPhase("ready");
        } else if (k === "xlsx") {
          setLoadNote("正在解析工作簿…");
          const XLSX = await import("xlsx");
          if (my !== seqRef.current) return;
          const wb = XLSX.read(got.bytes, { type: "array" });
          const names = wb.SheetNames || [];
          if (!names.length) throw new Error("工作簿中没有可显示的工作表");
          workbookRef.current = wb;
          xlsxModRef.current = XLSX;
          setSheetNames(names);
          setActiveSheet(0);
          setPhase("ready");
        } else if (k === "pptx") {
          setLoadNote("正在排版演示文稿…");
          const host = pptxHostRef.current;
          if (!host) throw new Error("文档预览容器尚未准备好");
          host.innerHTML = "";
          const { init } = await import("pptx-preview");
          if (my !== seqRef.current) return;
          const stageWidth = Math.max(300, Math.floor((stageRef.current?.clientWidth || 640) - 36));
          const previewer = init(host, { width: stageWidth, height: 0, mode: "list" }) as PptxPreviewer;
          pptxRef.current = previewer;
          pptxWidthRef.current = stageWidth;
          pptxBytesRef.current = got.bytes.slice();
          const buf = got.bytes.buffer.slice(
            got.bytes.byteOffset,
            got.bytes.byteOffset + got.bytes.byteLength
          ) as ArrayBuffer;
          await previewer.preview(buf);
          if (my !== seqRef.current) {
            try {
              previewer.destroy();
            } catch {
              /* ignore */
            }
            return;
          }
          setSlideCount(previewer.slideCount || 0);
          setPhase("ready");
        }
      } catch (e: any) {
        if (my !== seqRef.current) return;
        setError(String(e?.message ?? e));
        setPhase("error");
      }
    })();

    return () => {
      if (seqRef.current === my) seqRef.current++;
      cleanupViewers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.mode, target.hostId, target.path, target.name]);

  // 监听预览区尺寸
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setStageBox((prev) =>
        Math.abs(prev.w - rect.width) > 2 || Math.abs(prev.h - rect.height) > 2
          ? { w: rect.width, h: rect.height }
          : prev
      );
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    } else {
      window.addEventListener("resize", measure);
    }
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // PPTX 内容按固定宽度排版：面板拖拽/窗口尺寸变化后，防抖按新宽度重新排版
  useEffect(() => {
    if (phase !== "ready" || kind !== "pptx") return;
    const bytes = pptxBytesRef.current;
    if (!bytes) return;
    const width = Math.max(
      300,
      Math.floor((stageBox.w || stageRef.current?.clientWidth || 640) - 36)
    );
    if (Math.abs(width - pptxWidthRef.current) < 24) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const host = pptxHostRef.current;
      if (!host) return;
      try {
        pptxRef.current?.destroy();
      } catch {
        /* ignore */
      }
      pptxRef.current = null;
      host.innerHTML = "";
      try {
        const { init } = await import("pptx-preview");
        if (cancelled) return;
        const previewer = init(host, { width, height: 0, mode: "list" }) as PptxPreviewer;
        pptxRef.current = previewer;
        pptxWidthRef.current = width;
        const copy = bytes.slice();
        const buf = copy.buffer.slice(
          copy.byteOffset,
          copy.byteOffset + copy.byteLength
        ) as ArrayBuffer;
        await previewer.preview(buf);
        if (cancelled) {
          try {
            previewer.destroy();
          } catch {
            /* ignore */
          }
          return;
        }
        setSlideCount(previewer.slideCount || 0);
      } catch (e: any) {
        if (!cancelled) setLoadNote(`演示文稿重排失败：${String(e?.message ?? e)}`);
      }
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [stageBox.w, phase, kind]);

  // 切换工作表时生成表格视图
  useEffect(() => {
    if (phase !== "ready" || kind !== "xlsx") return;
    const wb = workbookRef.current;
    const XLSX = xlsxModRef.current;
    if (!wb || !XLSX) return;
    const name = sheetNames[activeSheet];
    const ws = name ? wb.Sheets[name] : null;
    if (!ws) {
      setSheetView(null);
      return;
    }
    try {
      setSheetView(buildSheetView(XLSX, ws));
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
  }, [phase, kind, activeSheet, sheetNames]);

  // 渲染当前 PDF 页
  useEffect(() => {
    if (phase !== "ready" || kind !== "pdf") return;
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas) return;
    let cancelled = false;
    setPdfRendering(true);

    (async () => {
      try {
        const page = await doc.getPage(pageNum);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const sw = Math.max(220, (stageBox.w || 680) - 44);
        const sh = Math.max(180, (stageBox.h || 520) - 44);
        const rawScale = pdfFit
          ? Math.min(sw / base.width, sh / base.height)
          : pdfZoom;
        const scale = Math.max(MIN_PDF_SCALE, Math.min(MAX_PDF_SCALE, rawScale));
        const viewport = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`;
        canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("当前环境不支持 Canvas 渲染");
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {
            /* ignore */
          }
        }
        const task = page.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled) return;
        setPdfScale(scale);
        setPdfRendering(false);
      } catch (e: any) {
        if (cancelled) return;
        const name = String(e?.name || "");
        if (name === "RenderingCancelledException") return;
        setError(String(e?.message ?? e));
        setPdfRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          /* ignore */
        }
        renderTaskRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, kind, pageNum, pdfFit, pdfZoom, pdfPages, stageBox.w, stageBox.h]);

  const jumpPage = (n: number) => {
    if (phase !== "ready" || pdfPages <= 0) return;
    const next = Math.min(Math.max(1, Math.round(n)), pdfPages);
    if (next !== pageNum) setPageNum(next);
  };

  const zoomPdf = (factor: number) => {
    if (phase !== "ready" || kind !== "pdf") return;
    const cur = pdfFit ? pdfScale : pdfZoom;
    const next = Math.max(MIN_PDF_SCALE, Math.min(MAX_PDF_SCALE, cur * factor));
    setPdfFit(false);
    setPdfZoom(next);
  };

  const fitPdf = () => {
    if (phase !== "ready" || kind !== "pdf") return;
    setPdfFit(true);
  };

  const actualPdf = () => {
    if (phase !== "ready" || kind !== "pdf") return;
    setPdfFit(false);
    setPdfZoom(1);
  };

  const ready = phase === "ready";
  const zoomPct = Math.round((pdfFit ? pdfScale : pdfZoom) * 100);

  return (
    <section className="pc-panel doc-panel" aria-label="文档预览">
      <div className="pc-head">
        <div className="pc-title">
          <span className="pc-title-icon" aria-hidden="true">
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4.2 2.4h6.1l3.5 3.5v9.7H4.2z" />
              <path d="M10.3 2.4v3.5h3.5" />
              <path d="M6.4 9h5.2M6.4 11.4h5.2M6.4 13.4h3.2" />
            </svg>
          </span>
          <span className="pc-name" title={target.path}>{target.name}</span>
          <span className="pc-badge">文档</span>
          <span className="pc-badge subtle">{formatLabel}</span>
        </div>
        <button className="icon-btn" title="关闭文档预览" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="pc-toolbar doc-toolbar">
        {kind === "pdf" && (
          <>
            <button
              className="img-btn icon"
              title="上一页"
              disabled={!ready || pageNum <= 1}
              onClick={() => jumpPage(pageNum - 1)}
            >
              ‹
            </button>
            <span className="doc-page-nav">
              <input
                className="doc-page-input"
                type="number"
                min={1}
                max={Math.max(1, pdfPages)}
                value={pageNum}
                disabled={!ready || pdfPages <= 1}
                aria-label="页码"
                onChange={(e) => jumpPage(Number(e.target.value))}
              />
              <span>/ {pdfPages || "—"}</span>
            </span>
            <button
              className="img-btn icon"
              title="下一页"
              disabled={!ready || pageNum >= pdfPages}
              onClick={() => jumpPage(pageNum + 1)}
            >
              ›
            </button>
            <span className="doc-toolbar-sep" />
            <button
              className="img-btn icon"
              title="缩小"
              disabled={!ready}
              onClick={() => zoomPdf(1 / 1.2)}
            >
              −
            </button>
            <span className="img-zoom" title="当前缩放比例">{ready ? `${zoomPct}%` : "—"}</span>
            <button
              className="img-btn icon"
              title="放大"
              disabled={!ready}
              onClick={() => zoomPdf(1.2)}
            >
              +
            </button>
            <button
              className={"img-btn" + (pdfFit ? " active" : "")}
              title="适应窗口"
              disabled={!ready}
              onClick={fitPdf}
            >
              适应窗口
            </button>
            <button
              className={"img-btn" + (!pdfFit && Math.abs(pdfZoom - 1) < 1e-6 ? " active" : "")}
              title="按 100% 比例显示"
              disabled={!ready}
              onClick={actualPdf}
            >
              100%
            </button>
            <span className="pc-hint">{pdfRendering ? "正在渲染…" : "双击画布切换适应 / 100%"}</span>
          </>
        )}
        {kind === "docx" && (
          <span className="pc-hint">只读排版预览 · 保留分页与样式</span>
        )}
        {kind === "xlsx" && (
          <>
            {sheetNames.length > 0 && (
              <div className="doc-sheet-tabs" role="tablist" aria-label="工作表">
                {sheetNames.map((name, idx) => (
                  <button
                    key={name + ":" + idx}
                    className={"doc-sheet-tab" + (idx === activeSheet ? " active" : "")}
                    role="tab"
                    aria-selected={idx === activeSheet}
                    onClick={() => setActiveSheet(idx)}
                    title={name}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
            {sheetView?.truncated && (
              <span className="pc-hint">
                仅显示前 {sheetView.rows.length} 行 / {sheetView.rows[0]?.length || 0} 列（共 {sheetView.totalRows} 行 × {sheetView.totalCols} 列）
              </span>
            )}
            {sheetNames.length === 0 && <span className="pc-hint">解析工作簿中…</span>}
          </>
        )}
        {kind === "pptx" && (
          <span className="pc-hint">逐页预览 · 上下滚动查看</span>
        )}
        {!kind && <span className="pc-hint">不支持的文档格式</span>}
      </div>

      <div className={`doc-stage doc-${kind || "unknown"}`} ref={stageRef}>
        {kind === "pdf" && (
          <canvas
            ref={canvasRef}
            className="doc-pdf-canvas"
            style={{ display: ready ? "block" : "none" }}
            onDoubleClick={() => {
              if (pdfFit) actualPdf();
              else fitPdf();
            }}
          />
        )}
        {kind === "docx" && <div className="doc-docx-host" ref={docxHostRef} />}
        {kind === "xlsx" && ready && sheetView && (
          <div className="doc-sheet-wrap">
            <table className="doc-sheet-table">
              <tbody>
                {sheetView.rows.map((row, r) => (
                  <tr key={r} className={r === 0 ? "doc-sheet-row-head" : undefined}>
                    <td className="doc-sheet-rownum">{r + 1}</td>
                    {row.map((cell, c) => (
                      <td key={c} title={cell}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {sheetView.rows.length === 0 && <div className="doc-empty-sheet">当前工作表为空</div>}
          </div>
        )}
        {kind === "pptx" && <div className="doc-pptx-host" ref={pptxHostRef} />}

        {phase === "loading" && (
          <div className="img-state">
            <strong>{loadNote}</strong>
            <span className="img-state-sub">{DOCUMENT_SUPPORT_HINT}</span>
          </div>
        )}
        {phase === "error" && (
          <div className="img-state err">
            <strong>{error}</strong>
            <span className="img-state-sub">{DOCUMENT_SUPPORT_HINT}</span>
          </div>
        )}
      </div>

      <div className="pc-foot">
        <span className="pc-foot-strong">{formatLabel}</span>
        <span className="pc-foot-sep" />
        <span>
          {kind === "pdf" && ready
            ? `共 ${pdfPages} 页 · 第 ${pageNum} 页`
            : kind === "xlsx" && sheetView
              ? `${sheetView.totalRows} 行 × ${sheetView.totalCols} 列`
              : kind === "pptx" && ready
                ? `${slideCount || "—"} 页幻灯片`
                : kind === "docx" && ready
                  ? "排版预览"
                  : "—"}
        </span>
        <span className="pc-foot-sep" />
        <span>{fileSize ? formatSize(fileSize) : "—"}</span>
        <span className="pc-foot-spacer" />
        <span>{fromCache ? "本地缓存" : target.mode === "remote" ? "远程读取" : "本地文件"}</span>
        <span className="pc-foot-sep" />
        <span>
          {kind === "pdf" && ready
            ? pdfRendering
              ? "渲染中…"
              : `缩放 ${zoomPct}%`
            : ready
              ? "已加载"
              : phase === "error"
                ? "无法预览"
                : "解析中…"}
        </span>
      </div>
    </section>
  );
}