import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FsEntry, formatSize } from "./FsTypes";
import CtxIcon from "./CtxIcon";
import { beginPaneResize, readStoredSize } from "./paneResize";

const LOG_SIDE_WIDTH_KEY = "sshtools.layout.logSideWidth.v1";
const LOG_COMPARE_RATIO_KEY = "sshtools.layout.logCompareRatio.v1";

type Level = "ERROR" | "WARN" | "INFO" | "DEBUG" | "OTHER";

const LEVELS: Level[] = ["ERROR", "WARN", "INFO", "DEBUG", "OTHER"];
const OFFLINE_LINES = 2000;
const MINIMAP_BUCKETS = 60;

function detectLevel(line: string): Level {
  if (/\b(FATAL|CRITICAL|ERROR|ERR|FAIL(ED)?|PANIC)\b/i.test(line)) return "ERROR";
  if (/\b(WARN(ING)?)\b/i.test(line)) return "WARN";
  if (/\b(DEBUG|TRACE|VERBOSE)\b/i.test(line)) return "DEBUG";
  if (/\b(INFO|NOTICE)\b/i.test(line)) return "INFO";
  return "OTHER";
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isArchivePath(p: string) {
  return /\.(?:tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|gz|bz2|xz|zst|zip|jar|war|7z|rar|tar)$/i.test(p);
}

/** 提取行内可解析的 JSON 对象/数组（兼容带时间戳前缀的日志） */
function parseJsonFromLine(line: string): unknown | null {
  const t = line.trim();
  if (!t) return null;
  const candidates: string[] = [];
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    candidates.push(t);
  } else {
    const objStart = t.indexOf("{");
    if (objStart >= 0 && t.endsWith("}")) candidates.push(t.slice(objStart));
    const arrStart = t.indexOf("[");
    if (arrStart >= 0 && t.endsWith("]")) candidates.push(t.slice(arrStart));
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* not json */
    }
  }
  return null;
}

/** 日志行内联语义高亮：只标记级别、IP、关键键值字段和链接，不刷时间戳/耗时/行号 */
function renderLogLine(line: string): ReactNode {
  if (!line) return " ";
  const re =
    /(?<lv>\b(?:FATAL|CRITICAL|ERROR|ERR|WARN(?:ING)?|INFO|NOTICE|DEBUG|TRACE|VERBOSE|FAIL(?:ED)?|PANIC)\b)|(?<ip>(?:\b\d{1,3}\.){3}\d{1,3}\b)|(?<kv>\b(?:seq|code|pid|uid|gid|port|status|retry|count|qos|len|size)=\d+\b)|(?<url>(?:https?|mqtts?|tcp|udp):\/\/[^\s"'<>]+)/gi;
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of line.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(line.slice(last, idx));
    const text = m[0];
    let cls = "log-token";
    if (m.groups?.lv) {
      const lv = text.toUpperCase();
      cls += " lv " + (
        /ERR|FAIL|FATAL|CRIT|PANIC/.test(lv)
          ? "lv-error"
          : /WARN/.test(lv)
            ? "lv-warn"
            : /INFO|NOTICE/.test(lv)
              ? "lv-info"
              : "lv-debug"
      );
    } else if (m.groups?.ip) cls += " ip";
    else if (m.groups?.kv) cls += " kv";
    else if (m.groups?.url) cls += " url";
    out.push(<span className={cls} key={key++}>{text}</span>);
    last = idx + text.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

function LogRow({
  line,
  index,
  level,
  wrap,
}: {
  line: string;
  index: number;
  level: Level;
  wrap: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const json = useMemo(() => parseJsonFromLine(line), [line]);
  return (
    <div className={"log-line " + level.toLowerCase() + (wrap ? " wrap" : "")}>
      <span className="log-gutter">{index + 1}</span>
      <div className="log-row-main">
        <span className={"log-text" + (wrap ? " wrap" : "")}>
          {renderLogLine(line)}
          {json != null && (
            <button
              className={"log-json-btn" + (expanded ? " on" : "")}
              title="展开/收起这一行里的 JSON"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起 JSON" : "展开 JSON"}
            </button>
          )}
        </span>
        {json != null && expanded && (
          <pre className="log-json-block">{JSON.stringify(json, null, 2)}</pre>
        )}
      </div>
    </div>
  );
}

function cacheKey(hostId: number, p: string) {
  return `sshtools.logcache.v1.${hostId}.${p}`;
}

function saveOfflineCache(hostId: number, p: string, text: string) {
  try {
    const lines = text.split(/\r?\n/);
    const tail = lines.slice(-OFFLINE_LINES).join("\n");
    if (tail.length > 900_000) return;
    localStorage.setItem(cacheKey(hostId, p), JSON.stringify({ ts: Date.now(), text: tail }));
  } catch {
    /* 缓存失败不影响实时日志 */
  }
}

function loadOfflineCache(hostId: number, p: string): string {
  try {
    const raw = localStorage.getItem(cacheKey(hostId, p));
    if (!raw) return "";
    const obj = JSON.parse(raw);
    return typeof obj?.text === "string" ? obj.text : "";
  } catch {
    return "";
  }
}

function LogPane({
  hostId,
  hostName,
  onToast,
  toolbarExtra,
  style,
}: {
  hostId: number;
  hostName: string;
  onToast: (text: string, ok?: boolean) => void;
  toolbarExtra?: ReactNode;
  style?: CSSProperties;
}) {
  const storeKey = `sshtools.logdir.v2.${hostId}`;
  const savedDir = (() => {
    const raw = localStorage.getItem(storeKey);
    return raw && raw !== "/var/log" ? raw : "";
  })();
  const [dir, setDir] = useState("");
  const [dirInput, setDirInput] = useState("");
  const [root, setRoot] = useState("");
  const [dates, setDates] = useState<string[]>([]);
  const [curDate, setCurDate] = useState("");
  const [files, setFiles] = useState<FsEntry[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [offline, setOffline] = useState(false);
  const [follow, setFollow] = useState(true);
  const [lines, setLines] = useState(500);
  const [levels, setLevels] = useState<Set<Level>>(new Set(LEVELS));
  const [keyword, setKeyword] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [pendingNew, setPendingNew] = useState(0);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [sideWidth, setSideWidth] = useState(() =>
    readStoredSize(LOG_SIDE_WIDTH_KEY, 208, 140, 420)
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const latestRef = useRef("");
  const atBottomRef = useRef(true);
  const tailBusyRef = useRef(false);
  const reqSeqRef = useRef(0);
  const followRef = useRef(follow);
  const autoScrollRef = useRef(autoScroll);
  const rootRef = useRef(root);
  const datesRef = useRef(dates);
  const curDateRef = useRef(curDate);
  const selectedRef = useRef(selected);
  const dirRef = useRef(dir);
  const tickRef = useRef(0);

  followRef.current = follow;
  autoScrollRef.current = autoScroll;
  rootRef.current = root;
  datesRef.current = dates;
  curDateRef.current = curDate;
  selectedRef.current = selected;
  dirRef.current = dir;

  async function tryList(p: string): Promise<boolean> {
    try {
      const list = await invoke<FsEntry[]>("sftp_list", { hostId, path: p });
      const logs = list.filter((e) => !e.isDir);
      const keep = p === dir && files.some((f) => f.path === selected);
      setFiles(logs);
      setDir(p);
      if (!keep) {
        const preferred =
          logs.find((f) => /syslog|messages/.test(f.name))?.path ??
          logs.find((f) => /\.log$/.test(f.name))?.path ??
          logs[0]?.path ??
          "";
        setSelected(preferred);
        setContent("");
        setPendingNew(0);
        latestRef.current = "";
      }
      return true;
    } catch {
      return false;
    }
  }

  const joinPath = (base: string, name: string) => base.replace(/\/+$/, "") + "/" + name;

  /** 打开 logs 根目录：路径框只显示到 logs 为止，日期只放进下拉框 */
  async function openRoot(raw: string): Promise<boolean> {
    let p = raw.trim().replace(/\/+$/, "");
    let wantDate = "";
    const m = p.match(/^(.*)\/(\d{4}-\d{2}-\d{2})$/);
    if (m) {
      p = m[1];
      wantDate = m[2];
    }
    let list: FsEntry[];
    try {
      list = await invoke<FsEntry[]>("sftp_list", { hostId, path: p });
    } catch {
      return false;
    }
    const names = list
      .filter((e) => e.isDir && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    setRoot(p);
    setDates(names);
    setDirInput(p + "/");
    localStorage.setItem(storeKey, p);
    if (names.length) {
      const day = wantDate && names.includes(wantDate) ? wantDate : names[0];
      setCurDate(day);
      if (await tryList(joinPath(p, day))) return true;
    }
    setCurDate("");
    return tryList(p);
  }

  async function listDir(p: string): Promise<boolean> {
    if (await tryList(p)) {
      setErr("");
      return true;
    }
    setErr("打开目录失败，可能不存在或无权限");
    return false;
  }

  /** 下拉切换日期：只在同一个 logs 根目录下的日期子目录之间跳转 */
  async function pickDate(name: string) {
    const base = root || dir.replace(/\/[^/]+$/, "");
    setCurDate(name);
    if (name) await listDir(joinPath(base, name));
    else await listDir(base);
  }

  /** 自动跟随最新日期：有新的日期目录出现且当前正看最新一天时自动切过去 */
  async function refreshLatestDate() {
    const base = rootRef.current || dirRef.current;
    if (!base || !followRef.current) return;
    try {
      const list = await invoke<FsEntry[]>("sftp_list", { hostId, path: base });
      const names = list
        .filter((e) => e.isDir && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      const old = datesRef.current;
      if (names.length && names[0] !== old[0] && curDateRef.current === old[0]) {
        setDates(names);
        setCurDate(names[0]);
        await listDir(joinPath(base, names[0]));
      } else if (names.length && JSON.stringify(names) !== JSON.stringify(old)) {
        setDates(names);
      }
    } catch {
      /* 目录刷新失败保留上次列表 */
    }
  }

  /** 刷新：重新列目录并重新读取当前文件 */
  async function refreshDir() {
    const p = dir || root || dirInput.trim();
    const ok = await listDir(p);
    if (ok && selected) tail(selected, "manual");
  }

  /** mode: initial 切换文件/首次加载；manual 手动刷新；auto 定时跟随 */
  async function tail(p: string, mode: "initial" | "manual" | "auto" = "auto") {
    if (!p) return;
    if (mode === "auto" && tailBusyRef.current) return;
    const seq = ++reqSeqRef.current;
    tailBusyRef.current = true;
    if (mode !== "auto") setLoading(true);
    try {
      const text = await invoke<string>("log_tail", { hostId, path: p, lines });
      if (seq !== reqSeqRef.current) return;
      if (selectedRef.current && p !== selectedRef.current) return;
      setErr("");
      setOffline(false);
      saveOfflineCache(hostId, p, text);
      const prev = latestRef.current;
      if (mode === "initial") {
        latestRef.current = text;
        setContent(text);
        setPendingNew(0);
        atBottomRef.current = true;
        setLoadedOnce(true);
        return;
      }
      if (text === prev) return;
      if (mode === "manual") {
        latestRef.current = text;
        setContent(text);
        setPendingNew(0);
        atBottomRef.current = true;
        window.requestAnimationFrame(() => {
          if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
        });
        return;
      }
      // 定时跟随：用户正看底部则直接刷新，向上翻历史时保持画面不动并显示新日志胶囊
      const atBottom = atBottomRef.current;
      if (atBottom && autoScrollRef.current) {
        latestRef.current = text;
        setContent(text);
        setPendingNew(0);
      } else {
        const prevLines = prev ? prev.split(/\r?\n/).length : 0;
        const newLines = text.split(/\r?\n/).length;
        const added = Math.max(0, newLines - prevLines);
        latestRef.current = text;
        if (added > 0) setPendingNew((n) => n + added);
      }
    } catch (e: any) {
      if (seq !== reqSeqRef.current) return;
      const cached = loadOfflineCache(hostId, p);
      if (cached) {
        setOffline(true);
        setErr("");
        if (!latestRef.current && !content) {
          latestRef.current = cached;
          setContent(cached);
          setLoadedOnce(true);
        }
      } else if (!latestRef.current) {
        setErr(String(e));
      } else {
        setOffline(true);
      }
    } finally {
      tailBusyRef.current = false;
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    // 默认只在用户 home 下的 workspace/logs，不再落到 /var/log。
    // 根目录记住用户手动选过的位置，但每次打开都跳到其中最新日期的子目录。
    (async () => {
      let home = "";
      try {
        home = await invoke<string>("sftp_home", { hostId });
      } catch {
        /* ignore */
      }
      const base = home.replace(/\/+$/, "");
      const candidates = [
        savedDir,
        base ? `${base}/workspace/logs` : "",
        base ? `${base}/logs` : "",
        "/workspace/logs",
        "/var/log",
      ].filter((p, i, arr): p is string => !!p && arr.indexOf(p) === i);
      for (const p of candidates) {
        if (await openRoot(p)) return;
      }
      setErr("打开目录失败，可能不存在或无权限");
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId]);

  useEffect(() => {
    if (!selected) return;
    tail(selected, "initial");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, lines]);

  const archive = isArchivePath(selected);
  useEffect(() => {
    if (archive) setFollow(false);
  }, [archive]);

  useEffect(() => {
    if (!follow || !selected) return;
    const t = window.setInterval(() => {
      tickRef.current += 1;
      if (tickRef.current % 5 === 0) void refreshLatestDate();
      tail(selected, "auto");
    }, 3000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, selected, lines]);

  const matcher = useMemo(() => {
    const k = keyword.trim();
    if (!k) return null;
    try {
      return new RegExp(useRegex ? k : escapeRegex(k), "i");
    } catch {
      return null;
    }
  }, [keyword, useRegex]);

  const allRows = useMemo(() => {
    const rows = content.split(/\r?\n/);
    return rows
      .map((line, i) => ({ i, line, level: detectLevel(line) }))
      .filter((r) => levels.has(r.level))
      .filter((r) => (matcher ? matcher.test(r.line) : true));
  }, [content, levels, matcher]);
  const visible = allRows;

  const minimap = useMemo(() => {
    const buckets = new Array<"" | "match" | "warn" | "err">(MINIMAP_BUCKETS).fill("");
    if (!content) return buckets;
    const raw = content.split(/\r?\n/);
    const rank = { "": 0, match: 1, warn: 2, err: 3 };
    raw.forEach((line, idx) => {
      const b = Math.min(MINIMAP_BUCKETS - 1, Math.floor((idx / Math.max(1, raw.length)) * MINIMAP_BUCKETS));
      const lv = detectLevel(line);
      let mark: "" | "match" | "warn" | "err" = "";
      if (lv === "ERROR") mark = "err";
      else if (lv === "WARN") mark = "warn";
      else if (matcher && matcher.test(line)) mark = "match";
      if (rank[mark] > rank[buckets[b]]) buckets[b] = mark;
    });
    return buckets;
  }, [content, matcher]);

  useEffect(() => {
    if (autoScroll && atBottomRef.current && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [content, autoScroll, visible.length]);

  const onBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    atBottomRef.current = near;
    if (near && pendingNew) {
      latestRef.current = latestRef.current;
      setPendingNew(0);
    }
  };

  const jumpToLatest = () => {
    const text = latestRef.current;
    setContent(text);
    setPendingNew(0);
    setAutoScroll(true);
    atBottomRef.current = true;
    window.requestAnimationFrame(() => {
      if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    });
  };

  const toggleLevel = (l: Level) => {
    setLevels((prev) => {
      const n = new Set(prev);
      if (n.has(l)) n.delete(l);
      else n.add(l);
      return n;
    });
  };

  const copyAll = async () => {
    try {
      await invoke("clipboard_set", { text: visible.map((r) => r.line).join("\n") });
      onToast(`已复制 ${visible.length} 行`);
    } catch (e: any) {
      onToast(`复制失败：${e}`, false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== "c") return;
      const el = e.target as HTMLElement | null;
      if (
        el?.tagName === "INPUT" ||
        el?.tagName === "TEXTAREA" ||
        el?.isContentEditable ||
        el?.closest?.(".xterm")
      ) {
        return;
      }
      // 有选中文字时交给全局处理器只复制选区；没有选区则复制当前筛选结果。
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      copyAll();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const totalSize = files.find((f) => f.path === selected)?.size ?? 0;

  function beginSideResize(e: ReactPointerEvent<HTMLDivElement>) {
    const start = sideWidth;
    let current = start;
    beginPaneResize(
      e,
      "x",
      (delta) => {
        current = Math.max(140, Math.min(420, start + delta));
        setSideWidth(current);
      },
      () => {
        try {
          localStorage.setItem(LOG_SIDE_WIDTH_KEY, String(Math.round(current)));
        } catch {
          /* ignore */
        }
      }
    );
  }

  function resetSideWidth() {
    setSideWidth(208);
    try {
      localStorage.removeItem(LOG_SIDE_WIDTH_KEY);
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="logv" style={style}>
      <div className="logv-side" style={{ width: sideWidth, flex: `0 0 ${sideWidth}px` }}>
        <div className="logv-side-head">
          <input
            className="logv-dir"
            value={dirInput}
            onChange={(e) => setDirInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") openRoot(dirInput.trim());
            }}
            spellCheck={false}
          />
          {dates.length > 0 && (
            <select
              className="logv-select logv-date"
              value={curDate}
              title="切换 logs 下的日期目录（跟随最新日期）"
              onChange={(e) => pickDate(e.target.value)}
            >
              {dates.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          )}
          <button className="logv-icon" title="刷新目录" onClick={refreshDir}>
            <CtxIcon name="refresh" />
          </button>
        </div>
        <div className="logv-files">
          {files.length === 0 && <div className="fp-tip">该目录下没有文件</div>}
          {files.map((f) => (
            <div
              key={f.path}
              className={"logv-file" + (f.path === selected ? " active" : "")}
              onClick={() => setSelected(f.path)}
              title={f.path}
            >
              <span className="logv-fname">{f.name}</span>
              <span className="logv-fsize">{formatSize(f.size)}</span>
            </div>
          ))}
        </div>
        <div className="logv-side-foot">
          共 {files.length} 个文件 · {hostName}
        </div>
      </div>

      <div
        className="pane-resizer vertical logv-side-resizer"
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整日志文件栏宽度，双击恢复默认"
        onPointerDown={beginSideResize}
        onDoubleClick={resetSideWidth}
      />

      <div className="logv-main">
        <div className="logv-toolbar">
          <div className="logv-fileinfo">
            <span className="logv-title" title={selected}>
              {selected ? selected.split("/").pop() : "选择日志文件"}
            </span>
            {archive && <span className="logv-arch">压缩预览</span>}
            {offline && <span className="logv-arch logv-offline" title="连接失败，显示最近一次成功读取的日志快照">离线缓存</span>}
            <span className="logv-meta">{formatSize(totalSize)}</span>
          </div>
          <label
            className={"logv-chk" + (archive ? " disabled" : "")}
            title={archive ? "压缩文件为静态预览，不自动跟随" : "每 3 秒自动跟随；滚动查看历史时保留画面，出现新日志提示"}
          >
            <input
              type="checkbox"
              checked={follow && !archive}
              disabled={archive}
              onChange={(e) => setFollow(e.target.checked)}
            />
            跟随
          </label>
          <select
            className="logv-select"
            title="读取文件末尾行数"
            value={lines}
            onChange={(e) => setLines(Number(e.target.value))}
          >
            <option value={200}>200 行</option>
            <option value={500}>500 行</option>
            <option value={2000}>2000 行</option>
          </select>
          <button className="logv-icon" title="刷新日志" onClick={() => tail(selected, "manual")}>
            <CtxIcon name="refresh" />
          </button>
          <button
            className={"logv-toggle" + (wrap ? " on" : "")}
            title="自动换行"
            onClick={() => setWrap((v) => !v)}
          >
            换行
          </button>
          <span className="logv-divider" />
          <div className="logv-levels">
            {LEVELS.map((l) => (
              <button
                key={l}
                title={`筛选 ${l} 级别`}
                className={"lvl-chip " + l.toLowerCase() + (levels.has(l) ? " on" : "")}
                onClick={() => toggleLevel(l)}
              >
                {l === "ERROR" ? "ERR" : l === "DEBUG" ? "DBG" : l}
              </button>
            ))}
          </div>
          <input
            className="logv-search"
            placeholder="过滤…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          <button
            className={"logv-toggle" + (useRegex ? " on" : "")}
            title="按正则表达式过滤"
            onClick={() => setUseRegex((v) => !v)}
          >
            正则
          </button>
          <button
            className={"logv-toggle" + (autoScroll ? " on" : "")}
            title="新日志自动滚动到底部"
            onClick={() => setAutoScroll((v) => !v)}
          >
            滚动
          </button>
          <span
            className="logv-count"
            title={`${visible.length} 行符合筛选，共 ${content ? content.split(/\r?\n/).length : 0} 行`}
          >
            {visible.length}/{content ? content.split(/\r?\n/).length : 0}
          </span>
          {toolbarExtra}
        </div>

        {err && <div className="fp-tip err">{err}</div>}
        {keyword && matcher == null && (
          <div className="fp-tip err">正则表达式无效</div>
        )}

        <div className="logv-body-wrap">
          <div className="logv-body" ref={bodyRef} onScroll={onBodyScroll}>
            {loading && !content && <div className="fp-tip">读取中…</div>}
            {!loading && !err && visible.length === 0 && (
              <div className="fp-tip">{content ? "当前过滤条件下没有匹配行" : "暂无内容"}</div>
            )}
            {!loading && offline && !loadedOnce && content && (
              <div className="fp-tip">离线缓存</div>
            )}
            {visible.map((r) => (
              <LogRow key={r.i} line={r.line} index={r.i} level={r.level} wrap={wrap} />
            ))}
          </div>
          {pendingNew > 0 && (
            <button className="logv-newpill" onClick={jumpToLatest}>
              +{pendingNew} 行新日志 · 跳至最新
            </button>
          )}
          <div
            className="logv-minimap"
            title="日志分布图：红=错误 黄=警告 绿=匹配，点击跳转"
            onClick={(e) => {
              const el = bodyRef.current;
              if (!el) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
              el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
            }}
          >
            {minimap.map((m, i) => (
              <i key={i} className={m || undefined} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function LogViewer({
  hostId,
  hostName,
  onToast,
}: {
  hostId: number;
  hostName: string;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const [split, setSplit] = useState(false);
  const [compareRatio, setCompareRatio] = useState(() =>
    readStoredSize(LOG_COMPARE_RATIO_KEY, 50, 25, 75)
  );
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [hosts, setHosts] = useState<{ id: number; name: string }[]>([]);
  const [secondHostId, setSecondHostId] = useState<number | null>(null);

  function beginCompareResize(e: ReactPointerEvent<HTMLDivElement>) {
    const shell = shellRef.current;
    if (!shell) return;
    const usable = Math.max(1, shell.getBoundingClientRect().width - 18);
    const start = compareRatio;
    let current = start;
    beginPaneResize(
      e,
      "x",
      (delta) => {
        current = Math.max(25, Math.min(75, start + (delta / usable) * 100));
        setCompareRatio(current);
      },
      () => {
        try {
          localStorage.setItem(LOG_COMPARE_RATIO_KEY, String(Math.round(current * 10) / 10));
        } catch {
          /* ignore */
        }
      }
    );
  }

  function resetCompareRatio() {
    setCompareRatio(50);
    try {
      localStorage.removeItem(LOG_COMPARE_RATIO_KEY);
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    invoke<{ id: number; name: string }[]>("list_hosts")
      .then((list) => setHosts(list.map((h) => ({ id: h.id, name: h.name }))))
      .catch(() => {});
  }, []);

  useEffect(() => {
    setSecondHostId(null);
  }, [hostId]);

  const secondId = secondHostId ?? hostId;
  const secondName = hosts.find((h) => h.id === secondId)?.name ?? hostName;

  return (
    <div ref={shellRef} className={"logv-shell" + (split ? " split" : "")}>
      <LogPane
        key={`a-${hostId}`}
        hostId={hostId}
        hostName={hostName}
        onToast={onToast}
        style={split ? { flex: `0 0 calc(${compareRatio}% - 3px)` } : undefined}
        toolbarExtra={
          <button
            className={"logv-toggle" + (split ? " on" : "")}
            title="并排对比另一份日志（可切换主机/日期/文件）"
            onClick={() => setSplit((v) => !v)}
          >
            对比
          </button>
        }
      />
      {split && (
        <>
          <div
            className="pane-resizer vertical logv-compare-resizer"
            role="separator"
            aria-orientation="vertical"
            title="拖拽调整左右日志窗格宽度，双击恢复均分"
            onPointerDown={beginCompareResize}
            onDoubleClick={resetCompareRatio}
          />
          <LogPane
            key={`b-${secondId}`}
            hostId={secondId}
            hostName={secondName}
            onToast={onToast}
            style={{ flex: "1 1 0" }}
            toolbarExtra={
              <div className="logv-compare-tools">
                <select
                  className="logv-select logv-host-pick"
                  title="选择对比主机"
                  value={secondId}
                  onChange={(e) => setSecondHostId(Number(e.target.value))}
                >
                  {(hosts.length ? hosts : [{ id: hostId, name: hostName }]).map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </select>
                <button className="logv-icon" title="关闭对比窗格" onClick={() => setSplit(false)}>
                  ×
                </button>
              </div>
            }
          />
        </>
      )}
    </div>
  );
}