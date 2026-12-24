/**
 * 轻量点云解析：支持 .pcd / .ply / .xyz / .xyzi / .pts
 * 不依赖第三方 3D 库，供 PointCloudViewer 渲染与测距使用。
 */

export type ColorMode = "height" | "intensity" | "rgb" | "uniform";

export interface CloudData {
  positions: Float32Array;
  rgb?: Uint8Array; // 0..255, length = count * 3
  intensity?: Float32Array;
  count: number;
  totalCount: number;
  format: string;
  hasRgb: boolean;
  hasIntensity: boolean;
}

export interface CloudStats {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  radius: number;
  minIntensity: number;
  maxIntensity: number;
}

export const MAX_RENDER_POINTS = 300_000;

export function isPointCloudPath(path: string): boolean {
  return /\.(pcd|ply|xyz|xyzi|pts)$/i.test(path.trim());
}

function extOf(name: string): string {
  const clean = name.split(/[?#]/)[0].replace(/\\/g, "/");
  const base = clean.split("/").pop() || clean;
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : "";
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function normalizeRgb(r: number, g: number, b: number): [number, number, number] {
  if (r <= 1 && g <= 1 && b <= 1 && (r !== 0 || g !== 0 || b !== 0)) {
    return [clampByte(r * 255), clampByte(g * 255), clampByte(b * 255)];
  }
  return [clampByte(r), clampByte(g), clampByte(b)];
}

class PointCollector {
  stride: number;
  seen = 0;
  pos: number[] = [];
  rgb: number[] = [];
  inten: number[] = [];
  hasRgb = false;
  hasIntensity = false;

  constructor(totalHint = 0) {
    this.stride = totalHint > MAX_RENDER_POINTS ? Math.ceil(totalHint / MAX_RENDER_POINTS) : 1;
  }

  pushSampled(
    x: number,
    y: number,
    z: number,
    rgb?: [number, number, number] | null,
    intensity?: number | null
  ) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    if (rgb) this.hasRgb = true;
    if (typeof intensity === "number" && Number.isFinite(intensity)) this.hasIntensity = true;
    if (this.pos.length / 3 >= MAX_RENDER_POINTS) return;
    this.pos.push(x, y, z);
    if (rgb) this.rgb.push(clampByte(rgb[0]), clampByte(rgb[1]), clampByte(rgb[2]));
    else this.rgb.push(0, 0, 0);
    this.inten.push(typeof intensity === "number" && Number.isFinite(intensity) ? intensity : 0);
  }

  add(x: number, y: number, z: number, rgb?: [number, number, number] | null, intensity?: number | null) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    const i = this.seen++;
    if (rgb) this.hasRgb = true;
    if (typeof intensity === "number" && Number.isFinite(intensity)) this.hasIntensity = true;
    if (i % this.stride !== 0) return;
    if (this.pos.length / 3 >= MAX_RENDER_POINTS) return;
    this.pos.push(x, y, z);
    if (rgb) this.rgb.push(clampByte(rgb[0]), clampByte(rgb[1]), clampByte(rgb[2]));
    else this.rgb.push(0, 0, 0);
    this.inten.push(typeof intensity === "number" && Number.isFinite(intensity) ? intensity : 0);
  }

  finish(format: string): CloudData {
    if (this.seen === 0 || this.pos.length === 0) {
      throw new Error("没有解析到有效点，请检查文件内容或格式");
    }
    const count = this.pos.length / 3;
    return {
      positions: Float32Array.from(this.pos),
      rgb: this.hasRgb ? Uint8Array.from(this.rgb) : undefined,
      intensity: this.hasIntensity ? Float32Array.from(this.inten) : undefined,
      count,
      totalCount: this.seen,
      format,
      hasRgb: this.hasRgb,
      hasIntensity: this.hasIntensity,
    };
  }
}

export function computeCloudStats(data: CloudData): CloudStats {
  const { positions, count } = data;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }
  let minIntensity = 0;
  let maxIntensity = 1;
  if (data.intensity && data.hasIntensity) {
    // P2–P98 截断：单个强反光尖峰不会把整体强度色阶压扁
    const step = Math.max(1, Math.ceil(count / 20000));
    const sample: number[] = [];
    for (let i = 0; i < count; i += step) {
      const v = data.intensity[i];
      if (Number.isFinite(v)) sample.push(v);
    }
    if (sample.length) {
      sample.sort((a, b) => a - b);
      const lo = Math.floor((sample.length - 1) * 0.02);
      const hi = Math.max(lo, Math.ceil((sample.length - 1) * 0.98));
      minIntensity = sample[lo];
      maxIntensity = sample[hi];
    }
    if (!Number.isFinite(minIntensity)) minIntensity = 0;
    if (!Number.isFinite(maxIntensity) || maxIntensity <= minIntensity) maxIntensity = minIntensity + 1;
  }
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  let radius = 0;
  for (let i = 0; i < count; i++) {
    const dx = positions[i * 3] - center[0];
    const dy = positions[i * 3 + 1] - center[1];
    const dz = positions[i * 3 + 2] - center[2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > radius) radius = d;
  }
  if (!Number.isFinite(radius) || radius <= 0) radius = 1;
  return { min, max, center, radius, minIntensity, maxIntensity };
}

/** 把点云坐标换算成 0..1 的 RGB，用于 WebGL 顶点色 / 2D 回退绘制 */
export function buildColors(data: CloudData, stats: CloudStats, mode: ColorMode): Float32Array {
  const count = data.count;
  const out = new Float32Array(count * 3);
  const { positions, rgb, intensity } = data;
  const zSpan = Math.max(1e-9, stats.max[2] - stats.min[2]);
  const iSpan = Math.max(1e-9, stats.maxIntensity - stats.minIntensity);
  for (let i = 0; i < count; i++) {
    let r = 0;
    let g = 0;
    let b = 0;
    if (mode === "rgb" && rgb && data.hasRgb) {
      r = rgb[i * 3] / 255;
      g = rgb[i * 3 + 1] / 255;
      b = rgb[i * 3 + 2] / 255;
    } else if (mode === "intensity" && intensity && data.hasIntensity) {
      const t = Math.max(0, Math.min(1, (intensity[i] - stats.minIntensity) / iSpan));
      // 深蓝 → 青 → 绿 → 黄 → 橙红
      if (t < 0.33) {
        const k = t / 0.33;
        r = 0.1 + 0.0 * k;
        g = 0.28 + 0.45 * k;
        b = 0.75 + 0.1 * k;
      } else if (t < 0.66) {
        const k = (t - 0.33) / 0.33;
        r = 0.1 + 0.75 * k;
        g = 0.73 + 0.15 * k;
        b = 0.85 - 0.55 * k;
      } else {
        const k = (t - 0.66) / 0.34;
        r = 0.85 + 0.1 * k;
        g = 0.88 - 0.62 * k;
        b = 0.3 - 0.2 * k;
      }
    } else if (mode === "uniform") {
      r = 0.1;
      g = 0.64;
      b = 0.58;
    } else {
      const t = Math.max(0, Math.min(1, (positions[i * 3 + 2] - stats.min[2]) / zSpan));
      if (t < 0.33) {
        const k = t / 0.33;
        r = 0.1 + 0.02 * k;
        g = 0.3 + 0.42 * k;
        b = 0.78 + 0.08 * k;
      } else if (t < 0.66) {
        const k = (t - 0.33) / 0.33;
        r = 0.12 + 0.74 * k;
        g = 0.72 + 0.16 * k;
        b = 0.86 - 0.54 * k;
      } else {
        const k = (t - 0.66) / 0.34;
        r = 0.86 + 0.12 * k;
        g = 0.88 - 0.62 * k;
        b = 0.32 - 0.22 * k;
      }
    }
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return out;
}

// ==================== XYZ / XYZI / PTS ====================

function parseLineCloud(bytes: Uint8Array, ext: string): CloudData {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const rawLines = text.split(/\r?\n/);
  let validCount = 0;
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const parts = line.split(/[\s,;]+/);
    if (parts.length >= 3) validCount++;
  }
  const col = new PointCollector(validCount);
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const parts = line.split(/[\s,;]+/);
    if (parts.length < 3) continue;
    const nums = parts.map((p) => Number(p));
    if (!Number.isFinite(nums[0]) || !Number.isFinite(nums[1]) || !Number.isFinite(nums[2])) continue;
    const n = nums.length;
    let rgb: [number, number, number] | null = null;
    let intensity: number | null = null;
    if (ext === "pts") {
      if (n >= 7) {
        intensity = nums[3];
        rgb = normalizeRgb(nums[4], nums[5], nums[6]);
      } else if (n === 6) {
        rgb = normalizeRgb(nums[3], nums[4], nums[5]);
      } else if (n >= 4) {
        intensity = nums[3];
      }
    } else if (ext === "xyzi") {
      intensity = n >= 4 ? nums[3] : null;
      if (n >= 7) rgb = normalizeRgb(nums[4], nums[5], nums[6]);
    } else {
      if (n >= 7) {
        intensity = nums[3];
        rgb = normalizeRgb(nums[4], nums[5], nums[6]);
      } else if (n === 6) {
        rgb = normalizeRgb(nums[3], nums[4], nums[5]);
      } else if (n >= 4) {
        intensity = nums[3];
      }
    }
    col.add(nums[0], nums[1], nums[2], rgb, intensity);
  }
  return col.finish(ext.toUpperCase());
}

// ==================== PLY ====================

interface PlyProp {
  type: string;
  name: string;
  size: number;
}

const PLY_TYPE_SIZE: Record<string, number> = {
  char: 1,
  int8: 1,
  uchar: 1,
  uint8: 1,
  short: 2,
  int16: 2,
  ushort: 2,
  uint16: 2,
  int: 4,
  int32: 4,
  uint: 4,
  uint32: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
};

function plyReadScalar(dv: DataView, off: number, type: string, little: boolean): number {
  switch (type) {
    case "char":
    case "int8":
      return dv.getInt8(off);
    case "uchar":
    case "uint8":
      return dv.getUint8(off);
    case "short":
    case "int16":
      return dv.getInt16(off, little);
    case "ushort":
    case "uint16":
      return dv.getUint16(off, little);
    case "int":
    case "int32":
      return dv.getInt32(off, little);
    case "uint":
    case "uint32":
      return dv.getUint32(off, little);
    case "float":
    case "float32":
      return dv.getFloat32(off, little);
    case "double":
    case "float64":
      return dv.getFloat64(off, little);
    default:
      throw new Error(`PLY 不支持的属性类型：${type}`);
  }
}

function findPlyHeaderEnd(bytes: Uint8Array): number {
  const limit = Math.min(bytes.length, 64 * 1024);
  const needle = "end_header";
  outer: for (let i = 0; i + needle.length <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    let p = i + needle.length;
    if (bytes[p] === 13) p++;
    if (bytes[p] === 10) p++;
    return p;
  }
  return -1;
}

function parsePly(bytes: Uint8Array): CloudData {
  const start = findPlyHeaderEnd(bytes);
  if (start < 0) throw new Error("PLY 文件缺少 end_header 标记");
  const headerLen = Math.min(bytes.length, start);
  let header = "";
  for (let i = 0; i < headerLen; i++) header += String.fromCharCode(bytes[i]);
  const lines = header.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let format = "";
  let vertexCount = 0;
  let currentElement = "";
  const elements: string[] = [];
  const props: PlyProp[] = [];

  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts[0] === "format") {
      format = parts[1] || "";
    } else if (parts[0] === "element") {
      currentElement = parts[1] || "";
      elements.push(currentElement);
      if (currentElement === "vertex") vertexCount = Number(parts[2]) || 0;
    } else if (parts[0] === "property" && currentElement === "vertex") {
      if (parts[1] === "list") {
        throw new Error("PLY 顶点属性中的 list 暂不支持");
      }
      const type = (parts[1] || "").toLowerCase();
      const name = (parts[2] || "").toLowerCase();
      const size = PLY_TYPE_SIZE[type];
      if (!size) throw new Error(`PLY 不支持的属性类型：${type}`);
      props.push({ type, name, size });
    }
  }

  if (!format) throw new Error("PLY 缺少 format 定义");
  if (!vertexCount) throw new Error("PLY 文件没有顶点数据");
  if (!props.some((p) => p.name === "x") || !props.some((p) => p.name === "y") || !props.some((p) => p.name === "z")) {
    throw new Error("PLY 顶点缺少 x/y/z 坐标属性");
  }

  const idxOf = (...names: string[]) => props.findIndex((p) => names.includes(p.name));
  const xi = idxOf("x");
  const yi = idxOf("y");
  const zi = idxOf("z");
  const ri = idxOf("red", "r", "diffuse_red");
  const gi = idxOf("green", "g", "diffuse_green");
  const bi = idxOf("blue", "b", "diffuse_blue");
  const ii = idxOf("intensity", "scalar_intensity", "scalar");
  const col = new PointCollector(vertexCount);

  if (format === "ascii") {
    const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start));
    const bodyLines = body.split(/\r?\n/);
    let read = 0;
    for (const raw of bodyLines) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < props.length) continue;
      const nums = parts.map((p) => Number(p));
      const x = nums[xi];
      const y = nums[yi];
      const z = nums[zi];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      let rgb: [number, number, number] | null = null;
      if (ri >= 0 && gi >= 0 && bi >= 0) {
        const r = nums[ri];
        const g = nums[gi];
        const b = nums[bi];
        const floatColors =
          /float|double/.test(props[ri].type) || /float|double/.test(props[gi].type) || /float|double/.test(props[bi].type);
        rgb =
          floatColors && r <= 1 && g <= 1 && b <= 1
            ? [clampByte(r * 255), clampByte(g * 255), clampByte(b * 255)]
            : normalizeRgb(r, g, b);
      }
      const intensity = ii >= 0 ? nums[ii] : null;
      col.add(x, y, z, rgb, intensity);
      read++;
      if (read >= vertexCount) break;
    }
  } else if (format === "binary_little_endian" || format === "binary_big_endian") {
    if (elements[0] !== "vertex") {
      throw new Error("二进制 PLY 仅支持 vertex 为首个元素");
    }
    const little = format === "binary_little_endian";
    const recordSize = props.reduce((s, p) => s + p.size, 0);
    const dv = new DataView(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start);
    const maxPoints = Math.min(vertexCount, Math.floor(dv.byteLength / recordSize));
    if (maxPoints <= 0) throw new Error("PLY 二进制顶点数据不完整");
    for (let i = 0; i < vertexCount; i++) {
      const base = i * recordSize;
      if (base + recordSize > dv.byteLength) break;
      let off = base;
      const vals: number[] = new Array(props.length);
      for (let p = 0; p < props.length; p++) {
        vals[p] = plyReadScalar(dv, off, props[p].type, little);
        off += props[p].size;
      }
      const x = vals[xi];
      const y = vals[yi];
      const z = vals[zi];
      let rgb: [number, number, number] | null = null;
      if (ri >= 0 && gi >= 0 && bi >= 0) {
        const r = vals[ri];
        const g = vals[gi];
        const b = vals[bi];
        const floatColors =
          /float|double/.test(props[ri].type) || /float|double/.test(props[gi].type) || /float|double/.test(props[bi].type);
        rgb =
          floatColors && r <= 1 && g <= 1 && b <= 1
            ? [clampByte(r * 255), clampByte(g * 255), clampByte(b * 255)]
            : normalizeRgb(r, g, b);
      }
      const intensity = ii >= 0 ? vals[ii] : null;
      col.add(x, y, z, rgb, intensity);
    }
  } else {
    throw new Error(`不支持的 PLY 格式：${format}`);
  }
  return col.finish("PLY");
}

// ==================== PCD ====================

export interface PcdField {
  name: string;
  size: number;
  type: string; // F / U / I
  count: number;
  offset: number;
}

export interface PcdHeader {
  dataLineEnd: number;
  dataMode: "ascii" | "binary" | "binary_compressed";
  points: number;
  recordSize: number;
  fields: PcdField[];
  fx: PcdField;
  fy: PcdField;
  fz: PcdField;
  fIntensity?: PcdField;
  fRgb?: PcdField;
}

function pcdReadScalar(dv: DataView, off: number, field: PcdField, little = true): number {
  const t = field.type.toUpperCase();
  const size = field.size;
  if (t === "F") {
    if (size === 4) return dv.getFloat32(off, little);
    if (size === 8) return dv.getFloat64(off, little);
  } else if (t === "U") {
    if (size === 1) return dv.getUint8(off);
    if (size === 2) return dv.getUint16(off, little);
    if (size === 4) return dv.getUint32(off, little);
    if (size === 8) return Number(dv.getBigUint64(off, little));
  } else if (t === "I") {
    if (size === 1) return dv.getInt8(off);
    if (size === 2) return dv.getInt16(off, little);
    if (size === 4) return dv.getInt32(off, little);
    if (size === 8) return Number(dv.getBigInt64(off, little));
  }
  return NaN;
}

function pcdRgbFromPacked(value: number, fieldType: string): [number, number, number] {
  let packed: number;
  if (fieldType.toUpperCase() === "F") {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = value;
    packed = u32[0];
  } else {
    packed = value >>> 0;
  }
  return [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
}

function lzfDecompress(src: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen);
  let ip = 0;
  let op = 0;
  while (ip < src.length) {
    const ctrl = src[ip++];
    if (ctrl < 32) {
      // 字面量块
      const len = ctrl + 1;
      if (op + len > outLen || ip + len > src.length) {
        throw new Error("binary_compressed PCD LZF 解压失败（字面量越界）");
      }
      out.set(src.subarray(ip, ip + len), op);
      ip += len;
      op += len;
    } else {
      // 回引块
      let len = ctrl >> 5;
      let ref = op - ((ctrl & 0x1f) << 8) - 1;
      if (len === 7) {
        if (ip >= src.length) throw new Error("binary_compressed PCD LZF 解压失败（缺少长度字节）");
        len += src[ip++];
      }
      if (ip >= src.length) throw new Error("binary_compressed PCD LZF 解压失败（缺少偏移字节）");
      ref -= src[ip++];
      len += 2;
      if (ref < 0 || op + len > outLen) {
        throw new Error("binary_compressed PCD LZF 解压失败（回引越界）");
      }
      for (let i = 0; i < len; i++) {
        out[op++] = out[ref++];
      }
    }
  }
  if (op !== outLen) {
    throw new Error(`binary_compressed PCD LZF 解压长度不匹配（期望 ${outLen}，实际 ${op}）`);
  }
  return out;
}

export function parsePcdHeader(bytes: Uint8Array): PcdHeader {
  // 读取 ASCII 文件头直到独立成行的 DATA 行（不能直接搜子串，注释里可能含 "Data file"）
  const scanLimit = Math.min(bytes.length, 64 * 1024);
  const headerLines: string[] = [];
  let dataLineEnd = -1;
  let dataMode = "";
  let pos = 0;
  while (pos < scanLimit) {
    let nl = -1;
    for (let i = pos; i < scanLimit; i++) {
      if (bytes[i] === 10) {
        nl = i;
        break;
      }
    }
    if (nl < 0) break;
    const line = String.fromCharCode(...bytes.subarray(pos, nl)).replace(/\r$/, "").trim();
    const m = /^DATA\s+(\S+)/i.exec(line);
    if (m) {
      dataMode = m[1].toLowerCase();
      dataLineEnd = nl + 1;
      break;
    }
    headerLines.push(line);
    pos = nl + 1;
  }
  if (dataLineEnd < 0) throw new Error("PCD 文件头不完整（缺少 DATA 行）");
  let fieldsNames: string[] = [];
  let sizes: number[] = [];
  let types: string[] = [];
  let counts: number[] = [];
  let points = 0;
  let width = 0;
  let height = 1;

  for (const raw of headerLines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const key = parts[0].toUpperCase();
    if (key === "FIELDS") fieldsNames = parts.slice(1);
    else if (key === "SIZE") sizes = parts.slice(1).map(Number);
    else if (key === "TYPE") types = parts.slice(1);
    else if (key === "COUNT") counts = parts.slice(1).map(Number);
    else if (key === "WIDTH") width = Number(parts[1]) || 0;
    else if (key === "HEIGHT") height = Number(parts[1]) || 0;
    else if (key === "POINTS") points = Number(parts[1]) || 0;
  }
  if (!fieldsNames.length || !sizes.length || !types.length) {
    throw new Error("PCD 文件头缺少 FIELDS/SIZE/TYPE 定义");
  }
  if (!counts.length) counts = fieldsNames.map(() => 1);
  if (!points) points = Math.max(1, width * Math.max(1, height));
  if (dataMode !== "ascii" && dataMode !== "binary" && dataMode !== "binary_compressed") {
    throw new Error(`不支持的 PCD DATA 类型：${dataMode}`);
  }
  const fields: PcdField[] = [];
  let recordSize = 0;
  for (let i = 0; i < fieldsNames.length; i++) {
    const size = sizes[i] || 4;
    const count = counts[i] || 1;
    fields.push({
      name: fieldsNames[i].toLowerCase(),
      size,
      type: types[i] || "F",
      count,
      offset: recordSize,
    });
    recordSize += size * count;
  }
  const f = (name: string) => fields.find((x) => x.name === name);
  const fx = f("x");
  const fy = f("y");
  const fz = f("z");
  if (!fx || !fy || !fz) throw new Error("PCD 文件缺少 x/y/z 字段");
  const fIntensity = f("intensity") || f("i") || f("scalar");
  const fRgb = f("rgb") || f("rgba");
  return {
    dataLineEnd,
    dataMode,
    points,
    recordSize,
    fields,
    fx,
    fy,
    fz,
    fIntensity,
    fRgb,
  };
}

/** 解析远端按等步长采样后返回的连续二进制记录（每条记录保持原始 PCD 字段布局） */
export function parsePcdBinaryBlocks(header: PcdHeader, blocks: Uint8Array[], totalPoints: number): CloudData {
  if (header.dataMode !== "binary") throw new Error("仅支持 binary PCD 采样记录解析");
  const { recordSize, fx, fy, fz, fIntensity, fRgb } = header;
  const col = new PointCollector(totalPoints);
  for (const bytes of blocks) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const n = Math.floor(bytes.byteLength / Math.max(1, recordSize));
    for (let i = 0; i < n; i++) {
      const base = i * recordSize;
      const x = pcdReadScalar(dv, base + fx.offset, fx);
      const y = pcdReadScalar(dv, base + fy.offset, fy);
      const z = pcdReadScalar(dv, base + fz.offset, fz);
      let rgb: [number, number, number] | null = null;
      if (fRgb) {
        const off = base + fRgb.offset;
        let packed = 0;
        if (fRgb.size >= 4) packed = dv.getUint32(off, true);
        else if (fRgb.size === 3) packed = dv.getUint8(off) | (dv.getUint8(off + 1) << 8) | (dv.getUint8(off + 2) << 16);
        else if (fRgb.size === 1) packed = dv.getUint8(off);
        rgb = [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
      }
      const intensity = fIntensity ? pcdReadScalar(dv, base + fIntensity.offset, fIntensity) : null;
      col.pushSampled(x, y, z, rgb, intensity);
    }
  }
  col.seen = totalPoints;
  const data = col.finish("PCD");
  data.totalCount = totalPoints;
  return data;
}

function parsePcd(bytes: Uint8Array): CloudData {
  const hdr = parsePcdHeader(bytes);
  const { dataLineEnd, dataMode, points, recordSize, fields, fx, fy, fz, fIntensity, fRgb } = hdr;
  const col = new PointCollector(points);

  if (dataMode === "ascii") {
    const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(dataLineEnd));
    // 每个 field 按 count 展开为 token 下标
    const tokenIndex = new Map<string, number>();
    let cursor = 0;
    for (const field of fields) {
      tokenIndex.set(field.name, cursor);
      cursor += field.count;
    }
    const xi = tokenIndex.get("x")!;
    const yi = tokenIndex.get("y")!;
    const zi = tokenIndex.get("z")!;
    const ii = fIntensity ? tokenIndex.get(fIntensity.name) : undefined;
    const ri = fRgb ? tokenIndex.get(fRgb.name) : undefined;
    let read = 0;
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length <= Math.max(xi, yi, zi)) continue;
      const x = Number(parts[xi]);
      const y = Number(parts[yi]);
      const z = Number(parts[zi]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      let rgb: [number, number, number] | null = null;
      if (fRgb && ri != null && parts[ri] != null) {
        const v = Number(parts[ri]);
        if (Number.isFinite(v)) rgb = pcdRgbFromPacked(v, fRgb.type);
      }
      const intensity = fIntensity && ii != null && parts[ii] != null ? Number(parts[ii]) : null;
      col.add(x, y, z, rgb, intensity);
      read++;
      if (read >= points) break;
    }
  } else if (dataMode === "binary") {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + dataLineEnd, bytes.byteLength - dataLineEnd);
    const maxPoints = Math.min(points, Math.floor(dv.byteLength / Math.max(1, recordSize)));
    // 大点云直接按采样步长跳读，避免对每个原始点都执行字段解码
    const stride = Math.max(1, Math.ceil(maxPoints / MAX_RENDER_POINTS));
    for (let i = 0; i < maxPoints; i += stride) {
      const base = i * recordSize;
      if (base + recordSize > dv.byteLength) break;
      const x = pcdReadScalar(dv, base + fx.offset, fx);
      const y = pcdReadScalar(dv, base + fy.offset, fy);
      const z = pcdReadScalar(dv, base + fz.offset, fz);
      let rgb: [number, number, number] | null = null;
      if (fRgb) {
        const off = base + fRgb.offset;
        let packed = 0;
        if (fRgb.size >= 4) packed = dv.getUint32(off, true);
        else if (fRgb.size === 3) packed = dv.getUint8(off) | (dv.getUint8(off + 1) << 8) | (dv.getUint8(off + 2) << 16);
        else if (fRgb.size === 1) packed = dv.getUint8(off);
        rgb = [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
      }
      const intensity = fIntensity ? pcdReadScalar(dv, base + fIntensity.offset, fIntensity) : null;
      col.pushSampled(x, y, z, rgb, intensity);
    }
    col.seen = points;
  } else {
    // PCD binary_compressed：4 字节压缩长度 + 4 字节解压长度 + LZF 压缩数据；
    // 解压后按“字段优先”排列（所有点的 x、再所有点的 y、...）。
    const hdrLen = dataLineEnd + 8;
    if (hdrLen > bytes.byteLength) throw new Error("binary_compressed PCD 数据不完整");
    const hdr = new DataView(bytes.buffer, bytes.byteOffset + dataLineEnd, 8);
    const compressedSize = hdr.getUint32(0, true);
    const uncompressedSize = hdr.getUint32(4, true);
    if (compressedSize <= 0 || uncompressedSize <= 0) {
      throw new Error("binary_compressed PCD 压缩头无效");
    }
    if (hdrLen + compressedSize > bytes.byteLength) {
      throw new Error("binary_compressed PCD 压缩数据被截断");
    }
    const compressed = bytes.subarray(hdrLen, hdrLen + compressedSize);
    const raw = lzfDecompress(compressed, uncompressedSize);
    if (raw.byteLength < recordSize * points) {
      throw new Error(
        `binary_compressed PCD 解压长度不足（需要 ${recordSize * points} 字节，实际 ${raw.byteLength} 字节）`
      );
    }
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const fieldStart: number[] = [];
    const fieldStride: number[] = [];
    let cursor = 0;
    for (const field of fields) {
      fieldStride.push(field.size * field.count);
      fieldStart.push(cursor);
      cursor += field.size * field.count * points;
    }
    const xi = fields.indexOf(fx);
    const yi = fields.indexOf(fy);
    const zi = fields.indexOf(fz);
    const ii = fIntensity ? fields.indexOf(fIntensity) : -1;
    const ri = fRgb ? fields.indexOf(fRgb) : -1;
    const readAt = (fieldIdx: number, pointIdx: number, sub = 0) => {
      const field = fields[fieldIdx];
      return pcdReadScalar(dv, fieldStart[fieldIdx] + pointIdx * fieldStride[fieldIdx] + sub * field.size, field);
    };
    const stride = Math.max(1, Math.ceil(points / MAX_RENDER_POINTS));
    for (let i = 0; i < points; i += stride) {
      const x = readAt(xi, i);
      const y = readAt(yi, i);
      const z = readAt(zi, i);
      let rgb: [number, number, number] | null = null;
      if (ri >= 0) {
        const rf = fields[ri];
        const packed = readAt(ri, i);
        rgb = pcdRgbFromPacked(packed, rf.type);
      }
      const intensity = ii >= 0 ? readAt(ii, i) : null;
      col.pushSampled(x, y, z, rgb, intensity);
    }
    col.seen = points;
  }
  const data = col.finish("PCD");
  data.totalCount = points;
  return data;
}

// ==================== 入口 ====================

export function parsePointCloud(name: string, bytes: Uint8Array): CloudData {
  if (!bytes.length) throw new Error("点云文件为空");
  const ext = extOf(name);
  if (ext === "pcd") return parsePcd(bytes);
  if (ext === "ply") return parsePly(bytes);
  if (ext === "xyz" || ext === "xyzi" || ext === "pts") return parseLineCloud(bytes, ext);
  throw new Error(`暂不支持的点云格式：.${ext || "未知"}（支持 .pcd / .ply / .xyz / .xyzi / .pts）`);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}