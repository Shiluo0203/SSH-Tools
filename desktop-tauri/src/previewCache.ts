// 远程预览有界磁盘缓存：图片 / 点云采样结果按 endpoint+path+size+mtime 命中，
// 重复打开同一文件不再占用设备带宽。IndexedDB 不可用时静默降级为直读。
const DB_NAME = "sshtools-preview-cache";
const STORE = "previews";
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;

interface CacheRecord {
  key: string;
  accessed: number;
  size: number;
  bytes: ArrayBuffer;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB 不可用"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("打开预览缓存失败"));
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("预览缓存请求失败"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("预览缓存事务失败"));
    tx.onabort = () => reject(tx.error ?? new Error("预览缓存事务中止"));
  });
}

export function previewCacheKey(
  hostId: number,
  path: string,
  size: number,
  mtime: number,
  tag = "raw"
): string {
  return `${tag}:${hostId}:${path}:${size}:${mtime}`;
}

export async function previewCacheGet(key: string): Promise<Uint8Array | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const rec = (await reqToPromise(store.get(key))) as CacheRecord | undefined;
    if (!rec) {
      db.close();
      return null;
    }
    rec.accessed = Date.now();
    store.put(rec);
    await txDone(tx);
    db.close();
    return new Uint8Array(rec.bytes);
  } catch {
    return null;
  }
}

export async function previewCachePut(key: string, bytes: Uint8Array): Promise<void> {
  try {
    if (!bytes.byteLength || bytes.byteLength > MAX_CACHE_BYTES) return;
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const copy = bytes.slice();
    const rec: CacheRecord = {
      key,
      accessed: Date.now(),
      size: copy.byteLength,
      bytes: copy.buffer as ArrayBuffer,
    };
    store.put(rec);
    const all = ((await reqToPromise(store.getAll())) as CacheRecord[]).filter(
      (x) => x.key !== key
    );
    let total = rec.size;
    for (const r of all) total += r.size;
    let count = all.length + 1;
    all.sort((a, b) => a.accessed - b.accessed);
    for (const r of all) {
      if (total <= MAX_CACHE_BYTES && count <= MAX_CACHE_ENTRIES) break;
      store.delete(r.key);
      total -= r.size;
      count -= 1;
    }
    await txDone(tx);
    db.close();
  } catch {
    // 缓存失败不影响正常预览
  }
}

export interface PreviewCacheStats {
  count: number;
  bytes: number;
}

export async function previewCacheStats(): Promise<PreviewCacheStats> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const all = (await reqToPromise(tx.objectStore(STORE).getAll())) as CacheRecord[];
    db.close();
    let bytes = 0;
    for (const rec of all) bytes += rec.size || 0;
    return { count: all.length, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
}

export async function previewCacheClear(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).clear();
    await txDone(tx);
    db.close();
  } catch {
    // ignore
  }
}