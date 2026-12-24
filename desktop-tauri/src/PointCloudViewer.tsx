import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  buildColors,
  computeCloudStats,
  parsePointCloud,
  parsePcdHeader,
  parsePcdBinaryBlocks,
  MAX_RENDER_POINTS,
  type CloudData,
  type CloudStats,
  type ColorMode,
  type PcdHeader,
} from "./pointcloud";
import { formatSize } from "./FsTypes";
import { previewCacheGet, previewCacheKey, previewCachePut } from "./previewCache";

export interface CloudTarget {
  mode: "local" | "remote";
  hostId?: number;
  path: string;
  name: string;
}

const CLOUD_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_CLOUD_BYTES_CLIENT = 512 * 1024 * 1024;

function rawChunkBytes(resp: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (resp instanceof ArrayBuffer) return new Uint8Array(resp);
  if (ArrayBuffer.isView(resp)) {
    return new Uint8Array(resp.buffer, resp.byteOffset, resp.byteLength);
  }
  return new Uint8Array(resp);
}

interface MeasureInfo {
  a: number;
  b: number;
  dist: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
}

interface CameraState {
  yaw: number;
  pitch: number;
  dist: number;
  target: [number, number, number];
}

const FOV = (45 * Math.PI) / 180;

const MODE_LABELS: Array<{ key: ColorMode; label: string }> = [
  { key: "height", label: "高度" },
  { key: "intensity", label: "强度" },
  { key: "rgb", label: "RGB" },
  { key: "uniform", label: "单色" },
];

function dot(a: number[], b: number[]) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: number[], b: number[]) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(a: number[]) {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function buildCamera(s: CameraState) {
  const cp = Math.cos(s.pitch);
  const sp = Math.sin(s.pitch);
  const dir = [cp * Math.cos(s.yaw), cp * Math.sin(s.yaw), sp];
  const eye = [s.target[0] + dir[0] * s.dist, s.target[1] + dir[1] * s.dist, s.target[2] + dir[2] * s.dist];
  const fwd = [-dir[0], -dir[1], -dir[2]];
  const right = norm(cross(fwd, [0, 0, 1]));
  const up = norm(cross(right, fwd));
  return { eye, fwd, right, up };
}

function projectPoint(
  x: number,
  y: number,
  z: number,
  cam: ReturnType<typeof buildCamera>,
  width: number,
  height: number
) {
  const dx = x - cam.eye[0];
  const dy = y - cam.eye[1];
  const dz = z - cam.eye[2];
  const vz = dx * cam.fwd[0] + dy * cam.fwd[1] + dz * cam.fwd[2];
  if (vz <= 0.0001) return null;
  const vx = dx * cam.right[0] + dy * cam.right[1] + dz * cam.right[2];
  const vy = dx * cam.up[0] + dy * cam.up[1] + dz * cam.up[2];
  const f = 1 / Math.tan(FOV / 2);
  const aspect = width / Math.max(1, height);
  const nx = ((vx * f) / aspect / vz);
  const ny = ((vy * f) / vz);
  return { x: (nx * 0.5 + 0.5) * width, y: (1 - (ny * 0.5 + 0.5)) * height, z: vz };
}

export default function PointCloudViewer({
  target,
  onClose,
  onToast,
}: {
  target: CloudTarget;
  onClose: () => void;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [data, setData] = useState<CloudData | null>(null);
  const [stats, setStats] = useState<CloudStats | null>(null);
  const [colorMode, setColorMode] = useState<ColorMode>("height");
  const [fileSize, setFileSize] = useState(0);
  const [loadNote, setLoadNote] = useState("读取并解析点云…");
  const [picks, setPicks] = useState<[number | null, number | null]>([null, null]);
  const [measure, setMeasure] = useState<MeasureInfo | null>(null);
  const [renderKind, setRenderKind] = useState<"webgl" | "canvas" | "">("");
  const seqRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const cameraRef = useRef<CameraState>({ yaw: 0.82, pitch: 0.42, dist: 3, target: [0, 0, 0] });
  const pickRef = useRef<{ a: number | null; b: number | null }>({ a: null, b: null });
  const drawRef = useRef<() => void>(() => {});

  // 读取并解析（远程大点云优先远端等步长采样，快速、低延迟；关闭/切换可中断）
  useEffect(() => {
    const my = ++seqRef.current;
    let disposed = false;
    let activeCancelId: string | null = null;
    const stopCancel = async (id: string) => {
      try {
        await invoke("transfer_cancel", { transferId: id });
      } catch {
        // 忽略
      }
      try {
        await invoke("cloud_cancel_end", { cancelId: id });
      } catch {
        // 忽略
      }
    };
    setLoading(true);
    setError("");
    setData(null);
    setStats(null);
    setMeasure(null);
    setPicks([null, null]);
    pickRef.current = { a: null, b: null };
    setFileSize(0);
    setLoadNote("正在读取点云…");
    (async () => {
      try {
        let cancelId: string | undefined;
        if (target.mode === "remote") {
          cancelId = `cloud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          await invoke("cloud_cancel_start", { cancelId });
          activeCancelId = cancelId;
          if (disposed || my !== seqRef.current) throw new Error("__cancelled__");
        }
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
                    len: CLOUD_CHUNK_BYTES,
                    cancelId,
                  })
                : await invoke<ArrayBuffer | Uint8Array | number[]>("local_read_chunk_raw", {
                    path: target.path,
                    offset,
                    len: CLOUD_CHUNK_BYTES,
                  });
            if (disposed || my !== seqRef.current) throw new Error("__cancelled__");
            const rawBytes = rawChunkBytes(resp);
            if (rawBytes.byteLength < 8) throw new Error("读取点云分块返回数据异常");
            const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, 8);
            const chunkTotal = dv.getUint32(0, true) + dv.getUint32(4, true) * 4294967296;
            if (!out) {
              total = chunkTotal || 0;
              if (!total) throw new Error("无法获取点云文件大小");
              if (total > MAX_CLOUD_BYTES_CLIENT) {
                throw new Error(
                  `点云文件超过 ${MAX_CLOUD_BYTES_CLIENT / 1024 / 1024} MB，暂不支持预览`
                );
              }
              out = new Uint8Array(total);
            }
            const part = rawBytes.subarray(8);
            if (offset + part.length > out.length) {
              throw new Error("点云文件在读取过程中发生变化，请重试");
            }
            out.set(part, offset);
            offset += part.length;
            if (part.length === 0) break;
            const pct = total > 0 ? Math.min(100, Math.round((offset / total) * 100)) : 0;
            setLoadNote(`正在读取 ${formatSize(total)}（${pct}%）…`);
            if (offset >= total) break;
          }
          if (!out) throw new Error("读取点云文件失败：没有数据");
          return { bytes: out, size: total };
        };

        let cloud: CloudData | null = null;
        let totalSize = 0;
        let remoteStat: { size: number; mtime: number } | null = null;
        if (target.mode === "remote" && target.hostId != null) {
          try {
            remoteStat = await invoke<{ size: number; mtime: number }>("sftp_stat", {
              hostId: target.hostId,
              path: target.path,
            });
          } catch {
            remoteStat = null;
          }
          if (disposed || my !== seqRef.current) return;
          // 小体积点云/图片类预览命中本地有界缓存时直接解析，不再读设备
          if (remoteStat && remoteStat.size > 0 && remoteStat.size <= 64 * 1024 * 1024) {
            const rawKey = previewCacheKey(
              target.hostId,
              target.path,
              remoteStat.size,
              remoteStat.mtime,
              "cloudfull"
            );
            const hit = await previewCacheGet(rawKey);
            if (disposed || my !== seqRef.current) return;
            if (hit && hit.byteLength > 0) {
              try {
                totalSize = hit.byteLength;
                setFileSize(totalSize);
                setLoadNote("正在解析本地缓存点云…");
                await new Promise((r) => setTimeout(r, 0));
                if (disposed || my !== seqRef.current) return;
                cloud = parsePointCloud(target.name || target.path, hit);
              } catch {
                cloud = null;
              }
            }
          }
        }
        // 远程二进制 PCD 大文件：只读文件头，再让远端按与全量解析一致的步长均匀采样回传
        if (target.mode === "remote" && cancelId && !cloud) {
          setLoadNote("正在读取点云文件头…");
          const headResp = await invoke<ArrayBuffer | Uint8Array | number[]>("sftp_read_chunk_raw", {
            hostId: target.hostId ?? 0,
            path: target.path,
            offset: 0,
            len: 65536,
            cancelId,
          });
          if (disposed || my !== seqRef.current) return;
          const rawHead = rawChunkBytes(headResp);
          if (rawHead.byteLength < 8) throw new Error("读取点云分块返回数据异常");
          const hdv = new DataView(rawHead.buffer, rawHead.byteOffset, 8);
          const headTotal = hdv.getUint32(0, true) + hdv.getUint32(4, true) * 4294967296;
          if (headTotal > MAX_CLOUD_BYTES_CLIENT) {
            throw new Error(
              `点云文件超过 ${MAX_CLOUD_BYTES_CLIENT / 1024 / 1024} MB，暂不支持预览`
            );
          }
          let hdr: PcdHeader | null = null;
          try {
            hdr = parsePcdHeader(rawHead.subarray(8));
          } catch {
            hdr = null;
          }
          if (hdr && hdr.dataMode === "binary" && hdr.recordSize > 0 && headTotal > 0) {
            const bodyBytes = Math.max(0, headTotal - hdr.dataLineEnd);
            const maxPoints = Math.min(hdr.points, Math.floor(bodyBytes / hdr.recordSize));
            const stride = Math.max(1, Math.ceil(maxPoints / MAX_RENDER_POINTS));
            const sampledPoints = Math.floor((maxPoints - 1) / stride) + 1;
            const expectedBytes = sampledPoints * hdr.recordSize;
            if (
              maxPoints > MAX_RENDER_POINTS &&
              stride > 1 &&
              headTotal >= 8 * 1024 * 1024 &&
              expectedBytes <= 64 * 1024 * 1024
            ) {
              const sampleKey =
                remoteStat && target.hostId != null
                  ? previewCacheKey(
                      target.hostId,
                      target.path,
                      remoteStat.size,
                      remoteStat.mtime,
                      `cloud:${hdr.recordSize}:${stride}:${maxPoints}`
                    )
                  : "";
              if (sampleKey) {
                setLoadNote("正在读取本地缓存采样结果…");
                const hit = await previewCacheGet(sampleKey);
                if (disposed || my !== seqRef.current) return;
                if (hit && hit.byteLength === expectedBytes) {
                  totalSize = headTotal;
                  setFileSize(headTotal);
                  cloud = parsePcdBinaryBlocks(hdr, [hit], hdr.points);
                }
              }
              if (!cloud) {
                setLoadNote(`正在远端采样读取 ${sampledPoints.toLocaleString()} 点…`);
                try {
                  const sampleResp = await invoke<ArrayBuffer | Uint8Array | number[]>(
                    "sftp_sample_pcd_raw",
                    {
                      hostId: target.hostId ?? 0,
                      path: target.path,
                      dataOffset: hdr.dataLineEnd,
                      recordSize: hdr.recordSize,
                      maxPoints,
                      stride,
                      cancelId,
                    }
                  );
                  if (disposed || my !== seqRef.current) return;
                  const sampleBytes = rawChunkBytes(sampleResp);
                  if (sampleBytes.byteLength === expectedBytes) {
                    totalSize = headTotal;
                    setFileSize(headTotal);
                    if (sampleKey) void previewCachePut(sampleKey, sampleBytes);
                    setLoadNote(`正在解析采样点云（${sampledPoints.toLocaleString()} 点）…`);
                    await new Promise((r) => setTimeout(r, 0));
                    if (disposed || my !== seqRef.current) return;
                    cloud = parsePcdBinaryBlocks(hdr, [sampleBytes], hdr.points);
                  }
                } catch (err: any) {
                  const m = String(err?.message ?? err);
                  if (m === "__cancelled__") throw err;
                  // 远端无 python3 或采样失败：静默回退完整读取
                }
              }
            }
          }
        }

        if (!cloud) {
          const { bytes, size } = await readAll();
          if (disposed || my !== seqRef.current) return;
          totalSize = size || bytes.length;
          setFileSize(totalSize);
          setLoadNote(`正在解析 ${formatSize(totalSize)} 点云…`);
          // 先让加载文案刷新，再执行大文件解析
          await new Promise((r) => setTimeout(r, 0));
          if (disposed || my !== seqRef.current) return;
          cloud = parsePointCloud(target.name || target.path, bytes);
          if (
            target.mode === "remote" &&
            remoteStat &&
            target.hostId != null &&
            bytes.byteLength <= 64 * 1024 * 1024
          ) {
            void previewCachePut(
              previewCacheKey(
                target.hostId,
                target.path,
                remoteStat.size,
                remoteStat.mtime,
                "cloudfull"
              ),
              bytes
            );
          }
        }
        if (disposed || my !== seqRef.current) return;
        const st = computeCloudStats(cloud);
        cameraRef.current = {
          yaw: 0.82,
          pitch: 0.42,
          dist: st.radius * 2.8,
          target: [...st.center] as [number, number, number],
        };
        setFileSize(totalSize);
        setData(cloud);
        setStats(st);
        setColorMode("height");
        setLoading(false);
      } catch (e: any) {
        if (disposed || my !== seqRef.current) return;
        if (String(e?.message ?? e) === "__cancelled__") return;
        const msg = String(e?.message ?? e);
        setError(msg);
        setLoading(false);
      }
    })();
    return () => {
      disposed = true;
      if (activeCancelId) {
        const id = activeCancelId;
        activeCancelId = null;
        void stopCancel(id);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.mode, target.hostId, target.path, target.name]);

  const resetView = () => {
    if (!stats) return;
    cameraRef.current = {
      yaw: 0.82,
      pitch: 0.42,
      dist: stats.radius * 2.8,
      target: [...stats.center] as [number, number, number],
    };
    drawRef.current();
  };

  // 切换文件或解析失败时清掉上一份点云残留画面
  useEffect(() => {
    if (data) return;
    const cv = canvasRef.current;
    const ov = overlayRef.current;
    if (cv) {
      const gl = cv.getContext("webgl") as WebGLRenderingContext | null;
      if (gl) {
        gl.clearColor(0.045, 0.08, 0.075, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.flush();
      } else {
        cv.getContext("2d")?.clearRect(0, 0, cv.width, cv.height);
      }
    }
    if (ov) ov.getContext("2d")?.clearRect(0, 0, ov.width, ov.height);
  }, [data]);

  // 建立渲染器（WebGL 优先，失败回退 Canvas 2D）
  useEffect(() => {
    if (!data || !stats) return;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!stage || !canvas || !overlay) return;
    const colors = buildColors(data, stats, colorMode);

    let gl: WebGLRenderingContext | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;
    let program: WebGLProgram | null = null;
    let posBuf: WebGLBuffer | null = null;
    let colorBuf: WebGLBuffer | null = null;
    let uMvp: WebGLUniformLocation | null = null;
    let uSize: WebGLUniformLocation | null = null;
    let kind: "webgl" | "canvas" = "canvas";

    try {
      gl = canvas.getContext("webgl", { antialias: true, alpha: false }) as WebGLRenderingContext | null;
    } catch {
      gl = null;
    }
    if (gl) {
      const vsSrc = `
        attribute vec3 aPos;
        attribute vec3 aColor;
        uniform mat4 uMvp;
        uniform float uSize;
        varying vec3 vColor;
        void main() {
          vColor = aColor;
          gl_Position = uMvp * vec4(aPos, 1.0);
          gl_PointSize = uSize;
        }`;
      const fsSrc = `
        precision mediump float;
        varying vec3 vColor;
        void main() { gl_FragColor = vec4(vColor, 1.0); }`;
      const compile = (type: number, src: string) => {
        const sh = gl!.createShader(type)!;
        gl!.shaderSource(sh, src);
        gl!.compileShader(sh);
        if (!gl!.getShaderParameter(sh, gl!.COMPILE_STATUS)) {
          throw new Error(gl!.getShaderInfoLog(sh) || "shader compile failed");
        }
        return sh;
      };
      try {
        const vs = compile(gl.VERTEX_SHADER, vsSrc);
        const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
        program = gl.createProgram()!;
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(program) || "program link failed");
        }
        posBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, data.positions, gl.STATIC_DRAW);
        colorBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
        gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
        uMvp = gl.getUniformLocation(program, "uMvp");
        uSize = gl.getUniformLocation(program, "uSize");
        kind = "webgl";
      } catch {
        gl = null;
      }
    }
    if (!gl) {
      ctx2d = canvas.getContext("2d") as CanvasRenderingContext2D | null;
      if (!ctx2d) {
        setError("当前环境既无法初始化 WebGL，也无法初始化 Canvas 2D");
        return;
      }
      kind = "canvas";
    }
    setRenderKind(kind);

    let width = 1;
    let height = 1;
    let dpr = 1;
    const overlayCtx = overlay.getContext("2d");

    const resize = () => {
      const rect = stage.getBoundingClientRect();
      const nextW = Math.max(1, Math.floor(rect.width));
      const nextH = Math.max(1, Math.floor(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      const bw = Math.floor(nextW * nextDpr);
      const bh = Math.floor(nextH * nextDpr);
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      // 尺寸未变时不要重设 width/height，避免清空刚绘制好的 WebGL 缓冲
      if (canvas.width !== bw) canvas.width = bw;
      if (canvas.height !== bh) canvas.height = bh;
      canvas.style.width = width + "px";
      canvas.style.height = height + "px";
      if (overlay.width !== bw) overlay.width = bw;
      if (overlay.height !== bh) overlay.height = bh;
      overlay.style.width = width + "px";
      overlay.style.height = height + "px";
    };
    resize();

    const drawOverlay = (cam: ReturnType<typeof buildCamera>) => {
      if (!overlayCtx) return;
      overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      overlayCtx.clearRect(0, 0, width, height);
      const a = pickRef.current.a;
      const b = pickRef.current.b;
      if (a == null && b == null) return;
      const pts: Array<{ idx: number; x: number; y: number; label: string }> = [];
      for (const [idx, label] of [
        [a, "A"],
        [b, "B"],
      ] as Array<[number | null, string]>) {
        if (idx == null) continue;
        const p = projectPoint(
          data.positions[idx * 3],
          data.positions[idx * 3 + 1],
          data.positions[idx * 3 + 2],
          cam,
          width,
          height
        );
        if (p) pts.push({ idx, x: p.x, y: p.y, label });
      }
      if (pts.length === 2) {
        overlayCtx.strokeStyle = "rgba(255,255,255,0.85)";
        overlayCtx.lineWidth = 1;
        overlayCtx.setLineDash([4, 3]);
        overlayCtx.beginPath();
        overlayCtx.moveTo(pts[0].x, pts[0].y);
        overlayCtx.lineTo(pts[1].x, pts[1].y);
        overlayCtx.stroke();
        overlayCtx.setLineDash([]);
      }
      for (const p of pts) {
        overlayCtx.beginPath();
        overlayCtx.arc(p.x, p.y, 5, 0, Math.PI * 2);
        overlayCtx.fillStyle = "rgba(15,124,110,0.95)";
        overlayCtx.fill();
        overlayCtx.lineWidth = 1.6;
        overlayCtx.strokeStyle = "#ffffff";
        overlayCtx.stroke();
        overlayCtx.font = "600 11px sans-serif";
        overlayCtx.fillStyle = "#ffffff";
        overlayCtx.textAlign = "center";
        overlayCtx.textBaseline = "middle";
        overlayCtx.fillText(p.label, p.x, p.y + 0.5);
        overlayCtx.beginPath();
        overlayCtx.arc(p.x, p.y, 9, 0, Math.PI * 2);
        overlayCtx.strokeStyle = "rgba(255,255,255,0.45)";
        overlayCtx.lineWidth = 1;
        overlayCtx.stroke();
      }
    };

    const draw = () => {
      const cam = buildCamera(cameraRef.current);
      if (kind === "webgl" && gl && program) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0.045, 0.08, 0.075, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        const f = 1 / Math.tan(FOV / 2);
        const aspect = width / Math.max(1, height);
        const near = Math.max(0.0005, cameraRef.current.dist * 0.002);
        const far = Math.max(100, cameraRef.current.dist * 300);
        const view = new Float32Array([
          cam.right[0], cam.up[0], -cam.fwd[0], 0,
          cam.right[1], cam.up[1], -cam.fwd[1], 0,
          cam.right[2], cam.up[2], -cam.fwd[2], 0,
          -dot(cam.eye, cam.right), -dot(cam.eye, cam.up), dot(cam.eye, cam.fwd), 1,
        ]);
        const proj = new Float32Array([
          f / aspect, 0, 0, 0,
          0, f, 0, 0,
          0, 0, (far + near) / (near - far), -1,
          0, 0, (2 * far * near) / (near - far), 0,
        ]);
        const mvp = mat4Mul(proj, view);
        gl.useProgram(program);
        gl.uniformMatrix4fv(uMvp, false, mvp);
        gl.uniform1f(uSize, Math.max(1.5, 2.4 * dpr));
        const aPos = gl.getAttribLocation(program, "aPos");
        const aColor = gl.getAttribLocation(program, "aColor");
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
        gl.enableVertexAttribArray(aColor);
        gl.vertexAttribPointer(aColor, 3, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.POINTS, 0, data.count);
        gl.flush();
      } else if (ctx2d) {
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx2d.fillStyle = "#0b1514";
        ctx2d.fillRect(0, 0, width, height);
        const max2d = 26000;
        const step = Math.max(1, Math.ceil(data.count / max2d));
        const cache = new Map<number, string>();
        for (let i = 0; i < data.count; i += step) {
          const p = projectPoint(
            data.positions[i * 3],
            data.positions[i * 3 + 1],
            data.positions[i * 3 + 2],
            cam,
            width,
            height
          );
          if (!p) continue;
          const r = Math.round(colors[i * 3] * 255);
          const g = Math.round(colors[i * 3 + 1] * 255);
          const b = Math.round(colors[i * 3 + 2] * 255);
          const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
          let css = cache.get(key);
          if (!css) {
            css = `rgb(${r},${g},${b})`;
            cache.set(key, css);
          }
          ctx2d.fillStyle = css;
          ctx2d.fillRect(p.x, p.y, 1.8, 1.8);
        }
      }
      drawOverlay(cam);
    };
    drawRef.current = draw;
    draw();
    // WebKitGTK 在 software compositing 下，首帧 WebGL 绘制可能不会立即上屏；
    // 等布局稳定后下一帧再重绘一次（此时尺寸未变，不会再清空缓冲）。
    let firstRaf = window.requestAnimationFrame(() => {
      resize();
      draw();
    });
    const settleTimer = window.setTimeout(() => {
      resize();
      draw();
    }, 60);

    // 交互
    let dragging = false;
    let panning = false;
    let moved = 0;
    let lastX = 0;
    let lastY = 0;

    const pickAt = (clientX: number, clientY: number) => {
      const rect = stage.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const cam = buildCamera(cameraRef.current);
      let best = -1;
      let bestD = 14 * 14;
      const maxScan = data.count;
      for (let i = 0; i < maxScan; i++) {
        const p = projectPoint(
          data.positions[i * 3],
          data.positions[i * 3 + 1],
          data.positions[i * 3 + 2],
          cam,
          width,
          height
        );
        if (!p) continue;
        const dx = p.x - px;
        const dy = p.y - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD) {
          bestD = d2;
          best = i;
        }
      }
      if (best < 0) {
        onToast("没点到点云，请放大后靠近点位再试", false);
        return;
      }
      const cur = pickRef.current;
      if (cur.a == null || (cur.a != null && cur.b != null)) {
        cur.a = best;
        cur.b = null;
        pickRef.current = cur;
        setPicks([best, null]);
        setMeasure(null);
      } else {
        cur.b = best;
        pickRef.current = cur;
        setPicks([cur.a, best]);
        const ax = data.positions[cur.a * 3];
        const ay = data.positions[cur.a * 3 + 1];
        const az = data.positions[cur.a * 3 + 2];
        const bx = data.positions[best * 3];
        const by = data.positions[best * 3 + 1];
        const bz = data.positions[best * 3 + 2];
        setMeasure({
          a: cur.a,
          b: best,
          dist: Math.hypot(bx - ax, by - ay, bz - az),
          ax, ay, az, bx, by, bz,
        });
      }
      draw();
    };

    const clearPicks = () => {
      pickRef.current = { a: null, b: null };
      setPicks([null, null]);
      setMeasure(null);
      draw();
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button === 1) {
        // 中键单击直接取消当前选点/测距
        ev.preventDefault();
        clearPicks();
        return;
      }
      if (ev.button !== 0 && ev.button !== 2) return;
      dragging = true;
      panning = ev.button === 2 || ev.shiftKey;
      moved = 0;
      lastX = ev.clientX;
      lastY = ev.clientY;
      try {
        stage.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      ev.preventDefault();
    };
    const onPointerMove = (ev: PointerEvent) => {
      if (!dragging) return;
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      const camState = cameraRef.current;
      if (panning) {
        const cam = buildCamera(camState);
        const scale = (2 * Math.tan(FOV / 2) * camState.dist) / Math.max(1, height);
        camState.target[0] += (-cam.right[0] * dx + cam.up[0] * dy) * scale;
        camState.target[1] += (-cam.right[1] * dx + cam.up[1] * dy) * scale;
        camState.target[2] += (-cam.right[2] * dx + cam.up[2] * dy) * scale;
      } else {
        camState.yaw -= dx * 0.008;
        camState.pitch = Math.max(-1.5, Math.min(1.5, camState.pitch + dy * 0.008));
      }
      draw();
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      try {
        stage.releasePointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      if (ev.type === "pointercancel") return;
      if (moved < 4 && ev.button === 0 && !ev.shiftKey) {
        pickAt(ev.clientX, ev.clientY);
      } else if (moved < 4 && ev.button !== 0) {
        // 右键等非左键单击：取消已选点位与测距结果
        clearPicks();
      }
    };
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const camState = cameraRef.current;
      camState.dist = Math.max(
        stats.radius * 0.03,
        Math.min(stats.radius * 40, camState.dist * Math.exp(ev.deltaY * 0.0012))
      );
      draw();
    };
    const onDblClick = (ev: MouseEvent) => {
      ev.preventDefault();
      resetView();
    };
    const onContextMenu = (ev: MouseEvent) => ev.preventDefault();

    stage.addEventListener("pointerdown", onPointerDown);
    stage.addEventListener("pointermove", onPointerMove);
    stage.addEventListener("pointerup", onPointerUp);
    stage.addEventListener("pointercancel", onPointerUp);
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("dblclick", onDblClick);
    stage.addEventListener("contextmenu", onContextMenu);
    const ro = new ResizeObserver(() => {
      resize();
      draw();
    });
    ro.observe(stage);

    return () => {
      stage.removeEventListener("pointerdown", onPointerDown);
      stage.removeEventListener("pointermove", onPointerMove);
      stage.removeEventListener("pointerup", onPointerUp);
      stage.removeEventListener("pointercancel", onPointerUp);
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("dblclick", onDblClick);
      stage.removeEventListener("contextmenu", onContextMenu);
      ro.disconnect();
      window.cancelAnimationFrame(firstRaf);
      window.clearTimeout(settleTimer);
      if (gl) {
        if (posBuf) gl.deleteBuffer(posBuf);
        if (colorBuf) gl.deleteBuffer(colorBuf);
        if (program) gl.deleteProgram(program);
      }
      drawRef.current = () => {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, stats, colorMode]);

  const activeModeLabel = MODE_LABELS.find((m) => m.key === colorMode)?.label ?? colorMode;

  return (
    <section className="pc-panel" aria-label="3D 点云预览">
      <div className="pc-head">
        <div className="pc-title">
          <span className="pc-title-icon" aria-hidden="true">
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="9" cy="9" r="2.2" />
              <ellipse cx="9" cy="9" rx="7" ry="3" />
              <ellipse cx="9" cy="9" rx="3" ry="7" />
            </svg>
          </span>
          <span className="pc-name" title={target.path}>{target.name}</span>
          <span className="pc-badge">{target.mode === "remote" ? "远程" : "本地"}</span>
          {data && <span className="pc-badge subtle">{data.format}</span>}
        </div>
        <button className="icon-btn" title="关闭点云预览" onClick={onClose}>
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
            <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
          </svg>
        </button>
      </div>

      <div className="pc-toolbar">
        <div className="pc-modes" role="group" aria-label="着色模式">
          {MODE_LABELS.map((m) => {
            const disabled =
              (m.key === "rgb" && !data?.hasRgb) || (m.key === "intensity" && !data?.hasIntensity);
            return (
              <button
                key={m.key}
                className={"pc-mode" + (colorMode === m.key ? " active" : "")}
                disabled={disabled || !data}
                title={
                  disabled
                    ? m.key === "rgb"
                      ? "文件不含 RGB 颜色字段"
                      : "文件不含强度字段"
                    : `切换为${m.label}着色`
                }
                onClick={() => setColorMode(m.key)}
              >
                {m.label}
              </button>
            );
          })}
        </div>
        <button className="btn-mini" onClick={resetView} disabled={!stats} title="重置视角（双击画布也可重置）">
          重置视角
        </button>
        <span className="pc-hint">左键单击选点测距 · 拖动旋转 · 右键/Shift 平移 · 右键/中键单击取消选点 · 滚轮缩放</span>
      </div>

      <div className="pc-stage" ref={stageRef}>
        {loading && <div className="pc-state">{loadNote}</div>}
        {!loading && error && (
          <div className="pc-state err">
            <div>{error}</div>
            <button className="btn-ghost" onClick={onClose}>关闭</button>
          </div>
        )}
        <canvas ref={canvasRef} className="pc-canvas" />
        <canvas ref={overlayRef} className="pc-overlay" />
        {!loading && !error && measure && (
          <div className="pc-measure">
            <b>测距</b>
            <span className="pc-measure-val">{measure.dist.toFixed(4)}</span>
            <span className="pc-measure-unit">（坐标单位）</span>
            <span className="pc-measure-coords">
              A({measure.ax.toFixed(2)}, {measure.ay.toFixed(2)}, {measure.az.toFixed(2)}) · B(
              {measure.bx.toFixed(2)}, {measure.by.toFixed(2)}, {measure.bz.toFixed(2)})
            </span>
          </div>
        )}
        {!loading && !error && !measure && (
          <div className="pc-pick-tip">
            {picks[0] != null ? "已选 A 点，再点一个点完成测距（右键/中键单击取消）" : "左键单击点云上的点位开始测距"}
          </div>
        )}
      </div>

      <div className="pc-foot">
        <span>
          {data
            ? `${data.totalCount.toLocaleString()} 点${
                data.count < data.totalCount ? `（渲染抽样 ${data.count.toLocaleString()}）` : ""
              }`
            : "—"}
        </span>
        <span className="pc-foot-sep" />
        <span>{formatSize(fileSize || 0)}</span>
        <span className="pc-foot-sep" />
        <span>{activeModeLabel}着色</span>
        <span className="pc-foot-sep" />
        <span>{renderKind === "webgl" ? "WebGL" : renderKind === "canvas" ? "Canvas 2D" : "—"}</span>
        {measure && (
          <>
            <span className="pc-foot-spacer" />
            <span className="pc-foot-strong">距离 {measure.dist.toFixed(4)}</span>
          </>
        )}
      </div>
    </section>
  );
}