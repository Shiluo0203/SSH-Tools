import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightActiveLine,
} from "@codemirror/view";
import {
  StreamLanguage,
  type LanguageSupport,
  foldGutter,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
  bracketMatching,
  foldKeymap,
} from "@codemirror/language";
import { openSearchPanel, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { redo, undo, history, defaultKeymap, historyKeymap } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { xml } from "@codemirror/lang-xml";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { c, cpp, java, csharp } from "@codemirror/legacy-modes/mode/clike";
import { go } from "@codemirror/legacy-modes/mode/go";
import { rust } from "@codemirror/legacy-modes/mode/rust";

export interface EditorTarget {
  mode: "local" | "remote";
  hostId?: number;
  path: string;
  name: string;
}

interface TextFile {
  name: string;
  content: string;
  size: number;
  eol: string;
  bom: boolean;
}

interface Props {
  target: EditorTarget;
  onClose: () => void;
  onSaved?: (size: number) => void;
  onToast: (text: string, ok?: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const IcSave = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 2.8h8.2l2.8 2.8v9.6h-11z" />
    <path d="M6 2.8v4h5v-4M6 15.2v-4.6h6v4.6" />
  </svg>
);
const IcUndo = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <path d="M6.2 5.2H4v-2" />
    <path d="M4.2 5.4a6 6 0 1 1 .1 7.2" />
  </svg>
);
const IcRedo = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <path d="M11.8 5.2H14v-2" />
    <path d="M13.8 5.4a6 6 0 1 0-.1 7.2" />
  </svg>
);
const IcFind = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <circle cx="7.4" cy="7.4" r="4.6" />
    <path d="M10.8 10.8l4 4" />
  </svg>
);
const IcWrap = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <path d="M2.8 4.5h12.4M2.8 8h8.4a2 2 0 1 1 0 4H8" />
    <path d="M9.8 10.8l-1.8 1.8 1.8 1.8M2.8 13.8h3.4" />
  </svg>
);
const IcClose = () => (
  <svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
    <path d="M4 4l10 10M14 4L4 14" />
  </svg>
);

function languageFor(name: string): Extension {
  const lower = name.toLowerCase();
  const ext = lower.includes(".") ? lower.split(".").pop() || "" : "";
  const lang = (x: Extension | LanguageSupport) => x as Extension;
  if (lower === "dockerfile") return StreamLanguage.define(dockerFile);
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
      return lang(javascript());
    case "jsx":
      return lang(javascript({ jsx: true }));
    case "ts":
      return lang(javascript({ typescript: true }));
    case "tsx":
      return lang(javascript({ typescript: true, jsx: true }));
    case "py":
    case "pyw":
      return lang(python());
    case "json":
    case "jsonc":
      return lang(json());
    case "html":
    case "htm":
    case "vue":
      return lang(html());
    case "css":
      return lang(css());
    case "scss":
    case "less":
      return lang(css());
    case "md":
    case "markdown":
      return lang(markdown());
    case "xml":
    case "svg":
    case "plist":
      return lang(xml());
    case "sql":
      return lang(sql());
    case "yaml":
    case "yml":
      return lang(yaml());
    case "sh":
    case "bash":
    case "zsh":
      return StreamLanguage.define(shell);
    case "ini":
    case "conf":
    case "cfg":
    case "properties":
    case "env":
    case "toml":
      return StreamLanguage.define(properties);
    case "c":
    case "h":
      return StreamLanguage.define(c);
    case "cc":
    case "cpp":
    case "cxx":
    case "hpp":
      return StreamLanguage.define(cpp);
    case "java":
      return StreamLanguage.define(java);
    case "cs":
      return StreamLanguage.define(csharp);
    case "go":
      return StreamLanguage.define(go);
    case "rs":
      return StreamLanguage.define(rust);
    default:
      return [];
  }
}

const editorTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "#ffffff",
      color: "#1f2933",
      fontSize: "12.5px",
    },
    ".cm-scroller": {
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      lineHeight: "1.65",
      overflow: "auto",
    },
    ".cm-content": { padding: "10px 0 22px", caretColor: "#0f7c6e" },
    ".cm-line": { padding: "0 14px 0 10px" },
    ".cm-gutters": {
      backgroundColor: "#f7f5f2",
      color: "#9aa3a0",
      border: "none",
      borderRight: "1px solid #efede8",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 9px 0 8px", minWidth: "32px" },
    ".cm-activeLine": { backgroundColor: "#f3f8f6" },
    ".cm-activeLineGutter": { backgroundColor: "#eaf2ef", color: "#0b5f54" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
      backgroundColor: "#d9ebe5",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#0f7c6e", borderLeftWidth: "1.5px" },
    "&.cm-focused": { outline: "none" },
    ".cm-panels": { backgroundColor: "#fbfaf8", color: "#3a444d" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid #e7e3dc" },
    ".cm-search": { padding: "8px 10px", gap: "6px", fontSize: "11.5px" },
    ".cm-search input": {
      border: "1px solid #ddd9d2",
      borderRadius: "6px",
      padding: "3px 7px",
      fontSize: "11.5px",
      outline: "none",
      background: "#fff",
    },
    ".cm-search input:focus": { borderColor: "#0f7c6e" },
    ".cm-search button": {
      border: "1px solid #ddd9d2",
      borderRadius: "6px",
      padding: "3px 8px",
      background: "#fff",
      color: "#4b555c",
      fontSize: "11.5px",
    },
    ".cm-search button:hover": { background: "#f2f0ec" },
    ".cm-search label": { fontSize: "11.5px", color: "#596168" },
    ".cm-button": { borderRadius: "6px" },
    ".cm-tooltip": { border: "1px solid #ddd9d2", borderRadius: "8px", boxShadow: "0 6px 18px rgba(35,42,48,.13)" },
  },
  { dark: false },
);

const editorPhrases = EditorState.phrases.of({
  "Go to line": "跳转到行",
  go: "跳转",
  Find: "查找",
  Replace: "替换",
  next: "下一个",
  previous: "上一个",
  all: "全部",
  "match case": "区分大小写",
  regexp: "正则",
  "by word": "全词匹配",
  replace: "替换",
  "replace all": "全部替换",
  close: "关闭",
  "current match": "当前匹配",
  "on line": "在行",
  "replaced match on line $": "已替换第 $ 行的匹配",
  "replaced $ matches": "已替换 $ 处匹配",
});

const editorSetup: Extension = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    ...foldKeymap,
  ]),
];

export default function EditorPanel({
  target,
  onClose,
  onSaved,
  onToast,
  onDirtyChange,
}: Props) {
  const [data, setData] = useState<TextFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [stats, setStats] = useState({ lines: 0, chars: 0 });
  const [size, setSize] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialRef = useRef("");
  const dirtyRef = useRef(false);
  const saveRef = useRef<() => void>(() => {});
  const closeRef = useRef<() => void>(() => {});
  const wrapComp = useMemo(() => new Compartment(), []);

  const notifyDirty = (v: boolean) => {
    if (dirtyRef.current === v) return;
    dirtyRef.current = v;
    setDirty(v);
    onDirtyChange?.(v);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setData(null);
    notifyDirty(false);
    const command = target.mode === "local" ? "local_read_text" : "sftp_read_text";
    invoke<TextFile>(command, {
      ...(target.mode === "remote" ? { hostId: target.hostId ?? 0 } : {}),
      path: target.path,
    })
      .then((res) => {
        if (cancelled) return;
        initialRef.current = res.content;
        setSize(res.size);
        setStats({
          lines: res.content.split("\n").length,
          chars: res.content.length,
        });
        setData(res);
      })
      .catch((e: any) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.mode, target.hostId, target.path]);

  useEffect(() => {
    if (!data || !hostRef.current) return;
    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        notifyDirty(update.state.doc.toString() !== initialRef.current);
        setStats({
          lines: update.state.doc.lines,
          chars: update.state.doc.length,
        });
      }
      if (update.selectionSet || update.docChanged) {
        const head = update.state.selection.main.head;
        const line = update.state.doc.lineAt(head);
        setCursor({ line: line.number, col: head - line.from + 1 });
      }
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: data.content,
        extensions: [
          editorSetup,
          editorPhrases,
          editorTheme,
          languageFor(data.name),
          wrapComp.of(wrap ? EditorView.lineWrapping : []),
          updateListener,
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                saveRef.current();
                return true;
              },
            },
            {
              key: "Mod-w",
              preventDefault: true,
              run: () => {
                closeRef.current();
                return true;
              },
            },
          ]),
        ],
      }),
      parent: hostRef.current,
    });
    viewRef.current = view;
    view.focus();
    setCursor({ line: 1, col: 1 });
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapComp.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap, wrapComp]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async () => {
    const view = viewRef.current;
    if (!view || !data || saving) return;
    setSaving(true);
    const content = view.state.doc.toString();
    try {
      const command = target.mode === "local" ? "local_write_text" : "sftp_write_text";
      const written = await invoke<number>(command, {
        ...(target.mode === "remote" ? { hostId: target.hostId ?? 0 } : {}),
        path: target.path,
        content,
        eol: data.eol,
        bom: data.bom,
      });
      initialRef.current = content;
      setSize(written);
      notifyDirty(false);
      onSaved?.(written);
      onToast(`已保存 ${target.name}`);
    } catch (e: any) {
      onToast(`保存失败：${e}`, false);
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = save;

  const requestClose = () => {
    if (dirtyRef.current) setConfirmClose(true);
    else doClose();
  };
  closeRef.current = requestClose;

  const doClose = () => {
    setConfirmClose(false);
    notifyDirty(false);
    onDirtyChange?.(false);
    onClose();
  };

  const runUndo = () => {
    if (viewRef.current) {
      undo(viewRef.current);
      viewRef.current.focus();
    }
  };
  const runRedo = () => {
    if (viewRef.current) {
      redo(viewRef.current);
      viewRef.current.focus();
    }
  };

  const plainLength = stats.chars;
  const lineCount = stats.lines;

  return (
    <section className="editor-panel" aria-label="文件编辑器">
      <div className="ed-head">
        <div className="ed-file">
          <span className="ed-file-dot" />
          <span className="ed-name" title={target.path}>
            {target.name}
          </span>
          {dirty && <span className="ed-dirty">未保存</span>}
          <span className="ed-badge">{target.mode === "remote" ? "远程" : "本地"}</span>
        </div>
        <div className="ed-tools">
          <button
            className="ed-save"
            onClick={save}
            disabled={saving || !dirty}
            title="保存（Ctrl+S）"
          >
            <IcSave />
            {saving ? "保存中" : "保存"}
          </button>
          <span className="ed-sep" />
          <button className="icon-btn" onClick={runUndo} title="撤销（Ctrl+Z）">
            <IcUndo />
          </button>
          <button className="icon-btn" onClick={runRedo} title="重做（Ctrl+Y）">
            <IcRedo />
          </button>
          <button
            className="icon-btn"
            onClick={() => {
              if (viewRef.current) openSearchPanel(viewRef.current);
            }}
            title="查找 / 替换（Ctrl+F）"
          >
            <IcFind />
          </button>
          <button
            className={"icon-btn" + (wrap ? " active" : "")}
            onClick={() => setWrap((v) => !v)}
            title={wrap ? "关闭自动换行" : "开启自动换行"}
          >
            <IcWrap />
          </button>
          <button className="icon-btn" onClick={requestClose} title="关闭（Ctrl+W）">
            <IcClose />
          </button>
        </div>
      </div>
      <div className="ed-path" title={target.path}>
        {target.path}
      </div>

      <div className="ed-body">
        {loading && <div className="ed-state">读取文件…</div>}
        {!loading && error && (
          <div className="ed-state err">
            <span>{error}</span>
            <button className="btn-ghost" onClick={doClose}>
              关闭
            </button>
          </div>
        )}
        {!loading && !error && data && <div className="ed-host" ref={hostRef} />}
        {confirmClose && (
          <div className="ed-confirm-mask">
            <div className="ed-confirm">
              <div className="ed-confirm-title">放弃未保存的修改？</div>
              <div className="ed-confirm-text">关闭后本次编辑内容不会保留。</div>
              <div className="ed-confirm-btns">
                <button className="btn-ghost" onClick={() => setConfirmClose(false)}>
                  继续编辑
                </button>
                <button className="btn-danger" onClick={doClose}>
                  放弃修改
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="ed-foot">
        <span>行 {cursor.line}，列 {cursor.col}</span>
        <span>{lineCount} 行</span>
        <span>{plainLength} 字符</span>
        <span className="ed-spacer" />
        <span>{size ? `${size} B` : ""}</span>
        <span>UTF-8</span>
        <span>{data?.eol ?? "LF"}</span>
      </div>
    </section>
  );
}
