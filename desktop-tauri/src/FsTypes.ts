export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  mtime: number;
  perms: string;
}

export function isLogLikePath(path: string): boolean {
  const norm = path.replace(/\\/g, "/").toLowerCase();
  const name = norm.split("/").pop() || "";
  return (
    norm.includes("/var/log/") ||
    norm.endsWith("/var/log") ||
    name.endsWith(".log") ||
    name.includes(".log.") ||
    /\.(?:gz|bz2|xz|zst|zip|jar|war|7z|rar|tar|tgz|tbz2?|txz)$/.test(name) ||
    /^(syslog|messages|secure|auth\.log|wtmp|btmp|lastlog)$/.test(name)
  );
}

export interface TransferItem {  transferId: string;
  name: string;
  transferred: number;
  total: number;
  state: "running" | "done" | "error" | "cancelled" | "skipped";
  message: string;
  direction: "up" | "down";
  startedAt: number;
}

export function formatSize(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatTime(sec: number): string {
  if (!sec) return "—";
  const d = new Date(sec * 1000);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

export function joinRemote(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : dir + "/" + name;
}

export function localSeparator(path = ""): "/" | "\\" {
  if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")) return "\\";
  return path.startsWith("/") || (path.includes("/") && !path.includes("\\")) ? "/" : "\\";
}

export function fallbackLocalDir(): string {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent) ? "C:\\" : "/";
}

export function normalizeLocalPath(path: string): string {
  return localSeparator(path) === "/" ? path : path.replace(/\//g, "\\");
}

export function joinLocal(dir: string, name: string): string {
  const sep = localSeparator(dir);
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

/** 批量下载根路径：文件不再额外套一层同名目录，目录保有自己的名称。 */
export function downloadBaseDir(dir: string, entry: Pick<FsEntry, "name" | "isDir">): string {
  return entry.isDir ? joinLocal(dir, entry.name) : dir;
}

export function parentRemote(path: string): string {
  if (path === "/" || !path) return "/";
  const cut = path.replace(/\/+$/, "");
  const idx = cut.lastIndexOf("/");
  return idx <= 0 ? "/" : cut.slice(0, idx);
}

export function parentLocal(path: string): string {
  if (localSeparator(path) === "/") {
    const cut = path.replace(/\/+$/, "");
    if (!cut) return "/";
    const idx = cut.lastIndexOf("/");
    return idx <= 0 ? "/" : cut.slice(0, idx);
  }
  const cut = path.replace(/\//g, "\\").replace(/\\+$/, "");
  const idx = cut.lastIndexOf("\\");
  if (idx <= 0) return cut;
  // C:\Users -> C:\
  const parent = cut.slice(0, idx);
  return parent.endsWith(":") ? parent + "\\" : parent;
}
