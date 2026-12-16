import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FsEntry, formatSize } from "./FsTypes";
import CtxIcon from "./CtxIcon";

type Level = "ERROR" | "WARN" | "INFO" | "DEBUG" | "OTHER";

const LEVELS: Level[] = ["ERROR", "WARN", "INFO", "DEBUG", "OTHER"];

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

export default function LogViewer({
  hostId,
  hostName,
  onToast,
}: {
  hostId: number;
  hostName: string;
  onToast: (text: string, ok?: boolean) => void;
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
  const [follow, setFollow] = useState(true);
  const [lines, setLines] = useState(500);
  const [levels, setLevels] = useState<Set<Level>>(new Set(LEVELS));
  const [keyword, setKeyword] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [wrap, setWrap] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);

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

  /** 刷新：重新列目录并重新读取当前文件 */
  async function refreshDir() {
    const p = dir || root || dirInput.trim();
    const ok = await listDir(p);
    if (ok && selected) tail(selected);
  }

  async function tail(p: string) {
    if (!p) return;
    setLoading(true);
    setErr("");
    try {
      const text = await invoke<string>("log_tail", { hostId, path: p, lines });
      setContent(text);
    } catch (e: any) {
      setErr(String(e));
    } finally {
      setLoading(false);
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
    tail(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, lines]);

  const archive = isArchivePath(selected);
  useEffect(() => {
    if (archive) setFollow(false);
  }, [archive]);

  useEffect(() => {
    if (!follow || !selected) return;
    const t = window.setInterval(() => tail(selected), 3000);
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

  const parsed = useMemo(() => {
    const rows = content.split(/\r?\n/);
    return rows
      .map((line, i) => ({ i, line, level: detectLevel(line) }))
      .filter((r) => levels.has(r.level))
      .filter((r) => (matcher ? matcher.test(r.line) : true));
  }, [content, levels, matcher]);

  const visible = parsed;

  useEffect(() => {
    if (autoScroll && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [content, autoScroll, visible.length]);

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

  return (
    <div className="logv">
      <div className="logv-side">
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
              title="切换 logs 下的日期目录"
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

      <div className="logv-main">
        <div className="logv-toolbar">
          <div className="logv-fileinfo">
            <span className="logv-title" title={selected}>
              {selected ? selected.split("/").pop() : "选择日志文件"}
            </span>
            {archive && <span className="logv-arch">压缩预览</span>}
            <span className="logv-meta">{formatSize(totalSize)}</span>
          </div>
          <label
            className={"logv-chk" + (archive ? " disabled" : "")}
            title={archive ? "压缩文件为静态预览，不自动跟随" : "每 3 秒自动跟随"}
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
          <button className="logv-icon" title="刷新日志" onClick={() => tail(selected)}>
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
        </div>

        {err && <div className="fp-tip err">{err}</div>}
        {keyword && matcher == null && (
          <div className="fp-tip err">正则表达式无效</div>
        )}

        <div className="logv-body" ref={bodyRef}>
          {loading && !content && <div className="fp-tip">读取中…</div>}
          {!loading && !err && visible.length === 0 && (
            <div className="fp-tip">{content ? "当前过滤条件下没有匹配行" : "暂无内容"}</div>
          )}
          {visible.map((r) => (
            <div className={"log-line " + r.level.toLowerCase() + (wrap ? " wrap" : "")} key={r.i}>
              <span className="log-gutter">{r.i + 1}</span>
              <span className={"log-text" + (wrap ? " wrap" : "")}>{renderLogLine(r.line)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
