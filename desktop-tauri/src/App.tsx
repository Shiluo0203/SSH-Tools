import { useEffect, useId, useMemo, useState, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke as rawInvoke } from "@tauri-apps/api/core";
import TerminalView from "./TerminalView";
import HostDialog, { HostInput, GroupLite } from "./HostDialog";
import SftpView from "./SftpView";
import LogViewer from "./LogViewer";
import MqttView from "./MqttView";
import BrokerDialog from "./BrokerDialog";
import CtxIcon from "./CtxIcon";
import QuickCommands from "./QuickCommands";
import TunnelDialog from "./TunnelDialog";
import TooltipLayer from "./TooltipLayer";
import ConfirmDialog from "./ConfirmDialog";
import InputDialog from "./InputDialog";
import BoardTemplateDialog from "./BoardTemplateDialog";
import TopologyDialog from "./TopologyDialog";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { cleanConnectError } from "./connectError";
import type { AuditRow, Host, Group, MqttBroker, Session } from "./types";

const TREE_WIDTH_KEY = "sshtools.layout.treeWidth.v1";
const TREE_MIN = 190;
const TREE_MAX = 420;

function readLayoutWidth(key: string, fallback: number, min: number, max: number) {
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isFinite(n) && n >= min && n <= max) return Math.round(n);
  } catch {
    // localStorage 不可用时用默认宽度
  }
  return fallback;
}

// Dev fallback：纯浏览器（vite dev server，无 tauri 运行时）下 invoke 会炸，
// 用 mock 数据让页面能渲染出来方便手动看布局。
const IS_DEV_BROWSER =
  !("__TAURI_INTERNALS__" in window) && !("__TAURI__" in window);

const DEV_MOCK_HOSTS: Host[] = [
  { id: 1, name: "bdca-dev", host: "192.168.1.100", port: 22, username: "bdca", authType: "password", groupId: 1, jumpChain: "[]", notes: "", startupCommands: "" },
  { id: 2, name: "prod-web01", host: "10.0.0.12", port: 22, username: "admin", authType: "private_key", groupId: 2, jumpChain: "[99]", notes: "线上 web 节点", startupCommands: "" },
  { id: 3, name: "测试机-win", host: "172.16.0.5", port: 22, username: "dev", authType: "password", groupId: null, jumpChain: "[]", notes: "", startupCommands: "" },
];
const DEV_MOCK_GROUPS: Group[] = [
  { id: 1, name: "开发环境" },
  { id: 2, name: "生产环境" },
];
const DEV_MOCK_BROKERS: MqttBroker[] = [
  { id: 1, name: "本地 MQTT", host: "localhost", port: 1883, username: "", notes: "测试用" },
];

async function invoke<T>(cmd: string, args?: Record<string, any>): Promise<T> {
  if (!IS_DEV_BROWSER) return rawInvoke<T>(cmd, args as any);
  // dev mock
  await new Promise((r) => setTimeout(r, 60));
  switch (cmd) {
    case "list_hosts": return DEV_MOCK_HOSTS as any;
    case "list_groups": return DEV_MOCK_GROUPS as any;
    case "list_brokers": return DEV_MOCK_BROKERS as any;
    case "ssh_connect": return `sdev_${Date.now().toString(36)}` as any;
    case "ssh_write": return undefined as any;
    case "ssh_resize": return undefined as any;
    case "ssh_close": return undefined as any;
    case "ssh_exec":
      // 返回假的设备状态（旧版 SAMPLE_CMD 输出格式）
      return [
        "grep -E '^cpu[0-9]* ' /proc/stat",
        "MemTotal:        32801868 kB",
        "MemAvailable:    18456234 kB",
        "/dev/nvme0n1p2 205113580 118453156 86560424 58% /",
        "1.42 0.98 0.65 2/315 3276",
        "3461231.52",
        "TZ x86_pkg_temp 45000",
        "TZ coretemp0 42000",
        "TZ coretemp1 43000",
        "PS AC  type=Battery temp=0 cap=72 status=Discharging",
        "HWM hwmon0 temp1_input 45000 Package id 0",
        "HWM hwmon1 temp1_input 62000 GPU Core",
        "1: lo    inet 127.0.0.1/8 brd 0.0.0.0/0 scope host ...",
        "2: eth0  inet 192.168.1.100/24 brd 192.168.1.255/24 scope global ...",
        "3: wlan0 inet 10.0.0.50/24 brd 10.0.0.255/24 scope global ...",
        "SSID BDCA-WiFi",
      ].join("\n") as any;
    case "save_host": return 999 as any;
    case "delete_host": return undefined as any;
    case "move_host": return undefined as any;
    case "create_group": return 999 as any;
    case "rename_group": return undefined as any;
    case "delete_group": return undefined as any;
    default: throw new Error(`dev mock: 未实现 command ${cmd}`);
  }
}

// 后端 HostInput 字段（camelCase）→ 前端 camelCase 对齐
type HostInputForm = HostInput;

// ==================== 类型 ====================

type HealthKind = "unknown" | "ok" | "fail" | "connecting";

interface HealthCache {
  [hostId: number]: HealthKind;
}

interface CommandItem {
  label: string;
  category: string;
  hint: string;
  icon: string;
  run: () => void;
}

// ==================== 工具 ====================

function _subsequence(haystack: string, needle: string): boolean {
  if (!needle) return true;
  const it = haystack.toLowerCase()[Symbol.iterator]();
  for (const ch of needle.toLowerCase()) {
    let nxt = it.next();
    let found = false;
    while (!nxt.done) {
      if (nxt.value === ch) {
        found = true;
        break;
      }
      nxt = it.next();
    }
    if (!found) return false;
  }
  return true;
}

// ==================== 图标 ====================

const IcChevron = ({ open }: { open: boolean }) => (
  <svg
    viewBox="0 0 12 12"
    width="10"
    height="10"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {open ? (
      <path d="M2.5 4.5 L6 8.5 L9.5 4.5" />
    ) : (
      <path d="M4.5 2.5 L8.5 6 L4.5 9.5" />
    )}
  </svg>
);

const IcSearch = () => (
  <svg
    viewBox="0 0 24 24"
    width="14"
    height="14"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
  >
    <circle cx="11" cy="11" r="7" />
    <line x1="16.5" y1="16.5" x2="21" y2="21" />
  </svg>
);

const IcClose = () => (
  <svg
    viewBox="0 0 12 12"
    width="10"
    height="10"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
  >
    <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
    <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
  </svg>
);

// ==================== 主组件 ====================

export default function App() {
  // --- 数据库状态 ---
  const [hosts, setHosts] = useState<Host[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [brokers, setBrokers] = useState<MqttBroker[]>([]);

  // --- UI 状态 ---
  const [keyword, setKeyword] = useState("");

  // --- 会话 ---
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSession, setActiveSession] = useState<string | null>(null);
  /** 左右分屏时固定在右侧的会话 id（null 表示单栏） */
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  // 每个会话的重连信号：自增后 TerminalView 会清屏并在同一 sessionId 上重新握手
  const [reconnects, setReconnects] = useState<Record<string, number>>({});
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{
    currentVersion: string;
    latestVersion: string;
    hasUpdate: boolean;
    releaseName: string;
    releaseNotes: string;
    htmlUrl: string;
    publishedAt: string;
    asset: { name: string; url: string; size: number } | null;
    platform: string;
  } | null>(null);
  const [updateError, setUpdateError] = useState("");
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateApplying, setUpdateApplying] = useState(false);
  const [updatePath, setUpdatePath] = useState("");
  const [updateStatus, setUpdateStatus] = useState("");
  /** 端口转发面板：记录当前打开的是哪台主机 */
  const [tunnelFor, setTunnelFor] = useState<{ hostId: number; name: string } | null>(null);
  const [topologyHostId, setTopologyHostId] = useState<number | null>(null);
  const [broadcastOn, setBroadcastOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem("sshtools.broadcast.v1") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    (window as any).__sshtoolsBroadcast = broadcastOn;
    try {
      localStorage.setItem("sshtools.broadcast.v1", broadcastOn ? "1" : "0");
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new CustomEvent("sshtools:broadcast", { detail: { on: broadcastOn } }));
  }, [broadcastOn]);

  // --- 健康状态（先全部 unknown，后面补真实检测） ---
  const [health, setHealth] = useState<HealthCache>({});
  // MQTT Broker 的真实连接状态：只有连上的 Broker 才显示绿点
  const [brokerConnected, setBrokerConnected] = useState<Record<number, boolean>>({});
  // 已连接主机的端口延迟（毫秒），每 5 秒刷新
  const [latencies, setLatencies] = useState<Record<number, number | null>>({});

  // 只探测当前已建立 SSH 会话的主机；同一主机多个会话只算一次
  const latencyTargets = (() => {
    const seen = new Set<number>();
    const out: Host[] = [];
    for (const s of sessions) {
      if (s.kind !== "ssh" || s.hostId == null || health[s.hostId] !== "ok" || seen.has(s.hostId)) continue;
      const h = hosts.find((x) => x.id === s.hostId);
      if (!h) continue;
      seen.add(h.id);
      out.push(h);
    }
    return out;
  })();
  const latencyKey = latencyTargets.map((h) => `${h.id}:${h.host}:${h.port}`).join("|");

  useEffect(() => {
    if (!latencyTargets.length) {
      setLatencies({});
      return;
    }
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      const pairs = await Promise.all(
        latencyTargets.map(async (h) => {
          try {
            const ms = await invoke<number>("ssh_latency", { hostId: h.id, password: null });
            return [h.id, ms] as const;
          } catch {
            return [h.id, null] as const;
          }
        })
      );
      if (cancelled) return;
      setLatencies(Object.fromEntries(pairs));
      // 上一次探测结束后再计时，网络繁忙时不会叠加多个 exec 探测抢占 SFTP 通道。
      timer = window.setTimeout(tick, 5000);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latencyKey]);

  // --- 命令面板 ---
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSel, setPaletteSel] = useState(0);

  // --- HostDialog / BrokerDialog / 右键菜单 / toast ---
  const [hostDialogOpen, setHostDialogOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostInputForm | null>(null);
  const [editingDefaultGroup, setEditingDefaultGroup] = useState<number | null>(null);
  const [brokerDialogOpen, setBrokerDialogOpen] = useState(false);
  const [editingBroker, setEditingBroker] = useState<MqttBroker | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [treeWidth, setTreeWidth] = useState(() =>
    readLayoutWidth(TREE_WIDTH_KEY, 252, TREE_MIN, TREE_MAX)
  );
  const [deviceOpen, setDeviceOpen] = useState(false);
  const resizeRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
  } | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(new Set());
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [boardTplOpen, setBoardTplOpen] = useState(false);
  const [boardTplHostId, setBoardTplHostId] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number; y: number;
    kind: "host" | "group" | "broker" | "tree" | "tab" | "tool" | "terminal" | "blank" | "input";
    hostId?: number;
    groupId?: number;
    brokerId?: number;
    sessionId?: string;
  } | null>(null);
  const inputElRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void | Promise<void>;
  } | null>(null);
  const [inputDialog, setInputDialog] = useState<{
    title: string;
    label?: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel?: string;
    onSubmit: (value: string) => boolean | Promise<boolean>;
  } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  function showToast(text: string, ok = true) {
    setToast({ text, ok });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }

  async function checkGithubUpdate() {
    if (updateChecking || updateDownloading) return;
    setUpdateChecking(true);
    setUpdateError("");
    setUpdateStatus("");
    setUpdatePath("");
    try {
      const info = await invoke<NonNullable<typeof updateInfo>>("github_check_update");
      setUpdateInfo(info);
      if (info.hasUpdate) {
        showToast(`发现新版本 v${info.latestVersion}`);
      } else {
        showToast(`当前已是最新版本 v${info.currentVersion}`);
      }
    } catch (e: any) {
      setUpdateError(String(e?.message ?? e));
    } finally {
      setUpdateChecking(false);
    }
  }

  async function downloadGithubUpdate() {
    const asset = updateInfo?.asset;
    if (!asset || updateDownloading) return;
    setUpdateDownloading(true);
    setUpdateError("");
    setUpdateStatus(`正在从 GitHub 下载 ${asset.name}…`);
    try {
      const path = await invoke<string>("download_github_update", {
        url: asset.url,
        fileName: asset.name,
      });
      setUpdatePath(path);
      setUpdateStatus(
        `更新包已下载：${path}。点击“立即更新”${updateInfo.platform === "windows" ? "重启并切换到新版本" : "打开系统安装器"}。`
      );
      showToast("更新包下载完成");
    } catch (e: any) {
      setUpdateError(String(e?.message ?? e));
      setUpdateStatus("");
    } finally {
      setUpdateDownloading(false);
    }
  }

  async function applyGithubUpdate() {
    if (!updatePath || updateApplying) return;
    setUpdateApplying(true);
    setUpdateError("");
    try {
      const msg = await invoke<string>("apply_update", { path: updatePath });
      setUpdateStatus(msg);
      showToast(msg);
    } catch (e: any) {
      setUpdateError(String(e?.message ?? e));
    } finally {
      setUpdateApplying(false);
    }
  }

  async function openReleasePage(url: string) {
    try {
      await invoke("open_external_url", { url });
    } catch (e: any) {
      setUpdateError(String(e?.message ?? e));
    }
  }

  // 资源树宽度拖动后短暂防抖写入，避免拖动过程中每一帧都写 localStorage
  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        localStorage.setItem(TREE_WIDTH_KEY, String(treeWidth));
      } catch {
        // localStorage 不可用时只在当前窗口生效
      }
    }, 160);
    return () => window.clearTimeout(t);
  }, [treeWidth]);

  function beginColumnResize(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const drag = { startX: e.clientX, startWidth: treeWidth, currentWidth: treeWidth };
    resizeRef.current = drag;
    document.body.classList.add("col-resizing");

    const onMove = (ev: PointerEvent) => {
      if (resizeRef.current !== drag) return;
      const width = Math.max(TREE_MIN, Math.min(TREE_MAX, drag.startWidth + ev.clientX - drag.startX));
      drag.currentWidth = width;
      setTreeWidth(width);
    };
    const finish = () => {
      resizeRef.current = null;
      document.body.classList.remove("col-resizing");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  async function reload() {
    try {
      const [h, g, b] = await Promise.all([
        invoke<Host[]>("list_hosts"),
        invoke<Group[]>("list_groups").catch(() => []),
        invoke<MqttBroker[]>("list_brokers").catch(() => []),
      ]);
      setHosts(h ?? []);
      setGroups(g ?? []);
      setBrokers(b ?? []);
    } catch (e: any) {
      showToast(`加载失败：${e}`, false);
    }
  }

  /** 导出团队配置包：主机结构、分组、路由方案、指令片段；默认剥离所有密码/私钥/口令 */
  async function exportConfigBundle() {
    try {
      const path = await saveDialog({
        defaultPath: `SSH-Tools-config-${new Date().toISOString().slice(0, 10)}.json`,
        filters: [{ name: "配置包 JSON", extensions: ["json"] }],
      });
      if (!path) return;
      let quickCommands: unknown = [];
      try {
        quickCommands = JSON.parse(localStorage.getItem("sshtools.quickCommands.v1") || "[]");
      } catch {
        quickCommands = [];
      }
      const bundle = {
        app: "SSH-Tools",
        version: 1,
        exportedAt: new Date().toISOString(),
        note: "配置包已剥离所有密码、私钥、私钥口令；导入后需重新填写凭据",
        groups: groups.map((g) => ({ name: g.name })),
        hosts: hosts.map((h) => ({
          id: h.id,
          name: h.name,
          host: h.host,
          port: h.port,
          username: h.username,
          authType: h.authType,
          groupId: h.groupId,
          groupName: groups.find((g) => g.id === h.groupId)?.name ?? "",
          jumpChain: h.jumpChain,
          routes: h.routes ?? "[]",
          notes: h.notes,
          startupCommands: h.startupCommands ?? "",
        })),
        brokers: brokers.map((b) => ({
          id: b.id,
          name: b.name,
          host: b.host,
          port: b.port,
          username: b.username,
          notes: b.notes,
        })),
        quickCommands,
      };
      await invoke("local_write_text", {
        path: String(path),
        content: JSON.stringify(bundle, null, 2),
        eol: "\n",
        bom: false,
      });
      showToast("已导出团队配置包（不含任何密码/私钥）");
    } catch (e: any) {
      showToast(`导出失败：${e}`, false);
    }
  }

  /** 导入团队配置包：按分组名/主机地址去重，不覆盖已有凭据，指令片段合并 */
  async function importConfigBundle() {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "配置包 JSON", extensions: ["json"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const file = await invoke<{ content: string }>("local_read_text", { path: String(picked) });
      const bundle = JSON.parse(file.content);
      if (!bundle || bundle.app !== "SSH-Tools" || !Array.isArray(bundle.hosts)) {
        showToast("不是有效的 SSH-Tools 配置包", false);
        return;
      }
      const groupMap = new Map<string, number>();
      for (const g of groups) groupMap.set(g.name, g.id);
      for (const bg of Array.isArray(bundle.groups) ? bundle.groups : []) {
        const name = String(bg?.name ?? "").trim();
        if (!name || groupMap.has(name)) continue;
        const id = await invoke<number>("create_group", { name });
        groupMap.set(name, id);
      }
      const keyOf = (h: any) => `${String(h.name ?? "")}|${String(h.host ?? "")}|${String(h.username ?? "")}`;
      const existingByKey = new Map<string, Host>();
      for (const h of hosts) existingByKey.set(keyOf(h), h);
      const idMap = new Map<number, number>();
      const canUpdate = new Set<number>(hosts.map((h) => h.id));
      let hostAdded = 0;
      for (const bh of bundle.hosts) {
        const name = String(bh.name ?? "").trim();
        const host = String(bh.host ?? "").trim();
        const username = String(bh.username ?? "").trim();
        if (!name || !host || !username) continue;
        const existed = existingByKey.get(keyOf(bh));
        if (existed) {
          idMap.set(Number(bh.id), existed.id);
          continue;
        }
        const groupId = bh.groupName ? groupMap.get(String(bh.groupName)) ?? null : null;
        const newId = await invoke<number>("save_host", {
          input: {
            id: null,
            name,
            host,
            port: Number(bh.port) || 22,
            username,
            authType: bh.authType === "private_key" || bh.authType === "agent" ? bh.authType : "password",
            password: "",
            privateKey: "",
            passphrase: "",
            jumpChain: "[]",
            routes: typeof bh.routes === "string" ? bh.routes : "[]",
            groupId,
            notes: String(bh.notes ?? ""),
            startupCommands: String(bh.startupCommands ?? ""),
          },
        });
        idMap.set(Number(bh.id), newId);
        canUpdate.add(newId);
        hostAdded += 1;
      }
      // 第二遍映射跳板 ID（前向引用也能连上）；凭据留空会保留原值
      for (const bh of bundle.hosts) {
        const newId = idMap.get(Number(bh.id));
        if (!newId) continue;
        let ids: number[] = [];
        try {
          const arr = JSON.parse(String(bh.jumpChain ?? "[]"));
          if (Array.isArray(arr)) ids = arr.map(Number).filter((n) => idMap.has(n)).map((n) => idMap.get(n)!);
        } catch {
          ids = [];
        }
        if (!canUpdate.has(newId)) continue;
        const groupId = bh.groupName ? groupMap.get(String(bh.groupName)) ?? null : null;
        await invoke("save_host", {
          input: {
            id: newId,
            name: String(bh.name),
            host: String(bh.host),
            port: Number(bh.port) || 22,
            username: String(bh.username),
            authType: bh.authType === "private_key" || bh.authType === "agent" ? bh.authType : "password",
            password: "",
            privateKey: "",
            passphrase: "",
            jumpChain: JSON.stringify(ids),
            routes: typeof bh.routes === "string" ? bh.routes : "[]",
            groupId,
            notes: String(bh.notes ?? ""),
            startupCommands: String(bh.startupCommands ?? ""),
          },
        });
      }
      let brokerAdded = 0;
      for (const bb of Array.isArray(bundle.brokers) ? bundle.brokers : []) {
        const name = String(bb.name ?? "").trim();
        const host = String(bb.host ?? "").trim();
        if (!name || !host) continue;
        if (brokers.some((b) => b.host === host && Number(b.port) === (Number(bb.port) || 1883))) continue;
        await invoke("save_broker", {
          input: {
            id: null,
            name,
            host,
            port: Number(bb.port) || 1883,
            scheme: "mqtt",
            clientId: "",
            username: String(bb.username ?? ""),
            password: "",
            keepalive: 60,
            protocol: "3.1.1",
            notes: String(bb.notes ?? ""),
          },
        });
        brokerAdded += 1;
      }
      if (Array.isArray(bundle.quickCommands) && bundle.quickCommands.length) {
        let local: any[] = [];
        try {
          local = JSON.parse(localStorage.getItem("sshtools.quickCommands.v1") || "[]");
        } catch {
          local = [];
        }
        const known = new Set(local.map((x) => `${x?.label ?? ""}|${x?.command ?? ""}`));
        for (const q of bundle.quickCommands) {
          if (q && typeof q.label === "string" && typeof q.command === "string") {
            const k = `${q.label}|${q.command}`;
            if (!known.has(k)) {
              local.push(q);
              known.add(k);
            }
          }
        }
        localStorage.setItem("sshtools.quickCommands.v1", JSON.stringify(local));
      }
      await reload();
      showToast(`配置包已导入：新增 ${hostAdded} 台主机、${brokerAdded} 个 Broker；请为新增主机填写凭据`);
    } catch (e: any) {
      showToast(`导入失败：${e}`, false);
    }
  }

  function openNewHostDialog(defaultGroupId: number | null = null) {
    setEditingHost(null);
    setEditingDefaultGroup(defaultGroupId);
    setHostDialogOpen(true);
  }
  function openEditHostDialog(h: Host) {
    setEditingHost({
      id: h.id, name: h.name, host: h.host, port: h.port,
      username: h.username, authType: h.authType as any,
      password: "", privateKey: "", passphrase: "",
      jumpChain: h.jumpChain, routes: h.routes ?? "[]", groupId: h.groupId, notes: h.notes,
      startupCommands: h.startupCommands ?? "",
    });
    setHostDialogOpen(true);
  }

  // --- 加载 ---
  useEffect(() => {
    Promise.all([
      invoke<Host[]>("list_hosts"),
      invoke<Group[]>("list_groups").catch(() => []),
      invoke<MqttBroker[]>("list_brokers").catch(() => []),
    ])
      .then(([h, g, b]) => {
        setHosts(h ?? []);
        setGroups(g ?? []);
        setBrokers(b ?? []);
      })
      .catch((e) => showToast(`加载失败：${e}`, false));
  }, []);

  // --- 全局快捷键（对齐 HexHub 的键位习惯，Windows 版） ---
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      // xterm 用一个隐藏 textarea 收键，不能把它当成普通输入框
      const inXterm =
        !!el?.closest?.(".xterm") || el?.classList?.contains("xterm-helper-textarea");
      const inCodeEditor = !!el?.closest?.(".cm-editor");
      const inField = ((tag === "INPUT" || tag === "TEXTAREA") || inCodeEditor) && !inXterm;

      // 日志页：选中字符后按 Ctrl+Shift+C 复制，不接管终端/输入框的复制
      if (mod && e.shiftKey && key === "c") {
        const sel = window.getSelection();
        const text = sel?.toString() ?? "";
        const node =
          sel?.anchorNode instanceof Element
            ? sel.anchorNode
            : sel?.anchorNode?.parentElement ?? null;
        if (text && node?.closest(".logv-body")) {
          e.preventDefault();
          e.stopPropagation();
          invoke("clipboard_set", { text })
            .then(() => showToast("已复制选中内容"))
            .catch(() => showToast("复制失败", false));
          return;
        }
      }

      if (key === "escape") {
        if (contextMenu) {
          e.preventDefault();
          setContextMenu(null);
          return;
        }
        if (shortcutsOpen) {
          e.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (aboutOpen) {
          e.preventDefault();
          setAboutOpen(false);
          return;
        }
        if (deviceOpen) {
          e.preventDefault();
          setDeviceOpen(false);
          return;
        }
        if (tunnelFor) {
          e.preventDefault();
          setTunnelFor(null);
          return;
        }
        if (pickerOpen) {
          e.preventDefault();
          setPickerOpen(false);
          return;
        }
      }
      if (mod && !e.shiftKey && key === "k") {
        e.preventDefault();
        setShortcutsOpen(false);
        setAboutOpen(false);
        setPaletteOpen(true);
        setPaletteQuery("");
        setPaletteSel(0);
        return;
      }
      if (mod && key === "/") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (mod && e.shiftKey && key === "d") {
        e.preventDefault();
        setDeviceOpen((v) => !v);
        return;
      }
      if (mod && e.shiftKey && key === "p") {
        const sess = sessions.find((s) => s.id === activeSession);
        if (sess && sess.kind === "ssh") {
          e.preventDefault();
          if (sess.activeTab !== "终端") {
            switchSessionTab(sess.id, "终端");
            window.setTimeout(() => {
              window.dispatchEvent(new Event("sshtools:quick-toggle"));
            }, 90);
          } else {
            window.dispatchEvent(new Event("sshtools:quick-toggle"));
          }
        }
        return;
      }
      if (paletteOpen || shortcutsOpen || aboutOpen) return;
      if (inField) return;

      if (mod && e.shiftKey && key === "f") {
        e.preventDefault();
        setPickerOpen(true);
        return;
      }
      if (mod && e.shiftKey && key === "r") {
        e.preventDefault();
        if (activeSession) reconnectSession(activeSession);
        return;
      }
      if (mod && !e.shiftKey && key === "w") {
        e.preventDefault();
        if (activeSession) closeSession(activeSession);
        return;
      }
      if (mod && e.shiftKey && key === "l") {
        e.preventDefault();
        window.dispatchEvent(
          new CustomEvent("sshtools:term-clear", {
            detail: { sessionId: activeSession },
          })
        );
        return;
      }
      if (e.altKey && !mod) {
        if (key === "n") {
          e.preventDefault();
          setPickerOpen(true);
          return;
        }
        if (key === "o") {
          e.preventDefault();
          if (activeSession) closeOtherSessions(activeSession);
          return;
        }
        if (key === "l") {
          e.preventDefault();
          if (activeSession) closeSideSessions(activeSession, "left");
          return;
        }
        if (key === "r") {
          e.preventDefault();
          if (activeSession) closeSideSessions(activeSession, "right");
          return;
        }
        if (key === "arrowleft") {
          e.preventDefault();
          cycleSession(-1);
          return;
        }
        if (key === "arrowright") {
          e.preventDefault();
          cycleSession(1);
          return;
        }
        if (/^[1-9]$/.test(key)) {
          const idx = Number(key) - 1;
          if (sessions[idx]) {
            e.preventDefault();
            setActiveSession(sessions[idx].id);
          }
          return;
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [sessions, activeSession, paletteOpen, shortcutsOpen, aboutOpen, pickerOpen, contextMenu, deviceOpen, tunnelFor]);

  // --- 过滤 ---
  const ft = keyword.trim().toLowerCase();

  const filteredHosts = useMemo(() => {
    if (!ft) return hosts;
    return hosts.filter(
      (h) =>
        h.name.toLowerCase().includes(ft) ||
        h.host.toLowerCase().includes(ft) ||
        (h.username ?? "").toLowerCase().includes(ft)
    );
  }, [hosts, ft]);

  const filteredBrokers = useMemo(() => {
    if (!ft) return brokers;
    return brokers.filter(
      (b) =>
        (b.name ?? "").toLowerCase().includes(ft) ||
        (b.host ?? "").toLowerCase().includes(ft)
    );
  }, [brokers, ft]);

  const grouped = useMemo(() => {
    const byGroup = new Map<number, Host[]>();
    for (const g of groups) byGroup.set(g.id, []);
    const ungrouped: Host[] = [];
    for (const h of filteredHosts) {
      if (h.groupId != null && byGroup.has(h.groupId)) {
        byGroup.get(h.groupId)!.push(h);
      } else {
        ungrouped.push(h);
      }
    }
    return { byGroup, ungrouped };
  }, [filteredHosts, groups]);

  // --- 连接（会话先落地，终端组件订阅事件后再真正握手，避免首屏输出丢失） ---
  function connect(host: Host) {
    const existed = sessions.find((s) => s.kind === "ssh" && s.hostId === host.id);
    if (existed) {
      setActiveSession(existed.id);
      setPickerOpen(false);
      return;
    }
    setHealth((prev) => ({ ...prev, [host.id]: "connecting" }));
    const sid = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    setSessions((prev) => [
      ...prev,
      {
        id: sid,
        title: host.name,
        kind: "ssh",
        hostId: host.id,
        password: null,
        tabs: ["终端", "SFTP", "日志"],
        activeTab: "终端",
      },
    ]);
    setActiveSession(sid);
    setPickerOpen(false);
  }

  function onSessionConnectResult(hostId: number, ok: boolean, message?: string) {
    setHealth((prev) => ({ ...prev, [hostId]: ok ? "ok" : "fail" }));
    if (!ok) {
      const target = hosts.find((h) => h.id === hostId);
      const label = target ? target.name : `主机 #${hostId}`;
      const reason = cleanConnectError(message);
      showToast(`连接失败：${label} · ${reason || "未知原因"}`, false);
    }
  }

  function closeSession(sid: string) {
    const target = sessions.find((s) => s.id === sid);
    const remaining = sessions.filter((s) => s.id !== sid);
    if (target?.kind === "mqtt") {
      invoke("mqtt_disconnect", { sessionId: sid }).catch(() => {});
    } else {
      invoke("ssh_close", { sessionId: sid }).catch(() => {});
    }
    setSessions(remaining);
    if (splitSessionId === sid || remaining.length < 2) setSplitSessionId(null);
    if (target?.kind === "ssh" && target.hostId != null && !remaining.some((s) => s.kind === "ssh" && s.hostId === target.hostId)) {
      setHealth((prev) => ({ ...prev, [target.hostId!]: "unknown" }));
      setLatencies((prev) => {
        const next = { ...prev };
        delete next[target.hostId!];
        return next;
      });
    }
    if (activeSession === sid) {
      setActiveSession(remaining.length ? remaining[remaining.length - 1].id : null);
    }
  }

  function reconnectSession(sid: string) {
    const s = sessions.find((x) => x.id === sid);
    if (!s) return;
    if (s.kind !== "ssh") {
      showToast("MQTT 会话请在连接页重新连接");
      return;
    }
    setActiveSession(sid);
    if (s.hostId != null) {
      setHealth((prev) => ({ ...prev, [s.hostId!]: "connecting" }));
    }
    setSessions((prev) =>
      prev.map((x) => (x.id === sid ? { ...x, activeTab: "终端" } : x))
    );
    setReconnects((prev) => ({ ...prev, [sid]: (prev[sid] || 0) + 1 }));
  }

  /** 双击主机：未打开就开，已打开就重连（断线后不必删标签） */
  function reconnectHost(h: Host) {
    const s = sessions.find((x) => x.kind === "ssh" && x.hostId === h.id);
    if (!s) {
      connect(h);
      return;
    }
    reconnectSession(s.id);
  }

  function closeOtherSessions(keepId: string) {
    const keep = sessions.find((s) => s.id === keepId);
    if (!keep) return;
    for (const s of sessions) {
      if (s.id === keepId) continue;
      if (s.kind === "mqtt") invoke("mqtt_disconnect", { sessionId: s.id }).catch(() => {});
      else invoke("ssh_close", { sessionId: s.id }).catch(() => {});
    }
    const keepHostId = keep.kind === "ssh" ? keep.hostId : null;
    const closedHostIds = sessions
      .filter((s) => s.id !== keepId && s.kind === "ssh" && s.hostId != null && s.hostId !== keepHostId)
      .map((s) => s.hostId!);
    if (closedHostIds.length) {
      setHealth((prev) => {
        const next = { ...prev };
        for (const id of closedHostIds) next[id] = "unknown";
        return next;
      });
      setLatencies((prev) => {
        const next = { ...prev };
        for (const id of closedHostIds) delete next[id];
        return next;
      });
    }
    setSessions([keep]);
    setSplitSessionId(null);
    setActiveSession(keepId);
  }

  /** 关闭某一侧的所有标签（对齐 HexHub 的 Alt+L / Alt+R） */
  function closeSideSessions(sid: string, side: "left" | "right") {
    const idx = sessions.findIndex((s) => s.id === sid);
    if (idx < 0) return;
    const sideSessions = side === "left" ? sessions.slice(0, idx) : sessions.slice(idx + 1);
    if (!sideSessions.length) {
      showToast(side === "left" ? "当前标签左侧没有可关闭的会话" : "当前标签右侧没有可关闭的会话");
      return;
    }
    const drop = new Set(sideSessions.map((s) => s.id));
    const keepHostId = sessions[idx].kind === "ssh" ? sessions[idx].hostId : null;
    for (const s of sideSessions) {
      if (s.kind === "mqtt") invoke("mqtt_disconnect", { sessionId: s.id }).catch(() => {});
      else invoke("ssh_close", { sessionId: s.id }).catch(() => {});
    }
    const closedHostIds = sideSessions
      .filter((s) => s.kind === "ssh" && s.hostId != null && s.hostId !== keepHostId)
      .map((s) => s.hostId!);
    if (closedHostIds.length) {
      setHealth((prev) => {
        const next = { ...prev };
        for (const id of closedHostIds) next[id] = "unknown";
        return next;
      });
      setLatencies((prev) => {
        const next = { ...prev };
        for (const id of closedHostIds) delete next[id];
        return next;
      });
    }
    setSessions(sessions.filter((s) => !drop.has(s.id)));
    if (splitSessionId && drop.has(splitSessionId)) setSplitSessionId(null);
    setActiveSession(sid);
    showToast(`已关闭${side === "left" ? "左" : "右"}侧 ${sideSessions.length} 个标签`);
  }

  /** 复制标签页：新建同主机 / 同 Broker 的会话，并停在原标签所在页 */
  function duplicateSession(sid: string) {
    const src = sessions.find((s) => s.id === sid);
    if (!src) return;
    if (src.kind === "mqtt") {
      showToast("MQTT 会话同一 Broker 只能有一个连接，暂不支持复制", false);
      return;
    }
    const newId = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const maxCopy = sessions
      .filter((s) => s.kind === "ssh" && s.hostId === src.hostId && s.copyNo)
      .reduce((n, s) => Math.max(n, s.copyNo || 0), 0);
    const copy: Session = { ...src, id: newId, copyNo: maxCopy + 1 };
    setSessions((prev) => [...prev, copy]);
    setActiveSession(newId);
    showToast(`已复制标签页「${src.title}」`);
  }

  function cycleSession(dir: 1 | -1) {
    if (sessions.length < 2 || !activeSession) return;
    const i = sessions.findIndex((s) => s.id === activeSession);
    const next = (i + dir + sessions.length) % sessions.length;
    setActiveSession(sessions[next].id);
  }

  function splitWithSession(sid: string) {
    const target = sessions.find((s) => s.id === sid);
    if (!target) return;
    if (sessions.length < 2) {
      showToast("至少打开两个会话才能左右分屏", false);
      return;
    }
    if (target.id === activeSession) {
      const other = sessions.find((s) => s.id !== activeSession);
      if (!other) return;
      setSplitSessionId(other.id);
      showToast(`已左右分屏：左侧 ${target.title} · 右侧 ${other.title}`);
      return;
    }
    const left = sessions.find((s) => s.id === activeSession);
    setSplitSessionId(target.id);
    showToast(`已左右分屏：左侧 ${left?.title ?? ""} · 右侧 ${target.title}`);
  }

  function toggleSplit() {
    if (splitSessionId && sessions.some((s) => s.id === splitSessionId)) {
      setSplitSessionId(null);
      showToast("已退出分屏");
      return;
    }
    const other = sessions.find((s) => s.id !== activeSession);
    if (!activeSession || !other) {
      showToast("至少打开两个会话才能左右分屏", false);
      return;
    }
    const left = sessions.find((s) => s.id === activeSession);
    setSplitSessionId(other.id);
    showToast(`已左右分屏：左侧 ${left?.title ?? ""} · 右侧 ${other.title}`);
  }

  /** 分屏时点击右侧标签会与左侧互换位置，保持双栏不意外收起 */
  function selectSession(sid: string) {
    if (splitSessionId && splitSessionId === sid && activeSession && activeSession !== sid) {
      setSplitSessionId(activeSession);
      setActiveSession(sid);
      return;
    }
    setActiveSession(sid);
  }

  useEffect(() => {
    if (!splitSessionId) return;
    if (!sessions.some((s) => s.id === splitSessionId)) setSplitSessionId(null);
  }, [sessions, splitSessionId]);

  function switchSessionTab(sid: string, tab: string) {
    setSessions((prev) =>
      prev.map((s) => (s.id === sid ? { ...s, activeTab: tab } : s))
    );
  }

  function createGroupPrompt() {
    setContextMenu(null);
    setInputDialog({
      title: "新建分组",
      label: "分组名称",
      placeholder: "例如：生产环境",
      confirmLabel: "创建",
      onSubmit: async (name) => {
        try {
          const id = await invoke<number>("create_group", { name });
          if (typeof id === "number" && id > 0) {
            setExpandedGroups((prev) => new Set(prev).add(id));
          }
          showToast(`已创建分组「${name}」`);
          await reload();
          return true;
        } catch (e: any) {
          showToast(`创建失败：${e}`, false);
          return false;
        }
      },
    });
  }

  function renameGroupPrompt(id: number) {
    const g = groups.find((x) => x.id === id);
    if (!g) return;
    setInputDialog({
      title: "重命名分组",
      label: "分组名称",
      initialValue: g.name,
      confirmLabel: "保存",
      onSubmit: async (name) => {
        try {
          await invoke("rename_group", { id, name });
          showToast(`已重命名为「${name}」`);
          await reload();
          return true;
        } catch (e: any) {
          showToast(`重命名失败：${e}`, false);
          return false;
        }
      },
    });
  }

  // --- 右键菜单关闭监听 ---
  useEffect(() => {
    if (!contextMenu) return;
    function closeMenu(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    }
    window.addEventListener("mousedown", closeMenu);
    return () => window.removeEventListener("mousedown", closeMenu);
  }, [contextMenu]);

  function deleteHostConfirm(id: number) {
    const h = hosts.find((x) => x.id === id);
    if (!h) return;
    setConfirmDialog({
      title: "删除主机",
      message: `确定删除主机「${h.name}」？`,
      confirmLabel: "删除",
      onConfirm: async () => {
        try {
          await invoke("delete_host", { id });
          showToast(`已删除「${h.name}」`);
          await reload();
        } catch (e: any) {
          showToast(`删除失败：${e}`, false);
        }
      },
    });
  }

  async function moveHostToGroup(id: number, groupId: number | null) {    try {
      await invoke("move_host", { id, groupId });
      await reload();
    } catch (e: any) { showToast(`移动失败：${e}`, false); }
  }

  function deleteGroupConfirm(id: number) {
    const g = groups.find((x) => x.id === id);
    if (!g) return;
    setConfirmDialog({
      title: "删除分组",
      message: `删除分组「${g.name}」？组内主机将移到未分组`,
      confirmLabel: "删除",
      onConfirm: async () => {
        try {
          await invoke("delete_group", { id });
          showToast(`已删除分组`);
          await reload();
        } catch (e: any) { showToast(`删除失败：${e}`, false); }
      },
    });
  }

  function deleteBrokerConfirm(id: number) {
    const b = brokers.find((x) => x.id === id);
    if (!b) return;
    setConfirmDialog({
      title: "删除 MQTT Broker",
      message: `确定删除 MQTT Broker「${b.name}」？`,
      confirmLabel: "删除",
      onConfirm: async () => {
        try {
          await invoke("mqtt_disconnect", { sessionId: `mqtt-${id}` }).catch(() => {});
          await invoke("delete_broker", { id });
          setSessions((prev) => prev.filter((s) => !(s.kind === "mqtt" && s.brokerId === id)));
          showToast(`已删除「${b.name}」`);
          await reload();
        } catch (e: any) {
          showToast(`删除失败：${e}`, false);
        }
      },
    });
  }

  async function openAudit() {
    setAuditOpen(true);
    setAuditLoading(true);
    try {
      const rows = await invoke<AuditRow[]>("list_audit", { limit: 300 });
      setAuditRows(rows ?? []);
    } catch (e: any) {
      showToast(`读取审计失败：${e}`, false);
    } finally {
      setAuditLoading(false);
    }
  }

  function openContextMenu(e: React.MouseEvent, kind: "host" | "group" | "broker", opt: { hostId?: number; groupId?: number; brokerId?: number }) {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: Math.min(e.clientX, window.innerWidth - 260),
      y: Math.min(e.clientY, window.innerHeight - 360),
      kind,
      ...opt,
    });
  }

  /** 左侧资源树空白区域右键菜单 */
  function openTreeBlankContextMenu(e: React.MouseEvent) {
    const el = e.target as HTMLElement;
    if (el.closest(".tree-host, .tree-group-head, .tree-search, input, textarea, button")) return;
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: Math.min(e.clientX, window.innerWidth - 240),
      y: Math.min(e.clientY, window.innerHeight - 260),
      kind: "tree",
    });
  }

  /** 整个外壳统一接管右键：资源树走自己的菜单，其余区域给应用菜单，避免 WebView 默认菜单 */
  function openAppContextMenu(e: React.MouseEvent) {
    const el = e.target as HTMLElement;
    if (el.closest(".tree-host") || el.closest(".tree-group-head") || el.closest(".pick-row")) {
      return;
    }
    e.preventDefault();
    let kind: "tab" | "tool" | "terminal" | "blank" | "input" = "blank";
    let sessionId: string | undefined;
    if (el.closest(".dlg, .dlg-mask, .palette-frame, .picker, .ctx-menu")) {
      if (!el.closest("input, textarea")) return;
    }
    if (el.closest("input, textarea")) {
      kind = "input";
      inputElRef.current = el as HTMLInputElement | HTMLTextAreaElement;
    } else if (el.closest(".tabbar")) {
      kind = "tab";
      sessionId = el.closest(".tab")?.getAttribute("data-sid") ?? undefined;
    } else if (el.closest(".tool-strip")) {
      kind = "tool";
      sessionId = activeSession ?? undefined;
    } else if (el.closest(".term-host") || el.closest(".xterm")) {
      kind = "terminal";
      sessionId = activeSession ?? undefined;
    }
    // 空白区域不再弹菜单：页面上已有按钮的功能不重复放进右键
    if (kind === "blank") {
      setContextMenu(null);
      return;
    }
    setContextMenu({
      x: Math.min(e.clientX, window.innerWidth - 240),
      y: Math.min(e.clientY, window.innerHeight - 330),
      kind,
      sessionId,
    });
  }

  function openMqttBroker(b: MqttBroker) {
    // 如果已开一个，就切过去；否则新建一个
    const existing = sessions.find((s) => s.kind === "mqtt" && s.brokerId === b.id);
    if (existing) {
      setActiveSession(existing.id);
      return;
    }
    const sid = `mqtt-${b.id}`;
    setSessions((prev) => [
      ...prev,
      {
        id: sid,
        title: b.name,
        kind: "mqtt",
        brokerId: b.id,
        tabs: ["连接", "订阅", "发布"],
        activeTab: "连接",
      },
    ]);
    setActiveSession(sid);
    showToast(`打开 MQTT: ${b.name}`);
  }

  // --- 命令面板 commands ---
  const commands: CommandItem[] = useMemo(() => {
    const items: CommandItem[] = [];
    // 主机快速连接
    for (const h of hosts) {
      items.push({
        label: h.name,
        category: "主机",
        hint: `${h.username}@${h.host}:${h.port}`,
        icon: "server",
        run: () => connect(h),
      });
    }
    // 工具动作
    items.push({
      label: "新建主机",
      category: "动作",
      hint: "添加一台新主机",
      icon: "plus",
      run: () => openNewHostDialog(),
    });
    items.push({
      label: "新建分组",
      category: "动作",
      hint: "把主机分类",
      icon: "folder",
      run: () => createGroupPrompt(),
    });
    items.push({
      label: "机内板卡模板",
      category: "工具",
      hint: "配置 / 套用子板卡预置模板",
      icon: "server",
      run: () => {
        setBoardTplHostId(null);
        setBoardTplOpen(true);
      },
    });
    items.push({
      label: "快捷指令面板",
      category: "终端",
      hint: "Ctrl+Shift+P（当前 SSH 终端）",
      icon: "keyboard",
      run: () => {
        const sess = sessions.find((s) => s.id === activeSession);
        if (!sess || sess.kind !== "ssh") {
          showToast("先打开一个 SSH 终端再使用快捷指令", false);
          return;
        }
        if (sess.activeTab !== "终端") {
          switchSessionTab(sess.id, "终端");
          window.setTimeout(() => window.dispatchEvent(new Event("sshtools:quick-toggle")), 90);
        } else {
          window.dispatchEvent(new Event("sshtools:quick-toggle"));
        }
      },
    });
    items.push({
      label: "审计日志",
      category: "工具",
      hint: "查看操作审计",
      icon: "list",
      run: () => openAudit(),
    });
    items.push({
      label: "快捷键一览",
      category: "工具",
      hint: "Ctrl+/",
      icon: "keyboard",
      run: () => setShortcutsOpen(true),
    });
    items.push({
      label: "关于 SSH Tools",
      category: "工具",
      hint: "版本信息",
      icon: "info",
      run: () => setAboutOpen(true),
    });
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hosts, sessions, activeSession]);

  const paletteFiltered = useMemo(() => {
    const q = paletteQuery.trim();
    if (!q) return commands;
    const scored: Array<[number, CommandItem]> = [];
    for (const c of commands) {
      const low = q.toLowerCase();
      if (c.label.toLowerCase().includes(low)) scored.push([0, c]);
      else if (_subsequence(c.label, q)) scored.push([1, c]);
      else if (_subsequence(c.category, q)) scored.push([2, c]);
    }
    scored.sort((a, b) => a[0] - b[0]);
    return scored.map(([, c]) => c);
  }, [commands, paletteQuery]);

  // --- 命令面板键盘 ---
  useEffect(() => {
    if (!paletteOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setPaletteOpen(false);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setPaletteSel((s) => Math.min(s + 1, paletteFiltered.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setPaletteSel((s) => Math.max(s - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const cmd = paletteFiltered[paletteSel];
        if (cmd) {
          setPaletteOpen(false);
          cmd.run();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen, paletteFiltered, paletteSel]);

  function renderPickHost(h: Host) {
    const hk: HealthKind = health[h.id] ?? "unknown";
    const dotCls = hk === "ok" ? "ok" : hk === "fail" ? "fail" : hk === "connecting" ? "warn" : "";
    const opened = sessions.some((s) => s.kind === "ssh" && s.hostId === h.id);
    return (
      <div
        key={"ph-" + h.id}
        className="pick-row"
        onClick={() => connect(h)}
        onContextMenu={(e) => openContextMenu(e, "host", { hostId: h.id })}
        title={h.name + "\n" + h.username + "@" + h.host + ":" + h.port + (h.notes ? "\n" + h.notes : "")}
      >
        <span className={"pick-dot " + dotCls} />
        <span className="pick-id">
          <span className="pick-name">{h.name}</span>
          <small>{h.username}@{h.host}:{h.port}</small>
        </span>
        {opened && <span className="pick-badge">已打开</span>}
      </div>
    );
  }

  // 首次加载默认展开所有分组（含 MQTT / 未分组）
  useEffect(() => {
    if (groups.length && expandedGroups.size === 0) {
      setExpandedGroups(new Set([...groups.map((g) => g.id), -1, -2]));
    }
  }, [groups, expandedGroups.size]);

  function toggleGroupOpen(gid: number) {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid);
      else next.add(gid);
      return next;
    });
  }

  function renderTreeHost(h: Host) {
    const hk: HealthKind = health[h.id] ?? "unknown";
    const dotCls = hk === "ok" ? "ok" : hk === "fail" ? "fail" : hk === "connecting" ? "warn" : "";
    const activeHere = active?.kind === "ssh" && active.hostId === h.id;
    return (
      <div
        key={"th-" + h.id}
        className={"tree-host" + (activeHere ? " active" : "")}
        onClick={() => connect(h)}
        onDoubleClick={() => reconnectHost(h)}
        onContextMenu={(e) => openContextMenu(e, "host", { hostId: h.id })}
        title={h.name + "\n" + h.username + "@" + h.host + ":" + h.port + (h.notes ? "\n" + h.notes : "")}
      >
        <span className={"tree-dot " + dotCls} />
        <span className="tree-host-main">
          <span className="tree-host-name">{h.name}</span>
          <span className="tree-host-addr">{h.username}@{h.host}:{h.port}</span>
        </span>
      </div>
    );
  }

  // ==================== 渲染 ====================

  const active = sessions.find((s) => s.id === activeSession) ?? null;
  const deviceHost =
    active && active.kind === "ssh" && active.hostId != null
      ? hosts.find((h) => h.id === active.hostId) ?? null
      : null;
  const visibleHostIds = new Set(filteredHosts.map((h) => h.id));
  const searchMode = keyword.trim().length > 0;
  const connectedCount = sessions.filter(
    (s) =>
      (s.kind === "ssh" && s.hostId != null && health[s.hostId] === "ok") ||
      (s.kind === "mqtt" && s.brokerId != null && !!brokerConnected[s.brokerId])
  ).length;

  const layoutColumns = [
    `${treeCollapsed ? 52 : treeWidth}px`,
    ...(treeCollapsed ? [] : ["5px"]),
    "minmax(0, 1fr)",
  ].join(" ");


  const splitActive = !!(
    splitSessionId &&
    activeSession &&
    splitSessionId !== activeSession &&
    sessions.some((s) => s.id === splitSessionId)
  );
  const splitSession = splitActive ? sessions.find((s) => s.id === splitSessionId) ?? null : null;

  return (
    <div className="app" style={{ gridTemplateColumns: layoutColumns }} onContextMenu={openAppContextMenu}>
      {/* ===== 左：资源树（HexHub 组织方式 + Edge 的克制视觉）===== */}
      <aside
        className={"host-tree" + (treeCollapsed ? " collapsed" : "")}
        onContextMenu={openTreeBlankContextMenu}
      >
        <div className="tree-head">
          <span className="brand-mark"><BrandLogo size={28} /></span>
          {!treeCollapsed && (
            <span className="tree-head-text">
              <b>SSH Tools</b>
              <small>{hosts.length} 台主机 · {brokers.length} 个 Broker</small>
            </span>
          )}
          <button
            className="icon-btn tree-collapse"
            title={treeCollapsed ? "展开资源树 (Ctrl+B)" : "收起资源树 (Ctrl+B)"}
            onClick={() => setTreeCollapsed((v) => !v)}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              {treeCollapsed ? (
                <>
                  <line x1="3" y1="2.5" x2="3" y2="13.5" />
                  <polyline points="8,5 11,8 8,11" />
                </>
              ) : (
                <>
                  <line x1="13" y1="2.5" x2="13" y2="13.5" />
                  <polyline points="8,5 5,8 8,11" />
                </>
              )}
            </svg>
          </button>
        </div>

        {!treeCollapsed && (
          <>
            <div className="tree-search">
              <IcSearch />
              <input
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索主机、地址"
                spellCheck={false}
              />
              {keyword && (
                <button className="tree-clear" title="清空" onClick={() => setKeyword("")}>
                  <IcClose />
                </button>
              )}
            </div>

            <div className="tree-scroll">
              {groups.map((g) => {
                const kids = (grouped.byGroup.get(g.id) ?? []).filter((h) => visibleHostIds.has(h.id));
                // 搜索时只展示有匹配主机的分组；平时空分组也要显示，否则新建后看不到
                if (searchMode && kids.length === 0) return null;
                const open = searchMode || expandedGroups.has(g.id);
                return (
                  <div key={"g-" + g.id} className="tree-group">
                    <div className="tree-group-head" onContextMenu={(e) => openContextMenu(e, "group", { groupId: g.id })}>
                      <button className="tree-caret" onClick={() => toggleGroupOpen(g.id)}>
                        <IcChevron open={open} />
                      </button>
                      <span className="tree-group-name">{g.name}</span>
                      <span className="tree-group-count">{kids.length}</span>
                      <button
                        className="tree-mini"
                        title={"在「" + g.name + "」新建主机"}
                        onClick={(e) => { e.stopPropagation(); openNewHostDialog(g.id); }}
                      >
                        +
                      </button>
                    </div>
                    {open && kids.map((h) => renderTreeHost(h))}
                  </div>
                );
              })}

              {grouped.ungrouped.filter((h) => visibleHostIds.has(h.id)).length > 0 && (
                <div className="tree-group">
                  <div className="tree-group-head" onContextMenu={(e) => openContextMenu(e, "group", { groupId: -1 })}>
                    <button className="tree-caret" onClick={() => toggleGroupOpen(-1)}>
                      <IcChevron open={searchMode || expandedGroups.has(-1)} />
                    </button>
                    <span className="tree-group-name">未分组</span>
                    <span className="tree-group-count">{grouped.ungrouped.length}</span>
                    <button className="tree-mini" title="新建主机" onClick={(e) => { e.stopPropagation(); openNewHostDialog(); }}>+</button>
                  </div>
                  {(searchMode || expandedGroups.has(-1)) && grouped.ungrouped.filter((h) => visibleHostIds.has(h.id)).map((h) => renderTreeHost(h))}
                </div>
              )}

              <div className="tree-group">
                <div className="tree-group-head" onContextMenu={(e) => openContextMenu(e, "group", { groupId: -2 })}>
                  <button className="tree-caret" onClick={() => toggleGroupOpen(-2)}>
                    <IcChevron open={searchMode || expandedGroups.has(-2)} />
                  </button>
                  <span className="tree-group-name">MQTT</span>
                  <span className="tree-group-count">{filteredBrokers.length}</span>
                  <button
                    className="tree-mini"
                    title="新建 Broker"
                    onClick={(e) => { e.stopPropagation(); setEditingBroker(null); setBrokerDialogOpen(true); }}
                  >
                    +
                  </button>
                </div>
                {(searchMode || expandedGroups.has(-2)) && filteredBrokers.map((b) => {
                  const activeHere = active?.kind === "mqtt" && active.brokerId === b.id;
                  return (
                    <div
                      key={"b-" + b.id}
                      className={"tree-host" + (activeHere ? " active" : "")}
                      onClick={() => openMqttBroker(b)}
                      onContextMenu={(e) => openContextMenu(e, "broker", { brokerId: b.id })}
                      title={b.name + "\n" + b.host + ":" + b.port}
                    >
                      <span className={"tree-dot broker" + (brokerConnected[b.id] ? " connected" : "")} />
                      <span className="tree-host-main">
                        <span className="tree-host-name">{b.name}</span>
                        <span className="tree-host-addr">{b.host}:{b.port}</span>
                      </span>
                    </div>
                  );
                })}
              </div>

              {hosts.length === 0 && brokers.length === 0 && (
                <div className="tree-empty">还没有设备<br />先新建一台主机</div>
              )}
              {(hosts.length + brokers.length) > 0 && visibleHostIds.size === 0 && filteredBrokers.length === 0 && (
                <div className="tree-empty">没有匹配的设备</div>
              )}
            </div>

            <div className="tree-foot">
              <button className="mini-btn" onClick={() => openNewHostDialog()}>+ 主机</button>
              <button className="mini-btn" onClick={createGroupPrompt}>+ 分组</button>
              <button
                className="icon-btn"
                title="机内板卡模板"
                onClick={() => {
                  setBoardTplHostId(null);
                  setBoardTplOpen(true);
                }}
              >
                <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2.5" y="4" width="13" height="10" rx="1.8" />
                  <rect x="5.4" y="6.8" width="3.4" height="4.4" rx="0.8" />
                  <rect x="10.2" y="6.8" width="2.4" height="1.8" rx="0.5" />
                  <rect x="10.2" y="9.8" width="2.4" height="1.8" rx="0.5" />
                </svg>
              </button>
              <button className="icon-btn" title="操作审计" onClick={openAudit}>
                <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <rect x="3" y="2.6" width="12" height="12.8" rx="2" />
                  <line x1="6" y1="6.2" x2="12" y2="6.2" />
                  <line x1="6" y1="9.2" x2="12" y2="9.2" />
                  <line x1="6" y1="12.2" x2="9.6" y2="12.2" />
                </svg>
              </button>
            </div>
          </>
        )}

        {treeCollapsed && (
          <div className="tree-rail">
            <button className="icon-btn" title="搜索 / 快速切换（Ctrl+K）" onClick={() => setPickerOpen(true)}>
              <IcSearch />
            </button>
            <button className="icon-btn" title="新建主机" onClick={() => openNewHostDialog()}>+</button>
            <button
              className="icon-btn"
              title="机内板卡模板"
              onClick={() => {
                setBoardTplHostId(null);
                setBoardTplOpen(true);
              }}
            >
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2.5" y="4" width="13" height="10" rx="1.8" />
                <rect x="5.4" y="6.8" width="3.4" height="4.4" rx="0.8" />
                <rect x="10.2" y="6.8" width="2.4" height="1.8" rx="0.5" />
              </svg>
            </button>
            <button className="icon-btn" title="操作审计" onClick={openAudit}>
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <rect x="3" y="2.6" width="12" height="12.8" rx="2" />
                <line x1="6" y1="8" x2="12" y2="8" />
                <line x1="6" y1="11" x2="10" y2="11" />
              </svg>
            </button>
          </div>
        )}
      </aside>

      {!treeCollapsed && (
        <div
          className="col-resizer"
          title="拖拽调整资源树宽度，双击恢复默认"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={beginColumnResize}
          onDoubleClick={() => setTreeWidth(252)}
        />
      )}

      {/* ===== 中：会话工作区 ===== */}
      <section className="workspace">
        <div className="tabbar">
          <div className="tabbar-tabs">
            {sessions.map((s) => {
              const h = hosts.find((x) => x.id === s.hostId) ?? null;
              const hk: HealthKind =
                s.kind === "ssh" && h
                  ? health[h.id] ?? "unknown"
                  : s.kind === "mqtt" && s.brokerId != null && brokerConnected[s.brokerId]
                    ? "ok"
                    : "unknown";
              const dotCls = hk === "ok" ? "ok" : hk === "fail" ? "fail" : hk === "connecting" ? "warn" : "";
              const lat = s.kind === "ssh" && h && hk === "ok" ? latencies[h.id] : null;
              const latTone = lat == null ? "" : lat <= 60 ? "fast" : lat <= 150 ? "mid" : "slow";
              const tabLabel = s.copyNo ? `${s.title} (${s.copyNo})` : s.title;
              return (
                <div
                  key={s.id}
                  data-sid={s.id}
                  className={"tab" + (s.id === activeSession ? " active" : "") + (splitSessionId === s.id ? " split-tab" : "")}
                  onClick={() => selectSession(s.id)}
                  onAuxClick={(e) => {
                    // 中键点标签直接关闭，和 HexHub 的 tabMiddleMouseKeyClose 一致
                    if (e.button === 1) {
                      e.preventDefault();
                      e.stopPropagation();
                      closeSession(s.id);
                    }
                  }}
                  onDoubleClick={(e) => { e.stopPropagation(); reconnectSession(s.id); }}
                  title={tabLabel + "（双击重连，中键关闭，右键分屏）"}
                >
                  <span className={"tab-dot " + dotCls} />
                  <span className="tab-title">{tabLabel}</span>
                  {lat != null && (
                    <span className={"tab-lat " + latTone} title="SSH 连接延迟">{lat} ms</span>
                  )}
                  <button className="tab-close" title={"关闭 " + tabLabel} onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); closeSession(s.id); }}>
                    <IcClose />
                  </button>
                </div>
              );
            })}
            <button
              className="tab-add"
              title="新建 / 切换会话（Ctrl+K，或 Alt+N）"
              onClick={() => { setPickerOpen((v) => !v); setKeyword(""); }}
            >
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <line x1="9" y1="3.5" x2="9" y2="14.5" />
                <line x1="3.5" y1="9" x2="14.5" y2="9" />
              </svg>
            </button>
            <button
              className={"tab-add tab-split" + (splitSessionId ? " active" : "")}
              title={splitSessionId ? "退出左右分屏" : "左右分屏（当前标签 + 另一个已打开会话）"}
              onClick={toggleSplit}
            >
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2.6" y="3.4" width="12.8" height="11.2" rx="1.8" />
                <line x1="9" y1="3.4" x2="9" y2="14.6" />
              </svg>
            </button>
          </div>
          <div className="tabbar-tools">
            <button
              className="icon-btn key-help"
              title="快捷键一览（Ctrl+/）"
              onClick={(e) => {
                e.currentTarget.blur();
                setShortcutsOpen(true);
              }}
            >
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6.4 6.4a2.7 2.7 0 1 1 4.3 2.2c-.9.7-1.7 1.2-1.7 2.4" />
                <circle cx="9" cy="13.7" r=".85" />
              </svg>
            </button>
            <button
              className={"icon-btn" + (deviceOpen ? " active" : "")}
              title="设备状态（Ctrl+Shift+D）"
              onClick={() => setDeviceOpen((v) => !v)}
              aria-expanded={deviceOpen}
            >
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <rect x="2.6" y="3" width="12.8" height="8.6" rx="1.6" />
                <path d="M6 14.2h6" />
                <path d="M9 11.6v2.6" />
                <path d="M5 8.2h1.6l1.1-2.2 1.6 4 1.1-1.8H13" />
              </svg>
            </button>
            <button className="icon-btn" title="关于" onClick={() => setAboutOpen(true)}>
              <svg viewBox="0 0 18 18" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <circle cx="9" cy="9" r="6.4" />
                <line x1="9" y1="8" x2="9" y2="12.4" />
                <circle cx="9" cy="5.6" r=".9" />
              </svg>
            </button>
          </div>
        </div>

        {active && active.kind === "ssh" && (
          <div className="tool-strip">
            <nav className="seg">
              {active.tabs.map((t) => (
                <button
                  key={t}
                  className={"seg-btn" + (active.activeTab === t ? " active" : "")}
                  onClick={() => switchSessionTab(active.id, t)}
                >
                  <ToolIcon name={t} />
                  {t}
                </button>
              ))}
            </nav>
            <div className="tool-context">
              {(() => {
                const h = hosts.find((x) => x.id === active.hostId);
                if (!h) return <span className="ctx-dim">主机已删除</span>;
                return (
                  <>
                    <span className="ctx-session">
                      <span className="ctx-name">{h.name}</span>
                      <span className="ctx-path">{h.username}@{h.host}:{h.port}</span>
                    </span>
                    <button
                      className={"ctx-pill-btn" + (broadcastOn ? " on" : "")}
                      title="终端广播：一次输入同步发送到所有已打开的终端（主控与各子板同时执行）"
                      onClick={() => {
                        setBroadcastOn((v) => !v);
                        showToast(!broadcastOn ? "已开启终端广播" : "已关闭终端广播");
                      }}
                    >
                      广播{broadcastOn ? "开" : ""}
                    </button>
                    <button
                      className="ctx-pill-btn"
                      title="整机拓扑：原地改 IP 重连、同机板卡切换、多路由方案"
                      onClick={() => setTopologyHostId(h.id)}
                    >
                      拓扑
                    </button>
                    {active.activeTab === "终端" && (
                      <QuickCommands
                        onToast={showToast}
                        onRun={(command) => {
                          if (active.kind !== "ssh" || active.hostId == null) return;
                          if (health[active.hostId] !== "ok") {
                            showToast("终端尚未连接", false);
                            return;
                          }
                          if (active.activeTab !== "终端") switchSessionTab(active.id, "终端");
                          window.setTimeout(() => {
                            window.dispatchEvent(
                              new CustomEvent("sshtools:term-run", {
                                detail: { sessionId: active.id, command },
                              })
                            );
                          }, 40);
                        }}
                      />
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        )}

        {active ? (
          <div className={"viewer" + (splitActive ? " split" : "")}>
            {sessions.map((s) => {
              const isMainPane = s.id === activeSession;
              const isSplitPane = splitActive && s.id === splitSessionId;
              const paneVisible = isMainPane || isSplitPane;
              return (
              <div
                key={s.id}
                className={
                  "view-layer" +
                  (paneVisible ? " visible" : "") +
                  (splitActive && isMainPane ? " split-left" : "") +
                  (isSplitPane ? " split-right" : "")
                }
              >
                {s.kind === "mqtt" ? (
                  <MqttView
                    session={s}
                    broker={brokers.find((b) => b.id === s.brokerId)}
                    onToast={showToast}
                    onTab={(tab) => switchSessionTab(s.id, tab)}
                    onConnectionChange={(ok) => {
                      if (s.brokerId == null) return;
                      const bid = s.brokerId;
                      setBrokerConnected((prev) => (prev[bid] === ok ? prev : { ...prev, [bid]: ok }));
                    }}
                  />
                ) : (
                  <SessionView
                    session={s}
                    visible={paneVisible}
                    hosts={hosts}
                    onSwitchTab={(tab) => switchSessionTab(s.id, tab)}
                    onToast={showToast}
                    onConnectResult={onSessionConnectResult}
                    reconnectSignal={reconnects[s.id] ?? 0}
                    onClosed={(hostId) => {
                      setHealth((prev) => ({ ...prev, [hostId]: "fail" }));
                      const name = hosts.find((h) => h.id === hostId)?.name;
                      showToast(`${name ? `${name} · ` : ""}连接已断开，按任意键或双击标签重连`, false);
                    }}
                  />
                )}
              </div>
              );
            })}
          </div>
        ) : (
          <div className="viewer empty">
            <StartPage
              onNewHost={() => openNewHostDialog()}
              onOpenPicker={() => setPickerOpen(true)}
            />
          </div>
        )}

        <footer className="statusbar">
          <span className="sb-item">
            <i className={"sb-dot " + (connectedCount > 0 ? "ok" : "")} />
            {connectedCount > 0 ? connectedCount + " 个会话已连接" : "未连接"}
          </span>
          <span className="sb-sep" />
          <span className="sb-item sb-muted">
            {active ? active.title + " · " + active.activeTab : "未打开会话"}
            {splitSession ? `  |  分屏：${splitSession.title}` : ""}
          </span>
          <span className="sb-spacer" />
          <span className="sb-item sb-muted">Ctrl+K 快速切换</span>
          <span className="sb-item sb-muted">v0.3.53</span>
        </footer>
      </section>

      {/* ===== 设备状态浮层（按钮 / Ctrl+Shift+D 呼出）===== */}
      {deviceOpen && (
        <>
          <div className="device-pop-mask" onClick={() => setDeviceOpen(false)} />
          <div className="device-pop">
            <div className="device-pop-head">
              <span>{deviceHost ? `${deviceHost.name} · 设备状态` : "设备状态"}</span>
              <button className="icon-btn" title="关闭（Esc）" onClick={() => setDeviceOpen(false)}>
                <IcClose />
              </button>
            </div>
            {deviceHost && active && active.kind === "ssh" && health[deviceHost.id] === "ok" ? (
              <DeviceStatusPanel host={deviceHost} />
            ) : (
              <div className="device-pop-empty">先打开一台已连接的 SSH 主机，再查看设备状态。</div>
            )}
          </div>
        </>
      )}

      {/* ===== 快速打开（HexHub 的全局搜索，作为资源树的快捷键补充）===== */}
      {pickerOpen && (
        <>
          <div className="pop-backdrop" onClick={() => setPickerOpen(false)} />
          <div className="picker">
            <div className="picker-search">
              <IcSearch />
              <input
                autoFocus
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索主机、地址（Enter 直接连第一项）"
              />
            </div>
            <div className="picker-scroll">
              {filteredHosts.length === 0 && filteredBrokers.length === 0 ? (
                <div className="picker-empty">没有匹配的设备</div>
              ) : (
                <>
                  {filteredHosts.map((h) => renderPickHost(h))}
                  {filteredBrokers.map((b) => (
                    <div
                      key={"qb-" + b.id}
                      className="pick-row"
                      onClick={() => { openMqttBroker(b); setPickerOpen(false); }}
                    >
                      <span className="pick-chip">MQ</span>
                      <span className="pick-id">
                        <span className="pick-name">{b.name}</span>
                        <small>{b.host}:{b.port}</small>
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>
            <div className="picker-foot">
              <button className="mini-btn" onClick={() => { setPickerOpen(false); openNewHostDialog(); }}>新建主机</button>
              <button className="mini-btn" onClick={() => { setPickerOpen(false); setEditingBroker(null); setBrokerDialogOpen(true); }}>新建 Broker</button>
            </div>
          </div>
        </>
      )}

      {/* ===== Ctrl+K 命令面板 ===== */}
      {paletteOpen && (
        <div
          className="palette-backdrop"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="palette-frame"
            onClick={(e) => e.stopPropagation()}
          >
            <input
              autoFocus
              className="palette-input"
              placeholder="搜索主机、工具或动作…"
              value={paletteQuery}
              onChange={(e) => {
                setPaletteQuery(e.target.value);
                setPaletteSel(0);
              }}
            />
            <div className="palette-list">
              {paletteFiltered.length === 0 ? (
                <div className="palette-item" style={{ color: "#94a3b8", cursor: "default" }}>
                  没有匹配的项
                </div>
              ) : (
                paletteFiltered.map((c, i) => (
                  <div
                    key={c.category + ":" + c.label}
                    className={"palette-item" + (i === paletteSel ? " active" : "")}
                    onMouseEnter={() => setPaletteSel(i)}
                    onClick={() => {
                      setPaletteOpen(false);
                      c.run();
                    }}
                  >
                    <span className="palette-item-label">{c.label}</span>
                    <span className="palette-item-hint">{c.category}</span>
                  </div>
                ))
              )}
            </div>
            <div className="palette-foot">
              ↑↓ 选择 · Enter 执行 · Esc 关闭
            </div>
          </div>
        </div>
      )}

      {/* ===== HostDialog ===== */}
      <HostDialog
        open={hostDialogOpen}
        onClose={() => setHostDialogOpen(false)}
        onSaved={reload}
        host={editingHost}
        defaultGroupId={editingDefaultGroup}
        allHosts={hosts as unknown as HostInput[]}
        groups={groups as GroupLite[]}
      />

      {/* ===== 机内板卡模板 ===== */}
      <BoardTemplateDialog
        open={boardTplOpen}
        initialHostId={boardTplHostId}
        hosts={hosts}
        groups={groups}
        onToast={showToast}
        onReload={reload}
        onClose={() => setBoardTplOpen(false)}
      />

      <TopologyDialog
        open={topologyHostId != null}
        host={hosts.find((h) => h.id === topologyHostId) ?? null}
        hosts={hosts}
        onClose={() => setTopologyHostId(null)}
        onToast={showToast}
        onChanged={reload}
        onOpenHost={(h) => {
          setTopologyHostId(null);
          connect(h);
        }}
        onReconnect={(h) => {
          setTopologyHostId(null);
          const existed = sessions.find((s) => s.kind === "ssh" && s.hostId === h.id);
          if (existed) reconnectSession(existed.id);
          else connect(h);
        }}
      />

      {/* ===== 右键菜单 ===== */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="ctx-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {contextMenu.kind === "host" && (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  const h = hosts.find((x) => x.id === contextMenu.hostId);
                  if (h) {
                    setContextMenu(null);
                    openEditHostDialog(h);
                  }
                }}
              >
                <span className="ctx-icon"><CtxIcon name="edit" /></span>编辑
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  const h = hosts.find((x) => x.id === contextMenu.hostId);
                  if (h) connect(h);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="terminal" /></span>打开
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  const h = hosts.find((x) => x.id === contextMenu.hostId);
                  if (h) reconnectHost(h);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="refresh" /></span>重连<span className="ctx-key">双击</span>
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.hostId != null) {
                    setBoardTplHostId(contextMenu.hostId);
                    setBoardTplOpen(true);
                  }
                }}
              >
                <span className="ctx-icon"><CtxIcon name="tab" /></span>套用板卡模板…
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  const h = hosts.find((x) => x.id === contextMenu.hostId);
                  if (h) {
                    const ssh = h.port === 22
                      ? `ssh ${h.username}@${h.host}`
                      : `ssh -p ${h.port} ${h.username}@${h.host}`;
                    invoke("clipboard_set", { text: ssh })
                      .then(() => showToast("SSH 命令已复制"))
                      .catch(() => showToast("复制失败", false));
                  }
                }}
              >
                <span className="ctx-icon"><CtxIcon name="copy" /></span>复制 SSH 命令
              </div>
              <div className="ctx-sep" />
              <div className="ctx-section">分组</div>
              {[null as number | null, ...groups.map((g) => g.id)].map((gid) => {
                const label = gid === null ? "未分组" : groups.find((gg) => gg.id === gid)?.name ?? "";
                const cur = hosts.find((x) => x.id === contextMenu.hostId)?.groupId ?? null;
                return (
                  <div
                    key={String(gid)}
                    className={"ctx-item sub" + (cur === gid ? " cur" : "")}
                    onClick={() => {
                      setContextMenu(null);
                      if (contextMenu.hostId) moveHostToGroup(contextMenu.hostId, gid);
                    }}
                  >
                    <span className="ctx-icon">
                      <CtxIcon name={cur === gid ? "check" : "folder"} />
                    </span>
                    {label}
                  </div>
                );
              })}
              <div className="ctx-sep" />
              <div
                className="ctx-item danger"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.hostId) deleteHostConfirm(contextMenu.hostId);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="trash" /></span>删除
              </div>
            </>
          )}
          {contextMenu.kind === "tree" && (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  openNewHostDialog();
                }}
              >
                <span className="ctx-icon"><CtxIcon name="plus" /></span>新建主机
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  createGroupPrompt();
                }}
              >
                <span className="ctx-icon"><CtxIcon name="folder-plus" /></span>新建分组
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  setEditingBroker(null);
                  setBrokerDialogOpen(true);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="mqtt" /></span>新建 Broker
              </div>
              <div className="ctx-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  void reload();
                }}
              >
                <span className="ctx-icon"><CtxIcon name="refresh" /></span>刷新
              </div>
            </>
          )}
          {contextMenu.kind === "group" && contextMenu.groupId === -2 && (
            <div
              className="ctx-item"
              onClick={() => {
                setContextMenu(null);
                setEditingBroker(null);
                setBrokerDialogOpen(true);
              }}
            >
              <span className="ctx-icon"><CtxIcon name="mqtt" /></span>新建 Broker
            </div>
          )}
          {contextMenu.kind === "group" && contextMenu.groupId !== -2 && (
            <>
              {contextMenu.groupId === -1 ? (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setContextMenu(null);
                      openNewHostDialog();
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="plus" /></span>新建主机
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setContextMenu(null);
                      createGroupPrompt();
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="folder-plus" /></span>新建分组
                  </div>
                </>
              ) : (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setContextMenu(null);
                      if (contextMenu.groupId && contextMenu.groupId > 0) openNewHostDialog(contextMenu.groupId);
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="plus" /></span>新建主机
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setContextMenu(null);
                      createGroupPrompt();
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="folder-plus" /></span>新建分组
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      const gid = contextMenu.groupId;
                      setContextMenu(null);
                      if (gid && gid > 0) renameGroupPrompt(gid);
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="edit" /></span>重命名
                  </div>
                  <div className="ctx-sep" />
                  <div
                    className="ctx-item danger"
                    onClick={() => {
                      setContextMenu(null);
                      if (contextMenu.groupId && contextMenu.groupId > 0) deleteGroupConfirm(contextMenu.groupId);
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="trash" /></span>删除
                  </div>
                </>
              )}
            </>
          )}
          {contextMenu.kind === "broker" && (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  const b = brokers.find((x) => x.id === contextMenu.brokerId);
                  setContextMenu(null);
                  if (b) openMqttBroker(b);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="mqtt" /></span>打开
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  const b = brokers.find((x) => x.id === contextMenu.brokerId);
                  setContextMenu(null);
                  setEditingBroker(b ?? null);
                  setBrokerDialogOpen(true);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="edit" /></span>编辑
              </div>
              <div className="ctx-sep" />
              <div
                className="ctx-item danger"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.brokerId) deleteBrokerConfirm(contextMenu.brokerId);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="trash" /></span>删除
              </div>
            </>
          )}
          {(contextMenu.kind === "tab" ||
            contextMenu.kind === "tool" ||
            contextMenu.kind === "terminal") && (
            <>
              {contextMenu.kind === "tab" && (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setContextMenu(null);
                      if (contextMenu.sessionId || activeSession)
                        duplicateSession(contextMenu.sessionId || activeSession!);
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="tab" /></span>复制标签
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      const sid = contextMenu.sessionId || activeSession;
                      setContextMenu(null);
                      if (splitSessionId && splitSessionId === sid) {
                        setSplitSessionId(null);
                        showToast("已退出分屏");
                      } else if (sid) {
                        splitWithSession(sid);
                      }
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="tab" /></span>
                    {splitSessionId === (contextMenu.sessionId || activeSession) ? "取消分屏" : "在右侧分屏"}
                  </div>
                  <div className="ctx-sep" />
                </>
              )}
              {contextMenu.kind === "terminal" && (
                <>
                  <div
                    className="ctx-item"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const sid = contextMenu.sessionId || activeSession;
                      setContextMenu(null);
                      window.dispatchEvent(
                        new CustomEvent("sshtools:term-copy", {
                          detail: { sessionId: sid },
                        })
                      );
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="copy" /></span>复制<span className="ctx-key">Ctrl+Shift+C</span>
                  </div>
                  <div
                    className="ctx-item"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const sid = contextMenu.sessionId || activeSession;
                      setContextMenu(null);
                      window.dispatchEvent(
                        new CustomEvent("sshtools:term-paste", {
                          detail: { sessionId: sid },
                        })
                      );
                    }}
                  >
                    <span className="ctx-icon"><CtxIcon name="paste" /></span>粘贴<span className="ctx-key">Ctrl+Shift+V</span>
                  </div>
                  <div className="ctx-sep" />
                </>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.sessionId || activeSession)
                    reconnectSession(contextMenu.sessionId || activeSession!);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="refresh" /></span>重连<span className="ctx-key">Ctrl+Shift+R</span>
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.sessionId || activeSession)
                    closeOtherSessions(contextMenu.sessionId || activeSession!);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="close" /></span>关闭其他<span className="ctx-key">Alt+O</span>
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.sessionId || activeSession)
                    closeSideSessions(contextMenu.sessionId || activeSession!, "left");
                }}
              >
                <span className="ctx-icon"><CtxIcon name="close" /></span>关闭左侧<span className="ctx-key">Alt+L</span>
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setContextMenu(null);
                  if (contextMenu.sessionId || activeSession)
                    closeSideSessions(contextMenu.sessionId || activeSession!, "right");
                }}
              >
                <span className="ctx-icon"><CtxIcon name="close" /></span>关闭右侧<span className="ctx-key">Alt+R</span>
              </div>
              {contextMenu.kind === "terminal" && (
                <div
                  className="ctx-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const sid = contextMenu.sessionId || activeSession;
                    setContextMenu(null);
                    window.dispatchEvent(
                      new CustomEvent("sshtools:term-clear", {
                        detail: { sessionId: sid },
                      })
                    );
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="clear" /></span>清空<span className="ctx-key">Ctrl+Shift+L</span>
                </div>
              )}
              {contextMenu.kind === "tab" && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    setContextMenu(null);
                    const sess = sessions.find(
                      (x) => x.id === (contextMenu.sessionId || activeSession)
                    );
                    const h =
                      sess?.kind === "ssh" && sess.hostId != null
                        ? hosts.find((x) => x.id === sess.hostId)
                        : null;
                    if (h) {
                      invoke("clipboard_set", { text: `${h.username}@${h.host}:${h.port}` })
                        .then(() => showToast("连接地址已复制"))
                        .catch(() => showToast("复制失败", false));
                    }
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="copy" /></span>复制地址
                </div>
              )}
              {contextMenu.kind === "tab" && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const sid = contextMenu.sessionId || activeSession;
                    setContextMenu(null);
                    const sess = sessions.find((x) => x.id === sid);
                    const h =
                      sess?.kind === "ssh" && sess.hostId != null
                        ? hosts.find((x) => x.id === sess.hostId)
                        : null;
                    if (!h) {
                      showToast("只有 SSH 会话可以建立端口转发", false);
                      return;
                    }
                    setTunnelFor({ hostId: h.id, name: h.name });
                  }}
                >
                  <span className="ctx-icon"><CtxIcon name="link" /></span>端口转发
                </div>
              )}
            </>
          )}
          {contextMenu.kind === "input" && (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  const el = inputElRef.current;
                  setContextMenu(null);
                  if (!el) return;
                  const sel = el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0) || el.value;
                  invoke("clipboard_set", { text: sel }).catch(() => {});
                }}
              >
                <span className="ctx-icon"><CtxIcon name="copy" /></span>复制<span className="ctx-key">Ctrl+C</span>
              </div>
              <div
                className="ctx-item"
                onClick={async () => {
                  const el = inputElRef.current;
                  setContextMenu(null);
                  if (!el) return;
                  const start = el.selectionStart ?? 0;
                  const end = el.selectionEnd ?? 0;
                  const sel = el.value.slice(start, end);
                  invoke("clipboard_set", { text: sel }).catch(() => {});
                  el.setRangeText("", start, end, "end");
                  el.dispatchEvent(new Event("input", { bubbles: true }));
                }}
              >
                <span className="ctx-icon"><CtxIcon name="clear" /></span>剪切<span className="ctx-key">Ctrl+X</span>
              </div>
              <div
                className="ctx-item"
                onClick={async () => {
                  const el = inputElRef.current;
                  setContextMenu(null);
                  if (!el) return;
                  try {
                    const text = await invoke<string>("clipboard_get");
                    const start = el.selectionStart ?? el.value.length;
                    const end = el.selectionEnd ?? el.value.length;
                    el.setRangeText(text, start, end, "end");
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                  } catch {
                    showToast("剪贴板不可用", false);
                  }
                }}
              >
                <span className="ctx-icon"><CtxIcon name="paste" /></span>粘贴<span className="ctx-key">Ctrl+V</span>
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  const el = inputElRef.current;
                  setContextMenu(null);
                  if (!el) return;
                  el.focus();
                  el.setSelectionRange(0, el.value.length);
                }}
              >
                <span className="ctx-icon"><CtxIcon name="select-all" /></span>全选<span className="ctx-key">Ctrl+A</span>
              </div>
            </>
          )}
        </div>
      )}
      {/* ===== BrokerDialog ===== */}
      <BrokerDialog
        open={brokerDialogOpen}
        broker={editingBroker}
        onClose={() => setBrokerDialogOpen(false)}
        onSaved={reload}
      />

      {auditOpen && (
        <div className="dlg-mask" onClick={() => setAuditOpen(false)}>
          <div className="dlg audit-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-title">操作审计 · 最近 {auditRows.length} 条</div>
            <div className="dlg-body audit-body">
              {auditLoading ? (
                <div className="fp-tip">读取中…</div>
              ) : auditRows.length === 0 ? (
                <div className="fp-tip">暂无审计记录</div>
              ) : (
                <>
                  <div className="audit-head">
                    <span>时间</span>
                    <span>类别</span>
                    <span>目标</span>
                    <span>内容</span>
                  </div>
                  {auditRows.map((r) => (
                    <div className="audit-row" key={r.id}>
                      <span className="a-ts">{r.ts}</span>
                      <span className="a-cat">{r.category}</span>
                      <span className="a-target">{r.target}</span>
                      <span className="a-msg">{r.message}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
            <div className="dlg-foot">
              <button className="btn-ghost" onClick={() => setAuditOpen(false)}>
                关闭
              </button>
              <button className="btn-primary" onClick={openAudit}>
                刷新
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===== 端口转发 ===== */}
      {tunnelFor && (
        <TunnelDialog
          hostId={tunnelFor.hostId}
          hostName={tunnelFor.name}
          onToast={showToast}
          onClose={() => setTunnelFor(null)}
        />
      )}

      {/* ===== 快捷键一览 ===== */}
      {shortcutsOpen && (
        <div className="dlg-mask" onClick={() => setShortcutsOpen(false)}>
          <div className="dlg shortcut-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-title">快捷键</div>
            <div className="dlg-body sc-body">
              {[
                ["打开命令面板", "Ctrl+K"],
                ["快速打开 / 全局搜索", "Ctrl+Shift+F"],
                ["新建或切换会话", "Alt+N"],
                ["关闭当前标签", "Ctrl+W"],
                ["关闭其他标签", "Alt+O"],
                ["关闭左侧 / 右侧标签", "Alt+L / Alt+R"],
                ["中键点击标签", "关闭该标签"],
                ["上一个 / 下一个标签", "Alt+← / Alt+→"],
                ["按序号切换标签", "Alt+1 … Alt+9"],
                ["重连当前会话", "Ctrl+Shift+R"],
                ["双击资源树主机", "重新连接"],
                ["清空终端", "Ctrl+Shift+L"],
                ["复制终端选中内容", "Ctrl+Shift+C"],
                ["复制日志筛选结果", "Ctrl+Shift+C"],
                ["粘贴到终端", "Ctrl+Shift+V"],
                ["设备状态", "Ctrl+Shift+D"],
                ["复制标签页", "标签右键菜单"],
                ["左右分屏", "标签栏分屏按钮 / 标签右键"],
                ["快捷指令面板", "Ctrl+Shift+P"],
                ["端口转发", "标签右键菜单"],
                ["显示快捷键", "Ctrl+/"],
              ].map(([label, key]) => (
                <div className="sc-row" key={label}>
                  <span>{label}</span>
                  <kbd>{key}</kbd>
                </div>
              ))}
              <div className="sc-tip">右键工具条、标签或终端可打开应用菜单，不再是网页默认菜单。</div>
            </div>
            <div className="dlg-foot">
              <button className="btn-primary" onClick={() => setShortcutsOpen(false)}>
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===== 关于 ===== */}
      {aboutOpen && (
        <div className="dlg-mask" onClick={() => setAboutOpen(false)}>
          <div className="dlg about-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="about-brand">
              <div className="about-mark">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4.5" width="18" height="15" rx="3" />
                  <polyline points="7.5,10 10,12.5 7.5,15" />
                  <line x1="12.5" y1="15" x2="16.5" y2="15" />
                </svg>
              </div>
              <div>
                <div className="about-name">SSH Tools</div>
                <div className="about-sub">Tauri 2 · 桌面版 v0.3.53</div>
              </div>
            </div>
            <div className="about-body">
              <div className="about-row">
                <span>能力</span>
                <span>SSH 终端 · 语义高亮 · 多级跳板 · 端口转发 · SFTP 文件 · 内置编辑器 · 压缩日志预览 · 3D 点云预览 · 图片预览 · MQTT 调试</span>
              </div>
              <div className="about-row">
                <span>技术栈</span>
                <span>Rust（russh / russh-sftp / rumqttc）+ React + xterm.js + CodeMirror 6</span>
              </div>
              <div className="about-row">
                <span>本地数据</span>
                <span>主机、分组、Broker、目录书签与审计记录保存在本机 SQLite</span>
              </div>
              <div className="about-update">
                <div className="about-update-head">
                  <div>
                    <div className="about-update-title">GitHub 直连更新</div>
                    <div className="about-update-sub">从 GitHub 最新 Release 获取安装包</div>
                  </div>
                  <button
                    className="btn-ghost about-update-check"
                    disabled={updateChecking || updateDownloading}
                    onClick={() => void checkGithubUpdate()}
                  >
                    {updateChecking ? "检查中…" : "检查更新"}
                  </button>
                </div>
                {updateError && <div className="about-update-msg err">{updateError}</div>}
                {updateInfo && (
                  <div className="about-update-card">
                    <div className="about-update-line">
                      <b>
                        {updateInfo.hasUpdate
                          ? `发现新版本 v${updateInfo.latestVersion}`
                          : `已是最新版本 v${updateInfo.currentVersion}`}
                      </b>
                      {updateInfo.hasUpdate && (
                        <span className="about-update-cur">当前 v{updateInfo.currentVersion}</span>
                      )}
                    </div>
                    {updateInfo.hasUpdate && (
                      <>
                        <div className="about-update-notes">
                          {updateInfo.releaseNotes || "该版本未填写更新说明。"}
                        </div>
                        <div className="about-update-meta">
                          {updateInfo.asset
                            ? `${updateInfo.asset.name}${updateInfo.asset.size > 0 ? ` · ${(updateInfo.asset.size / 1024 / 1024).toFixed(1)} MB` : ""}`
                            : `当前平台（${updateInfo.platform}）没有找到可下载的安装包`}
                        </div>
                        <div className="about-update-actions">
                          {!updatePath ? (
                            <button
                              className="btn-primary"
                              disabled={updateDownloading || !updateInfo.asset}
                              onClick={() => void downloadGithubUpdate()}
                            >
                              {updateDownloading ? "正在下载更新包…" : "下载更新包"}
                            </button>
                          ) : (
                            <button
                              className="btn-primary"
                              disabled={updateApplying}
                              onClick={() => void applyGithubUpdate()}
                            >
                              {updateApplying
                                ? "正在启动…"
                                : updateInfo.platform === "windows"
                                  ? "立即更新并重启"
                                  : "打开安装器"}
                            </button>
                          )}
                          <button
                            className="btn-ghost"
                            onClick={() => void openReleasePage(updateInfo.htmlUrl)}
                          >
                            查看 Release 页面
                          </button>
                        </div>
                      </>
                    )}
                    {!updateInfo.hasUpdate && (
                      <div className="about-update-actions">
                        <button
                          className="btn-ghost"
                          onClick={() => void openReleasePage(updateInfo.htmlUrl)}
                        >
                          查看 Release 页面
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {updateStatus && <div className="about-update-msg ok">{updateStatus}</div>}
              </div>
              <div className="about-bundle">
                <div>
                  <div className="about-update-title">团队配置包</div>
                  <div className="about-update-sub">共享主机、分组、路由与指令片段；导出自动剥离密码和私钥</div>
                </div>
                <div className="about-bundle-actions">
                  <button className="btn-ghost" onClick={() => void exportConfigBundle()}>
                    导出
                  </button>
                  <button className="btn-ghost" onClick={() => void importConfigBundle()}>
                    导入
                  </button>
                </div>
              </div>
              <div className="about-tip">
                快捷键随时按 <kbd>Ctrl+/</kbd> 查看；编辑器内 <kbd>Ctrl+S</kbd> 保存，压缩日志会自动解压或列出归档内容。
              </div>
            </div>
            <div className="dlg-foot">
              <button className="btn-primary" onClick={() => setAboutOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDialog && (
        <ConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          confirmLabel={confirmDialog.confirmLabel}
          danger
          onCancel={() => setConfirmDialog(null)}
          onConfirm={() => {
            const run = confirmDialog.onConfirm;
            setConfirmDialog(null);
            void run();
          }}
        />
      )}

      {inputDialog && (
        <InputDialog
          title={inputDialog.title}
          label={inputDialog.label}
          initialValue={inputDialog.initialValue}
          placeholder={inputDialog.placeholder}
          confirmLabel={inputDialog.confirmLabel}
          onCancel={() => setInputDialog(null)}
          onSubmit={inputDialog.onSubmit}
        />
      )}

      {toast && (
        <div className={"toast " + (toast.ok ? "ok" : "err")} role="status" aria-live="polite">
          <span className="toast-badge" aria-hidden="true">
            {toast.ok ? (
              <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3.2,8.4 6.4,11.6 12.8,4.6" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
                <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
              </svg>
            )}
          </span>
          <div className="toast-copy">
            <div className="toast-title">{toast.ok ? "操作成功" : "操作失败"}</div>
            <div className="toast-text">{toast.text}</div>
          </div>
          <button className="toast-close" title="关闭提示" onClick={() => setToast(null)}>
            <IcClose />
          </button>
        </div>
      )}
      <TooltipLayer />
    </div>
  );
}

// ==================== 起始页 ====================

function StartPage({
  onNewHost,
  onOpenPicker,
}: {
  onNewHost: () => void;
  onOpenPicker: () => void;
}) {
  return (
    <div className="start-page">
      <div className="start-card start-card-about">
        <div className="start-top">
          <div className="start-brand">
            <div className="start-logo"><BrandLogo size={48} /></div>
            <div className="start-brand-text">
              <h1 className="start-title">SSH Tools</h1>
              <p className="start-sub">Tauri 2 · 桌面版 v0.3.53</p>
            </div>
          </div>
          <div className="start-actions">
            <button className="btn-primary" onClick={onOpenPicker}>选择设备</button>
            <button className="btn-ghost" onClick={onNewHost}>新建主机</button>
          </div>
        </div>

        <div className="start-about">
          <div className="start-about-row">
            <span>能力</span>
            <span className="start-about-tags">
              {["SSH 终端", "语义高亮", "多级跳板", "SFTP 文件", "内置编辑器", "压缩日志预览", "3D 点云预览", "图片预览", "机内板卡模板", "MQTT 调试"].map((item, i, arr) => (
                <span className="start-about-tag" key={item}>{item}{i < arr.length - 1 ? " ·" : ""}</span>
              ))}
            </span>
          </div>
          <div className="start-about-row">
            <span>技术栈</span>
            <span className="start-about-line">Rust（russh / russh-sftp / rumqttc）+ React + xterm.js + CodeMirror 6</span>
          </div>
          <div className="start-about-row">
            <span>本地数据</span>
            <span className="start-about-line">主机、分组、Broker、目录书签与审计记录保存在本机 SQLite</span>
          </div>
        </div>
        <div className="start-hints">
          <span><kbd>Ctrl+K</kbd> 快速切换</span>
          <span><kbd>Ctrl+/</kbd> 快捷键</span>
          <span>双击主机可重连</span>
        </div>
      </div>
    </div>
  );
}

// ==================== 品牌图标 ====================

function BrandLogo({ size = 28 }: { size?: number }) {
  const gid = useId().replace(/:/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label="SSH Tools"
      style={{ display: "block", flex: "0 0 auto" }}
    >
      <defs>
        <linearGradient id={`brand-${gid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1aa394" />
          <stop offset="100%" stopColor="#0b5f54" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="8" fill={`url(#brand-${gid})`} />
      <rect
        x="1.6"
        y="1.6"
        width="28.8"
        height="28.8"
        rx="7.4"
        fill="none"
        stroke="rgba(255,255,255,0.28)"
        strokeWidth="0.8"
      />
      <path
        d="M9 10.6 L14.2 16 L9 21.4"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="17.6" y="19.2" width="6.8" height="2.3" rx="1.15" fill="#ffffff" />
    </svg>
  );
}

// ==================== 工具图标 ====================

function ToolIcon({ name }: { name: string }) {
  if (name === "终端") {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="3" width="12" height="10" rx="2" />
        <polyline points="5,7 7,9 5,11" />
        <line x1="8.6" y1="11" x2="11" y2="11" />
      </svg>
    );
  }
  if (name === "SFTP") {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 5.2 h4.2 l1.4 1.6 h6.4 v6.2 h-12 z" />
        <path d="M2 5.2 v-1.6 h4 l1.3 1.6" />
      </svg>
    );
  }
  if (name === "日志") {
    return (
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.4" y="2.4" width="11.2" height="11.2" rx="2" />
        <line x1="5" y1="5.4" x2="11" y2="5.4" />
        <line x1="5" y1="8" x2="11" y2="8" />
        <line x1="5" y1="10.6" x2="8.8" y2="10.6" />
      </svg>
    );
  }
  return null;
}

// ===== 设备状态聚合命令（完全复刻旧版 device_status_panel.py 的 SAMPLE_CMD）=====
const SAMPLE_CMD = [
  "grep -E '^cpu ' /proc/stat; sleep 1; grep -E '^cpu ' /proc/stat",
  "grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo",
  "df -P / | tail -1",
  "cat /proc/loadavg",
  "cut -d' ' -f1 /proc/uptime",
  "for f in /sys/class/thermal/thermal_zone*/temp; do [ -r \"$f\" ] && echo \"TZ $(cat ${f%temp}type 2>/dev/null) $(cat $f 2>/dev/null)\"; done",
  "for p in /sys/class/power_supply/*; do [ -d \"$p\" ] || continue; echo \"PS $(basename $p) type=$(cat $p/type 2>/dev/null) temp=$(cat $p/temp 2>/dev/null) cap=$(cat $p/capacity 2>/dev/null) status=$(cat $p/status 2>/dev/null)\"; done",
  "for h in /sys/class/hwmon/hwmon*; do [ -d \"$h\" ] || continue; hn=$(cat $h/name 2>/dev/null); for f in $h/temp*_input; do [ -r \"$f\" ] || continue; echo \"HWM $hn $(basename $f) $(cat $f 2>/dev/null) $(cat ${f%_input}_label 2>/dev/null)\"; done; done",
  "command -v ip >/dev/null 2>&1 && ip -o -4 addr show 2>/dev/null",
  "for i in /sys/class/net/*; do [ -e \"$i/wireless\" ] && echo \"WIFI $(basename $i)\"; done",
  "command -v iwgetid >/dev/null 2>&1 && echo \"SSID $(iwgetid -r 2>/dev/null)\"",
].join("; ");

interface NetIface {
  ifindex: string;
  name: string;
  ipv4: string;
  wireless: boolean;
}

interface SysOverview {
  loading: boolean;
  err: string | null;
  cpuLoad?: string;
  cpuPct?: number;
  memTotalMB?: number;
  memAvailableMB?: number;
  memPct?: number;
  memUsedMB?: number;
  dfRootPct?: number;
  dfRootGB?: string;
  dfRootUsedKB?: number;
  dfRootTotalKB?: number;
  load1?: number;
  uptimeSec?: number;
  thermalZones?: Array<{ name: string; temp: number }>;
  hwmonSensors?: Array<{ name: string; temp: number; label: string }>;
  powerSupplies?: Array<{ name: string; type: string; temp?: number; cap?: number; status?: string }>;
  netIfaces?: NetIface[];
  ssid?: string;
  refreshedAt?: number;
}

function _parseSample(raw: string): SysOverview {
  const out: SysOverview = { loading: false, err: null };

  // 1. /proc/stat — 读取 1 秒间隔的两次汇总行，算真实 CPU 使用率
  const cpuLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^cpu\s+\d+/.test(l));
  if (cpuLines.length >= 2) {
    const parseCpu = (line: string) => line.split(/\s+/).slice(1).map(Number);
    const a = parseCpu(cpuLines[0]);
    const b = parseCpu(cpuLines[1]);
    if (a.length >= 4 && b.length >= 4) {
      const totalA = a.slice(0, 8).reduce((s, n) => s + (Number.isFinite(n) ? n : 0), 0);
      const totalB = b.slice(0, 8).reduce((s, n) => s + (Number.isFinite(n) ? n : 0), 0);
      const idleA = a[3] + (a[4] ?? 0);
      const idleB = b[3] + (b[4] ?? 0);
      const dTotal = totalB - totalA;
      const dIdle = idleB - idleA;
      if (dTotal > 0) {
        out.cpuPct = Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 1000) / 10));
      }
    }
  }

  // 2. /proc/meminfo
  const memTotal = /MemTotal:\s+(\d+)/.exec(raw);
  const memAvail = /MemAvailable:\s+(\d+)/.exec(raw);
  if (memTotal) {
    const total = Number(memTotal[1]); // kB
    out.memTotalMB = Math.round(total / 1024);
    if (memAvail) {
      const avail = Number(memAvail[1]);
      const used = total - avail;
      out.memUsedMB = Math.round(used / 1024);
      out.memPct = Math.round((used / total) * 100);
      out.memAvailableMB = Math.round(avail / 1024);
    }
  }

  // 3. df -P / 最后一行
  const dfLine = raw.split(/\r?\n/).find((ln) => /^\/dev\//.test(ln) && ln.trim().endsWith("/"));
  if (dfLine) {
    const parts = dfLine.split(/\s+/).filter(Boolean);
    // /dev/sda1 123456789 87654321 35000000 72% /
    if (parts.length >= 5) {
      const used = Number(parts[2]);
      const total = Number(parts[1]);
      const pctStr = parts[4].replace("%", "");
      out.dfRootUsedKB = used;
      out.dfRootTotalKB = total;
      out.dfRootGB = `${(total / 1024 / 1024).toFixed(1)}G`;
      out.dfRootPct = parseInt(pctStr, 10) || Math.round((used / total) * 100);
    }
  }

  // 4. loadavg（cat /proc/loadavg，允许行首带 shell 提示符等前缀）
  const loadLine = raw
    .split(/\r?\n/)
    .find((l) => /(\d+\.\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)/.test(l) && !/^(Mem|TZ|PS|HWM|SSID|WIFI)\b/.test(l.trim()));
  const loadMatch = loadLine
    ? /(\d+\.\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)/.exec(loadLine)
    : null;
  if (loadMatch) {
    const loads = [loadMatch[1], loadMatch[2], loadMatch[3]];
    out.cpuLoad = loads.join(" / ");
    out.load1 = parseFloat(loads[0]);
  }

  // 5. uptime (cut -d' ' -f1)
  const upMatch = raw.split(/\r?\n/).find((l) => /^[0-9]+(\.[0-9]+)?$/.test(l.trim()));
  if (upMatch) out.uptimeSec = Math.floor(parseFloat(upMatch.trim()));

  // 6. 温度 TZ lines
  const tzRe = /^TZ\s+(\S+)\s+(\d+)/;
  const thermal: Array<{ name: string; temp: number }> = [];
  for (const ln of raw.split(/\r?\n/)) {
    const m = tzRe.exec(ln.trim());
    if (m) thermal.push({ name: m[1], temp: Number(m[2]) / 1000 });
  }
  if (thermal.length) out.thermalZones = thermal;

  // 7. hwmon HWM lines
  const hwmRe = /^HWM\s+(\S+)\s+(\S+)\s+(\d+)\s+(.*)$/;
  const hwmon: Array<{ name: string; temp: number; label: string }> = [];
  for (const ln of raw.split(/\r?\n/)) {
    const m = hwmRe.exec(ln.trim());
    if (m) hwmon.push({ name: m[1], temp: Number(m[3]) / 1000, label: m[4] });
  }
  if (hwmon.length) out.hwmonSensors = hwmon;

  // 8. 电源 PS lines
  const psRe = /^PS\s+(\S+)\s+type=(\S+)(?:\s+temp=(\d+))?(?:\s+cap=(\d+))?(?:\s+status=(\S+))?/;
  const pss: Array<{ name: string; type: string; temp?: number; cap?: number; status?: string }> = [];
  for (const ln of raw.split(/\r?\n/)) {
    const m = psRe.exec(ln.trim());
    if (m) pss.push({
      name: m[1], type: m[2],
      temp: m[3] ? Number(m[3]) / 1000 : undefined,
      cap: m[4] ? Number(m[4]) : undefined,
      status: m[5],
    });
  }
  if (pss.length) out.powerSupplies = pss;

  // 9. ip -o -4 addr show
  const ipRe = /^(\d+):\s+(\S+)\s+inet\s+(\S+)\//;
  const ifaces: NetIface[] = [];
  const wirelessNames = new Set<string>();
  for (const ln of raw.split(/\r?\n/)) {
    const trimmed = ln.trim();
    if (trimmed.startsWith("WIFI ")) {
      const name = trimmed.slice(5).trim();
      wirelessNames.add(name);
    }
    const m = ipRe.exec(trimmed);
    if (m) ifaces.push({ ifindex: m[1], name: m[2], ipv4: m[3], wireless: wirelessNames.has(m[2]) });
  }
  if (ifaces.length) out.netIfaces = ifaces;

  // 10. SSID
  const ssidMatch = /^SSID\s+(.*)$/m.exec(raw);
  if (ssidMatch) out.ssid = ssidMatch[1].trim();

  return out;
}

function _fmtUptime(sec?: number): string {
  if (sec == null) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}天 ${h}小时 ${m}分`;
  if (h) return `${h}小时 ${m}分`;
  return `${m}分钟`;
}

function SessionView({
  session,
  visible = true,
  hosts,
  onToast,
  onConnectResult,
  reconnectSignal,
  onClosed,
}: {
  session: Session;
  visible?: boolean;
  hosts: Host[];
  reconnectSignal?: number;
  onClosed?: (hostId: number) => void;
  onSwitchTab: (tab: string) => void;
  onToast: (text: string, ok?: boolean) => void;
  onConnectResult: (hostId: number, ok: boolean, message?: string) => void;
}) {
  const host = hosts.find((h) => h.id === session.hostId) ?? null;
  const [sftpMounted, setSftpMounted] = useState(false);

  useEffect(() => {
    if (session.activeTab === "SFTP") setSftpMounted(true);
  }, [session.activeTab]);

  return (
    <div className="session-view">
      {!host ? (
        <div className="placeholder-page">该会话对应的主机已被删除</div>
      ) : (
        <>
          {/* 终端常驻（切到 SFTP/日志时隐藏），避免切换标签把 shell 断掉 */}
          <TerminalView
            sessionId={session.id}
            hostId={host.id}
            hostName={host.name}
            password={session.password ?? null}
            active={session.activeTab === "终端"}
            visible={visible}
            startupCommands={host.startupCommands ?? ""}
            reconnectSignal={reconnectSignal}
            onClosed={() => onClosed?.(host.id)}
            onConnected={() => onConnectResult(host.id, true)}
            onFailed={(msg) => onConnectResult(host.id, false, msg)}
            onToast={onToast}
          />
          {sftpMounted && (
            <div className={"view-overlay" + (session.activeTab === "SFTP" ? "" : " view-hidden")}>
              <SftpView hostId={host.id} onToast={onToast} />
            </div>
          )}
          {session.activeTab === "日志" && (
            <div className="view-overlay">
              <LogViewer hostId={host.id} hostName={host.name} onToast={onToast} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ==================== 设备状态浮层 ====================

function DeviceStatusPanel({ host }: { host: Host }) {
  const [ov, setOv] = useState<SysOverview>({ loading: false, err: null });

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      setOv((prev) => ({ ...prev, loading: true, err: null }));
      invoke<string>("ssh_exec", { hostId: host.id, command: SAMPLE_CMD })
        .then((raw) => {
          if (cancelled) return;
          setOv({ ..._parseSample(raw), loading: false, err: null, refreshedAt: Date.now() });
        })
        .catch((e) => {
          if (cancelled) return;
          setOv({ loading: false, err: String(e) });
        });
    };
    load();
    const timer = window.setInterval(load, 4000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [host.id]);

  const cpuTemp = ov.thermalZones?.find((t) => /x86_pkg|cpu/i.test(t.name))?.temp ?? ov.thermalZones?.[0]?.temp;
  const gpuTemp = ov.hwmonSensors?.find((s) => /gpu/i.test(s.label) || /gpu|nvidia|amd/i.test(s.name))?.temp;
  const battery = ov.powerSupplies?.find((p) => /BATT/i.test(p.name) || /Battery/i.test(p.type));

  const bar = (pct?: number) => (
    <div className="stat-track">
      <div
        className="stat-fill"
        style={{ width: Math.min(100, pct ?? 0) + "%", background: (pct ?? 0) > 85 ? "#dc2626" : (pct ?? 0) > 65 ? "#c2410c" : "#0f7c6e" }}
      />
    </div>
  );

  return (
    <div className="side-block side-device">
      <div className="side-block-head">
        <span>设备状态</span>
        <span className="side-refresh">
          {ov.loading ? "读取中…" : ov.err ? "读取失败" : "每 4 秒刷新"}
        </span>
      </div>

      {ov.err && <div className="side-err">{ov.err.slice(0, 60)}</div>}

      <div className="side-metrics">
        <div className="side-metric"><label>运行时间</label><b>{_fmtUptime(ov.uptimeSec)}</b></div>
        <div className="side-metric">
          <label>CPU 负载</label>
          <b className="mono">{ov.cpuPct != null ? `${ov.cpuPct.toFixed(1)}%` : ov.cpuLoad ?? "—"}</b>
          {ov.cpuPct != null && ov.cpuLoad && <small className="side-sub">load {ov.cpuLoad}</small>}
        </div>
        {cpuTemp != null && <div className="side-metric"><label>CPU 温度</label><b className={cpuTemp > 75 ? "warn" : "ok"}>{cpuTemp.toFixed(1)}°C</b></div>}
        {gpuTemp != null && <div className="side-metric"><label>GPU 温度</label><b className={gpuTemp > 80 ? "warn" : "ok"}>{gpuTemp.toFixed(1)}°C</b></div>}
        {ov.ssid && <div className="side-metric"><label>SSID</label><b className="mono">{ov.ssid}</b></div>}
        {battery?.cap != null && <div className="side-metric"><label>电池</label><b>{battery.cap}%</b></div>}
      </div>

      {ov.memPct != null && (
        <div className="side-meter">
          <div className="side-meter-head"><span>内存</span><span className="mono">{ov.memUsedMB}/{ov.memTotalMB} MB · {ov.memPct}%</span></div>
          {bar(ov.memPct)}
        </div>
      )}
      {ov.dfRootPct != null && (
        <div className="side-meter">
          <div className="side-meter-head"><span>磁盘 /</span><span className="mono">{ov.dfRootGB} · {ov.dfRootPct}%</span></div>
          {bar(ov.dfRootPct)}
        </div>
      )}
      {(ov.netIfaces?.length ?? 0) > 0 && (
        <div className="side-net">
          {ov.netIfaces!.map((i) => (
            <div key={i.name} className="side-net-row">
              <span>{i.wireless ? "WiFi " : ""}{i.name}</span>
              <b className="mono">{i.ipv4}</b>
            </div>
          ))}
        </div>
      )}

      <div className="side-foot">
        {ov.err ? "—" : "刷新于 " + new Date(ov.refreshedAt ?? Date.now()).toLocaleTimeString()}
      </div>
    </div>
  );
}

