import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { CanvasAddon } from "@xterm/addon-canvas";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cleanConnectError } from "./connectError";
import { highlightTermData } from "./termHighlight";
import "@xterm/xterm/css/xterm.css";

interface Props {
  sessionId: string;
  hostId: number;
  hostName?: string;
  password?: string | null;
  active: boolean;
  visible?: boolean;
  startupCommands?: string;
  reconnectSignal?: number;
  onClosed: (sessionId: string) => void;
  onConnected?: () => void;
  onFailed?: (message: string) => void;
  onToast?: (text: string, ok?: boolean) => void;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const FONT_KEY = "sshtools.termFontSize.v1";
const FONT_MIN = 10;
const FONT_MAX = 22;
const FONT_DEFAULT = 13;

function loadFontSize() {
  try {
    const n = Number(localStorage.getItem(FONT_KEY));
    if (Number.isFinite(n) && n >= FONT_MIN && n <= FONT_MAX) return Math.round(n);
  } catch {
    // localStorage 不可用时使用默认字号
  }
  return FONT_DEFAULT;
}

export default function TerminalView({
  sessionId,
  hostId,
  hostName,
  password,
  active,
  visible = true,
  startupCommands,
  reconnectSignal,
  onClosed,
  onConnected,
  onFailed,
  onToast,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const fitFrameRef = useRef<number | null>(null);
  const connectRef = useRef<(() => Promise<void>) | null>(null);
  const reconnectRef = useRef<(() => void) | null>(null);
  const lastReconnectRef = useRef(reconnectSignal ?? 0);
  const [closedInfo, setClosedInfo] = useState<{ reason: string; at: Date } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const termActiveRef = useRef(active);
  termActiveRef.current = active;
  const startupCommandsRef = useRef(startupCommands ?? "");
  startupCommandsRef.current = startupCommands ?? "";
  const [reconnecting, setReconnecting] = useState(false);
  const [zoomHint, setZoomHint] = useState<string | null>(null);
  const [broadcastOn, setBroadcastOn] = useState(false);
  const broadcastRef = useRef(false);
  const initialFontSize = useRef(loadFontSize()).current;
  const zoomTimerRef = useRef<number | null>(null);
  const selectionBeforeMenuRef = useRef("");

  // 终端广播：一次键入同步到工作区里所有已打开的终端（主控 + 各子板同时执行）
  useEffect(() => {
    const apply = (on: boolean) => {
      broadcastRef.current = on;
      setBroadcastOn(on);
    };
    if (typeof (window as any).__sshtoolsBroadcast === "boolean") {
      apply((window as any).__sshtoolsBroadcast);
    }
    const onToggle = (e: Event) => apply(!!(e as CustomEvent).detail?.on);
    const onBroadcastData = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (!broadcastRef.current || !d || d.from === sessionId || typeof d.data !== "string") return;
      if (termRef.current && termRef.current.buffer.active.viewportY < termRef.current.buffer.active.baseY) {
        termRef.current.scrollToBottom();
      }
      invoke("ssh_write", { sessionId, data: d.data }).catch(() => {});
    };
    window.addEventListener("sshtools:broadcast", onToggle);
    window.addEventListener("sshtools:broadcast-data", onBroadcastData);
    return () => {
      window.removeEventListener("sshtools:broadcast", onToggle);
      window.removeEventListener("sshtools:broadcast-data", onBroadcastData);
    };
  }, [sessionId]);

  const stamp = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  // 终端行列必须和可见区域严格对上：
  // FitAddon 用父元素 offsetWidth 估格子数，遇到 letterSpacing / 小数格宽会多算 1~2 列，
  // 终端就比容器宽，最右一列被裁掉、远端以为还能多打几个字符（行尾挤在一起、内容跑到屏幕外）。
  // 这里按真实渲染出的格子尺寸（.xterm-screen 宽 / cols）自己算一次，只在必要时 resize，
  // 避免反复 fit 造成画面重排（行被打断 = 看着像“错行”）。
  const measureFit = () => {
    const term = termRef.current;
    const el = hostRef.current;
    if (!term || !el) return null;
    if (el.clientWidth === 0 || el.clientHeight === 0) return null;
    const cs = getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const screen = el.querySelector(".xterm-screen") as HTMLElement | null;
    const viewport = el.querySelector(".xterm-viewport") as HTMLElement | null;
    const rowEl = el.querySelector(".xterm-rows > div") as HTMLElement | null;
    const cellW = screen && term.cols > 0 ? screen.getBoundingClientRect().width / term.cols : 0;
    // DOM 渲染可以量行元素；Canvas 没有这些行元素，直接由屏幕高度 / 行数取得真实行高。
    const cellH = rowEl
      ? rowEl.getBoundingClientRect().height
      : screen && term.rows > 0
        ? screen.getBoundingClientRect().height / term.rows
        : 0;
    // clientWidth 不含原生滚动条；只算 host 内宽会让 screen 伸到滚动条下面。
    const scrollbarW = viewport ? Math.max(0, viewport.offsetWidth - viewport.clientWidth) : 0;
    const availW = el.clientWidth - padX - scrollbarW;
    const availH = el.clientHeight - padY;
    if (cellW <= 0 || cellH <= 0 || availW <= 0 || availH <= 0) return null;
    return {
      cols: Math.max(2, Math.floor(availW / cellW)),
      rows: Math.max(1, Math.floor(availH / cellH)),
    };
  };

  const fitTerm = () => {
    const term = termRef.current;
    const fit = fitRef.current;
    const el = hostRef.current;
    if (!term || !fit || !el) return false;
    if (el.clientWidth === 0 || el.clientHeight === 0) return false;
    try {
      const target = measureFit();
      if (target) {
        if (target.cols !== term.cols || target.rows !== term.rows) {
          term.resize(target.cols, target.rows);
        }
      } else {
        // 还没渲染出屏幕（首次挂载等），退回 FitAddon
        fit.fit();
      }
      term.scrollToBottom();
      return true;
    } catch {
      return false;
    }
  };

  const scheduleFit = () => {
    if (fitFrameRef.current !== null) cancelAnimationFrame(fitFrameRef.current);
    fitFrameRef.current = requestAnimationFrame(() => {
      fitFrameRef.current = null;
      if (!fitTerm()) {
        fitFrameRef.current = requestAnimationFrame(() => {
          fitFrameRef.current = null;
          fitTerm();
        });
      }
    });
  };

  useEffect(() => {
    const term = new Terminal({
      fontSize: initialFontSize,
      fontFamily:
        '"Cascadia Code", "Cascadia Mono", "Consolas", "Microsoft YaHei UI", monospace',
      fontWeight: "400",
      fontWeightBold: "600",
      letterSpacing: 0.2,
      lineHeight: 1.3,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      scrollback: 5000,
      scrollOnUserInput: true,
      allowProposedApi: true,
      convertEol: false,
      drawBoldTextInBrightColors: true,
      theme: {
        background: "#fdfcf9",
        foreground: "#27323b",
        cursor: "#1f2933",
        cursorAccent: "#fdfcf9",
        selectionBackground: "rgba(15, 124, 110, 0.16)",
        black: "#27323b",
        red: "#b42318",
        green: "#147a52",
        yellow: "#a15c00",
        blue: "#2557b0",
        magenta: "#7a4b8a",
        cyan: "#0e7490",
        white: "#5f6b73",
        brightBlack: "#8a918f",
        brightRed: "#dc2626",
        brightGreen: "#15803d",
        brightYellow: "#c2410c",
        brightBlue: "#1d4ed8",
        brightMagenta: "#7e22ce",
        brightCyan: "#0891b2",
        brightWhite: "#1f2933",
      },
    });
    const fit = new FitAddon();
    fitRef.current = fit;
    termRef.current = term;
    term.loadAddon(fit);
    term.open(hostRef.current!);
    // DOM 渲染器会把光标作为文本行中的一个 span，连续输入时可能出现 c|l 的顺序错乱。
    // Canvas 渲染器按终端缓冲区列坐标同时绘制字符与光标，输入、选中和高亮共用同一套格位。
    let canvasAddon = new CanvasAddon();
    term.loadAddon(canvasAddon);
    let lastDpr = window.devicePixelRatio;
    const reloadCanvasForDpr = () => {
      if (window.devicePixelRatio === lastDpr) return;
      lastDpr = window.devicePixelRatio;
      // Canvas 的位图像素比不会像 DOM 一样随系统自动重排；跨显示器时需重建渲染层。
      canvasAddon.dispose();
      canvasAddon = new CanvasAddon();
      term.loadAddon(canvasAddon);
    };

    // 字体加载完后按真实宽度/高度 fit；后续容器变化由 ResizeObserver 接管
    scheduleFit();
    const fontsReady = (document as any).fonts?.ready;
    if (fontsReady && typeof fontsReady.then === "function") {
      fontsReady.then(scheduleFit).catch(() => {});
    }

    // 订阅事件（先等注册完成，再发起连接，避免首屏提示符比监听先到而丢失）
    let unData: (() => void) | null = null;
    let unClosed: (() => void) | null = null;
    let connected = false;
    let disposed = false;

    const dataP = listen<{ sessionId: string; data: string }>("ssh:data", (e) => {
      if (e.payload.sessionId !== sessionId) return;
      const follow =
        term.buffer.active.viewportY >= term.buffer.active.baseY;
      term.write(highlightTermData(b64ToBytes(e.payload.data)), () => {
        if (follow) term.scrollToBottom();
      });
    });
    const closedP = listen<{ sessionId: string; reason: string }>("ssh:closed", (e) => {
      if (disposed || e.payload.sessionId !== sessionId) return;
      connected = false;
      setClosedInfo({ reason: cleanConnectError(e.payload.reason) || "连接已断开", at: new Date() });
      onClosed(sessionId);
    });

    let connecting = false;
    let pendingReconnect = false;
    let startupGen = 0;
    const runStartupCommands = async (gen: number, lines: string[]) => {
      for (const line of lines) {
        if (!connected || disposed || gen !== startupGen) return;
        try {
          await invoke("ssh_write", { sessionId, data: line + "\r" });
        } catch {
          return;
        }
        await new Promise((r) => window.setTimeout(r, 180));
      }
    };
    const runConnect = async () => {
      if (disposed) return;
      if (connecting) {
        // 已连接时的重连请求与正在进行的握手错开；首次握手进行中则无需重复连
        if (connected) pendingReconnect = true;
        return;
      }
      connecting = true;
      const gen = ++startupGen;
      try {
        const sid = await invoke<string>("ssh_connect", {
          hostId,
          sessionId,
          password: password ?? null,
          cols: term.cols || 80,
          rows: term.rows || 24,
        });
        if (disposed) {
          invoke("ssh_close", { sessionId }).catch(() => {});
          return;
        }
        connected = true;
        if (sid !== sessionId) {
          term.writeln(`\r\n\x1b[31m会话标识不一致：${sid}\x1b[0m`);
        }
        if (term.cols && term.rows) {
          invoke("ssh_resize", { sessionId, cols: term.cols, rows: term.rows }).catch(
            () => {}
          );
        }
        term.focus();
        scheduleFit();
        term.scrollToBottom();
        setClosedInfo(null);
        onConnected?.();
        // 终端启动后自动执行主机配置的启动命令（每行一条）
        const startupLines = startupCommandsRef.current
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (startupLines.length) {
          window.setTimeout(() => {
            void runStartupCommands(gen, startupLines);
          }, 420);
        }
      } catch (e) {
        if (disposed) return;
        connected = false;
        setClosedInfo({ reason: cleanConnectError(String(e)), at: new Date() });
        onFailed?.(String(e));
      } finally {
        connecting = false;
        if (!disposed) setReconnecting(false);
        if (pendingReconnect && !disposed) {
          pendingReconnect = false;
          setReconnecting(true);
          window.setTimeout(() => { void runConnect(); }, 0);
        }
      }
    };
    connectRef.current = runConnect;

    Promise.all([dataP, closedP])
      .then(([dataUn, closedUn]) => {
        unData = dataUn;
        unClosed = closedUn;
        if (disposed) {
          dataUn();
          closedUn();
          return;
        }
        return runConnect();
      })
      .catch((e) => {
        if (disposed) return;
        setClosedInfo({ reason: cleanConnectError(String(e)), at: new Date() });
        onFailed?.(String(e));
      });

    // 防止 Ctrl+Shift+V 自定义粘贴后，WebView 仍触发原生 paste 事件导致粘贴两份
    let suppressNativePaste = false;
    let suppressNativePasteTimer = 0;
    let pasteInFlight = false;
    const blockNextNativePaste = () => {
      suppressNativePaste = true;
      window.clearTimeout(suppressNativePasteTimer);
      suppressNativePasteTimer = window.setTimeout(() => {
        suppressNativePaste = false;
      }, 150);
    };
    const onNativePasteCapture = (ev: ClipboardEvent) => {
      if (!suppressNativePaste) return;
      suppressNativePaste = false;
      window.clearTimeout(suppressNativePasteTimer);
      ev.preventDefault();
      ev.stopPropagation();
    };
    hostRef.current?.addEventListener("paste", onNativePasteCapture, true);
    // 右键菜单项点击会使 xterm 选区失焦/清空，打开菜单时先记下当时选中的文本
    const saveSelectionForMenu = () => {
      selectionBeforeMenuRef.current = term.getSelection();
    };
    hostRef.current?.addEventListener("contextmenu", saveSelectionForMenu, true);

    const pasteFromClipboard = () => {
      if (pasteInFlight) return;
      pasteInFlight = true;
      // 右键菜单粘贴/快捷键粘贴后，确保焦点留在终端，后续输入无需再点一次光标
      term.focus();
      invoke<string>("clipboard_get")
        .then((t) => {
          if (typeof t === "string" && t.length > 0) {
            term.focus();
            term.paste(t);
            onToast?.("已粘贴");
          } else {
            onToast?.("剪贴板为空", false);
          }
        })
        .catch(() => onToast?.("粘贴失败", false))
        .finally(() => {
          pasteInFlight = false;
          term.focus();
        });
    };

    // Ctrl+Shift+C / Ctrl+Shift+V / Ctrl+Shift+L 交给应用层（xterm 默认会吞掉）
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "c" && term.hasSelection()) {
        ev.preventDefault();
        invoke("clipboard_set", { text: term.getSelection() })
          .then(() => onToast?.("已复制"))
          .catch(() => onToast?.("复制失败", false));
        term.focus();
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "v") {
        ev.preventDefault();
        blockNextNativePaste();
        pasteFromClipboard();
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === "l") {
        ev.preventDefault();
        term.clear();
        term.focus();
        return false;
      }
      return true;
    });

    const onTermCopy = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail;
      if (detail?.sessionId !== sessionId) return;
      const sel = term.getSelection() || selectionBeforeMenuRef.current;
      if (sel) {
        selectionBeforeMenuRef.current = "";
        invoke("clipboard_set", { text: sel })
          .then(() => onToast?.("已复制"))
          .catch(() => onToast?.("复制失败", false))
          .finally(() => term.focus());
      } else {
        onToast?.("没有选中内容", false);
        term.focus();
      }
    };
    const onTermPaste = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail;
      if (detail?.sessionId !== sessionId) return;
      pasteFromClipboard();
    };
    const onTermClear = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail;
      if (detail?.sessionId !== sessionId) return;
      term.clear();
      term.focus();
    };
    const onTermRun = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId: string; command: string }>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      const command = detail.command.trim();
      if (!command) return;
      if (!connected) {
        term.writeln("\r\n\x1b[33m[终端尚未连接]\x1b[0m");
        return;
      }
      if (term.buffer.active.viewportY < term.buffer.active.baseY) {
        term.scrollToBottom();
      }
      term.focus();
      // 只填入当前提示符，不追加回车；由用户确认后自行执行
      term.input(command, true);
    };
    window.addEventListener("sshtools:term-copy", onTermCopy);
    window.addEventListener("sshtools:term-paste", onTermPaste);
    window.addEventListener("sshtools:term-clear", onTermClear);
    window.addEventListener("sshtools:term-run", onTermRun);

    const startReconnect = () => {
      // 只有当前可见的终端标签允许主动重连，隐藏会话不能跟着被一起重连
      if (!visibleRef.current || !termActiveRef.current) return;
      if (connected || connecting || disposed) return;
      setReconnecting(true);
      setClosedInfo(null);
      connectRef.current?.();
    };
    reconnectRef.current = startReconnect;

    const onAnyKey = (ev: KeyboardEvent) => {
      if (connected || ev.ctrlKey || ev.altKey || ev.metaKey) return;
      startReconnect();
    };
    hostRef.current?.addEventListener("keydown", onAnyKey, true);

    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey || ev.deltaY === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      const current = term.options.fontSize ?? FONT_DEFAULT;
      const next = Math.max(FONT_MIN, Math.min(FONT_MAX, current + (ev.deltaY < 0 ? 1 : -1)));
      if (next === current) return;
      term.options.fontSize = next;
      try {
        localStorage.setItem(FONT_KEY, String(next));
      } catch {
        // 存不下时只在当前窗口生效
      }
      setZoomHint(`字号 ${next}px`);
      if (zoomTimerRef.current) window.clearTimeout(zoomTimerRef.current);
      zoomTimerRef.current = window.setTimeout(() => setZoomHint(null), 1400);
      scheduleFit();
    };
    hostRef.current?.addEventListener("wheel", onWheel, { passive: false });

    const dataSub = term.onData((data) => {
      // 断线后第一次按键用于重连，不把按键内容发出去
      if (!connected) {
        startReconnect();
        return;
      }
      // 输入时始终回到提示符所在的行，避免在底部之外盲打
      if (term.buffer.active.viewportY < term.buffer.active.baseY) {
        term.scrollToBottom();
      }
      invoke("ssh_write", { sessionId, data }).catch(() => {});
      if (broadcastRef.current) {
        window.dispatchEvent(
          new CustomEvent("sshtools:broadcast-data", {
            detail: { from: sessionId, data },
          })
        );
      }
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (connected) invoke("ssh_resize", { sessionId, cols, rows }).catch(() => {});
    });

    const ro = new ResizeObserver(() => {
      // RO 回调本身就在布局之后，直接量、直接改，不再等下一帧，
      // 避免某些情况下（窗口最小化恢复、切显示器）请求的帧没来，尺寸就一直停在旧值。
      reloadCanvasForDpr();
      fitTerm();
    });
    if (hostRef.current) ro.observe(hostRef.current);

    const onWinResize = () => {
      reloadCanvasForDpr();
      scheduleFit();
    };
    window.addEventListener("resize", onWinResize);
    // 窗口重新获得焦点、切回可见、换显示器（DPR 变化）时都重新对一次尺寸，
    // 这几种情况下容器像素没变但渲染比例变了，容易留下“终端比可见区域宽”的残局。
    const onFocus = () => scheduleFit();
    const onVisible = () => {
      if (!document.hidden) scheduleFit();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    let mq: MediaQueryList | null = null;
    const watchDpr = () => {
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener?.("change", onDpr);
    };
    const onDpr = () => {
      mq?.removeEventListener?.("change", onDpr);
      reloadCanvasForDpr();
      scheduleFit();
      watchDpr();
    };
    watchDpr();

    // 兜底巡检：换缩放/换显示器/窗口被移动这类变化不一定触发 ResizeObserver，
    // 每 1.5 秒对一次尺寸，只有真的不一致才重排，正常情况零动作（不打断用户滚动）。
    const fitWatchdog = window.setInterval(() => {
      if (disposed) return;
      if (window.devicePixelRatio !== lastDpr) {
        reloadCanvasForDpr();
        fitTerm();
        return;
      }
      const term = termRef.current;
      const target = measureFit();
      if (!term || !target) return;
      if (target.cols !== term.cols || target.rows !== term.rows) fitTerm();
    }, 1500);

    return () => {
      disposed = true;
      window.clearInterval(fitWatchdog);
      if (fitFrameRef.current !== null) cancelAnimationFrame(fitFrameRef.current);
      window.removeEventListener("resize", onWinResize);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      mq?.removeEventListener?.("change", onDpr);
      ro.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      unData?.();
      unClosed?.();
      window.removeEventListener("sshtools:term-copy", onTermCopy);
      window.removeEventListener("sshtools:term-paste", onTermPaste);
      window.removeEventListener("sshtools:term-clear", onTermClear);
      window.removeEventListener("sshtools:term-run", onTermRun);
      hostRef.current?.removeEventListener("paste", onNativePasteCapture, true);
      hostRef.current?.removeEventListener("contextmenu", saveSelectionForMenu, true);
      window.clearTimeout(suppressNativePasteTimer);
      hostRef.current?.removeEventListener("keydown", onAnyKey, true);
      hostRef.current?.removeEventListener("wheel", onWheel);
      if (zoomTimerRef.current) window.clearTimeout(zoomTimerRef.current);
      connectRef.current = null;
      reconnectRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      invoke("ssh_close", { sessionId }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 外部请求重连：同一 sessionId 重新握手，保留终端历史输出
  useEffect(() => {
    const sig = reconnectSignal ?? 0;
    if (sig === lastReconnectRef.current) return;
    lastReconnectRef.current = sig;
    const term = termRef.current;
    if (!term) return;
    setClosedInfo(null);
    setReconnecting(true);
    term.scrollToBottom();
    connectRef.current?.();
  }, [reconnectSignal]);

  // 断线后整页任意按键都能重连（仅当前可见终端；隐藏会话不得一起吃按键重连）
  useEffect(() => {
    if (!active || !visible || !closedInfo) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']") && !target.closest(".term-host")) {
        return;
      }
      reconnectRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, visible, closedInfo]);

  // 从其他页面/会话标签切回终端时自动聚焦，避免每次还要点一下终端
  useEffect(() => {
    if (!active || !visible) return;
    const focusTerm = () => {
      const term = termRef.current;
      if (!term) return;
      scheduleFit();
      term.focus();
    };
    focusTerm();
    const raf = requestAnimationFrame(focusTerm);
    const timer = window.setTimeout(focusTerm, 80);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [active, visible]);

  return (
    <div className={"term-wrap" + (active ? "" : " hidden")}>
      <div className="term-host" ref={hostRef} />
      {active && reconnecting && (
        <div className="term-reconnect-hint" role="status" aria-live="polite">
          正在重新连接…
        </div>
      )}
      {active && zoomHint && <div className="term-zoom-hint">{zoomHint}</div>}
      {active && broadcastOn && (
        <div className="term-broadcast-badge" title="广播模式：键入内容会同步发送到其它已打开的终端">
          广播中
        </div>
      )}
      {active && closedInfo && (
        <div className="term-disconnected" role="button" tabIndex={0} onClick={() => reconnectRef.current?.()} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") reconnectRef.current?.(); }}>
          <div className="td-title">
            {hostName ? `${hostName} · ` : ""}连接已断开，按任意键或双击标签重连
          </div>
          <div className="td-sub">也可以双击左侧主机，或点这里立即重连</div>
          <div className="td-meta">断开时间：{stamp(closedInfo.at)}</div>
          <div className="td-reason">错误原因：{closedInfo.reason}</div>
        </div>
      )}
    </div>
  );
}
