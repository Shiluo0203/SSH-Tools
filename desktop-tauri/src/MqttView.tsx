import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { MqttBroker, Session } from "./types";
import { save } from "@tauri-apps/plugin-dialog";
import { beginPaneResize, readStoredSize } from "./paneResize";
import { useResizableColumns, ResizableTh, type ColSpec } from "./resizableColumns";

const MQTT_DETAIL_HEIGHT_KEY = "sshtools.layout.mqttDetailHeight.v1";
const MQTT_COLUMNS_KEY = "sshtools.table.mqtt.v1";
const MQTT_COLUMNS: ColSpec[] = [
  { key: "ts", defaultWidth: 92, min: 72 },
  { key: "dir", defaultWidth: 40, min: 34 },
  { key: "topic", defaultWidth: 200, min: 86 },
  { key: "payload", defaultWidth: 420, min: 120 },
];

const PER_TOPIC_LIMIT = 500;
const TOTAL_LIMIT = 1800;
const MQTT_BATCH_SIZE = 2000;

interface MqttEventPayload {
  sessionId: string;
  kind: "connected" | "disconnected" | "error" | "message";
  topic?: string | null;
  payload?: string | null;
  qos?: number | null;
  retain?: boolean | null;
  ts: string;
  message?: string | null;
}

interface Msg {
  seq: number;
  dir: "in" | "out";
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  ts: string;
}

function loadMuted(brokerId?: number): string[] {
  if (!brokerId) return [];
  try {
    const raw = localStorage.getItem(`sshtools.mqtt.muted.${brokerId}`);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function flattenJson(obj: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flattenJson(v as Record<string, unknown>, path));
    } else {
      out[path] = JSON.stringify(v);
    }
  }
  return out;
}

function diffJson(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Array<{ path: string; before?: string; after?: string }> {
  const a = flattenJson(before);
  const b = flattenJson(after);
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
  const out: Array<{ path: string; before?: string; after?: string }> = [];
  for (const k of keys) {
    if (a[k] !== b[k]) out.push({ path: k, before: a[k], after: b[k] });
  }
  return out;
}

function loadSubs(brokerId?: number): string[] {
  if (!brokerId) return [];
  try {
    const raw = localStorage.getItem(`sshtools.mqtt.subs.${brokerId}`);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export default function MqttView({
  session,
  broker,
  onToast,
  onTab,
  onConnectionChange,
}: {
  session: Session;
  broker: MqttBroker | undefined;
  onToast: (text: string, ok?: boolean) => void;
  onTab: (tab: string) => void;
  onConnectionChange?: (connected: boolean) => void;
}) {
  const [connected, setConnected] = useState(false);
  const msgCols = useResizableColumns(MQTT_COLUMNS_KEY, MQTT_COLUMNS);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("未连接");
  const [subs, setSubs] = useState<string[]>(() => loadSubs(broker?.id));
  const [subsBroker, setSubsBroker] = useState<number | undefined>(broker?.id);
  const [activeSubs, setActiveSubs] = useState<Set<string>>(new Set());
  const [subInput, setSubInput] = useState("");
  const [subQos, setSubQos] = useState(0);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [topicFilter, setTopicFilter] = useState("");
  const [pause, setPause] = useState(false);
  const [selectedMsg, setSelectedMsg] = useState<Msg | null>(null);
  const [detailHeight, setDetailHeight] = useState(() =>
    readStoredSize(MQTT_DETAIL_HEIGHT_KEY, 180, 90, 520)
  );
  const [muted, setMuted] = useState<Set<string>>(() => new Set(loadMuted(broker?.id)));
  const [latestOnly, setLatestOnly] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const seqRef = useRef(0);
  const mutedStoreKey = `sshtools.mqtt.muted.${broker?.id ?? 0}`;
  const [pubTopic, setPubTopic] = useState("");
  const [pubPayload, setPubPayload] = useState("{\n  \"msg\": \"hello\"\n}");
  const [pubQos, setPubQos] = useState(0);
  const [pubRetain, setPubRetain] = useState(false);
  const pausedRef = useRef(false);
  const sid = session.id;

  const updateConnected = (next: boolean) => {
    setConnected(next);
    onConnectionChange?.(next);
  };

  useEffect(() => {
    return () => onConnectionChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const storeKey = `sshtools.mqtt.subs.${broker?.id ?? 0}`;

  useEffect(() => {
    setSubs(loadSubs(broker?.id));
    setSubsBroker(broker?.id);
    setActiveSubs(new Set());
    updateConnected(false);
    setStatus("未连接");
    setMsgs([]);
    setSelectedMsg(null);
    setTotalCount(0);
    seqRef.current = 0;
    setMuted(new Set(loadMuted(broker?.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [broker?.id]);

  useEffect(() => {
    if (!broker?.id || subsBroker !== broker.id) return;
    try {
      localStorage.setItem(storeKey, JSON.stringify(subs));
    } catch {
      /* ignore */
    }
  }, [subs, broker?.id, subsBroker, storeKey]);

  useEffect(() => {
    pausedRef.current = pause;
  }, [pause]);

  useEffect(() => {
    try {
      localStorage.setItem(mutedStoreKey, JSON.stringify(Array.from(muted)));
    } catch {
      /* ignore */
    }
  }, [muted, mutedStoreKey]);

  const appendMessages = (incoming: Msg[]) => {
    if (!incoming.length) return;
    setTotalCount((n) => n + incoming.length);
    if (pausedRef.current) return;
    setMsgs((prev) => {
      // 每个子话题独立 500 条环形缓冲，再合并成总时间线；高频心跳不会冲掉低频关键消息
      const byTopic = new Map<string, Msg[]>();
      for (const m of prev) {
        const arr = byTopic.get(m.topic);
        if (arr) arr.push(m);
        else byTopic.set(m.topic, [m]);
      }
      for (const m of incoming) {
        const arr = byTopic.get(m.topic);
        if (arr) {
          arr.unshift(m);
          if (arr.length > PER_TOPIC_LIMIT) arr.length = PER_TOPIC_LIMIT;
        } else {
          byTopic.set(m.topic, [m]);
        }
      }
      const flat: Msg[] = [];
      for (const arr of byTopic.values()) {
        for (const m of arr) flat.push(m);
      }
      flat.sort((a, b) => b.seq - a.seq);
      return flat.slice(0, TOTAL_LIMIT);
    });
  };
  const appendRef = useRef(appendMessages);
  appendRef.current = appendMessages;

  useEffect(() => {
    const un = listen<MqttEventPayload>("mqtt:event", (e) => {
      const p = e.payload;
      if (p.sessionId !== sid) return;
      if (p.kind === "connected") {
        updateConnected(true);
        setStatus("已连接");
        onToast("MQTT 已连接");
      } else if (p.kind === "disconnected") {
        updateConnected(false);
        setActiveSubs(new Set());
        setStatus(p.message || "已断开");
      } else if (p.kind === "error") {
        updateConnected(false);
        setActiveSubs(new Set());
        setStatus(p.message || "连接错误");
      } else if (p.kind === "message" && !pausedRef.current) {
        appendRef.current([
          {
            seq: ++seqRef.current,
            dir: "in",
            topic: p.topic || "",
            payload: p.payload || "",
            qos: p.qos ?? 0,
            retain: p.retain ?? false,
            ts: p.ts,
          },
        ]);
      }
    });
    const unBatch = listen<MqttEventPayload[]>("mqtt:batch", (e) => {
      const events = Array.isArray(e.payload) ? e.payload : [];
      if (!events.length || pausedRef.current) return;
      const incoming: Msg[] = [];
      for (const p of events) {
        if (p.sessionId !== sid || p.kind !== "message") continue;
        incoming.push({
          seq: ++seqRef.current,
          dir: "in",
          topic: p.topic || "",
          payload: p.payload || "",
          qos: p.qos ?? 0,
          retain: p.retain ?? false,
          ts: p.ts,
        });
        if (incoming.length >= MQTT_BATCH_SIZE) break;
      }
      appendRef.current(incoming);
    });
    return () => {
      un.then((f) => f());
      unBatch.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  async function connect() {
    if (!broker) return;
    setBusy(true);
    setStatus("连接中…");
    try {
      const got = await invoke<string>("mqtt_connect", { brokerId: broker.id });
      setStatus(`会话 ${got}`);
      // 连接成功后恢复“连接页”里保存的订阅；订阅页的接收开关不会改动这份配置。
      const restored: string[] = [];
      for (const t of subs) {
        try {
          await invoke("mqtt_subscribe", { sessionId: sid, topic: t, qos: 0 });
          restored.push(t);
        } catch {
          /* 单个 topic 失败不阻塞其他订阅 */
        }
      }
      setActiveSubs(new Set(restored));
      if (subs.length && restored.length < subs.length) {
        onToast(`已连接，${subs.length - restored.length} 个订阅恢复失败`, false);
      }
    } catch (e: any) {
      updateConnected(false);
      setActiveSubs(new Set());
      setStatus(String(e));
      onToast(`连接失败：${e}`, false);
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    const previous = new Set(activeSubs);
    updateConnected(false);
    setActiveSubs(new Set());
    setStatus("已断开");
    try {
      await invoke("mqtt_disconnect", { sessionId: sid });
    } catch (e: any) {
      updateConnected(true);
      setActiveSubs(previous);
      setStatus("已连接");
      onToast(`断开失败：${e}`, false);
    }
  }

  async function subscribe() {
    const t = subInput.trim();
    if (!t) return;
    const isNew = !subs.includes(t);
    try {
      if (isNew) setSubs((prev) => [...prev, t]);
      if (connected) {
        await invoke("mqtt_subscribe", { sessionId: sid, topic: t, qos: subQos });
        setActiveSubs((prev) => new Set(prev).add(t));
      }
      setSubInput("");
      if (isNew) {
        onToast(connected ? `已保存并订阅 ${t}` : `已保存 ${t}，连接后自动订阅`);
      }
    } catch (e: any) {
      if (isNew) setSubs((prev) => prev.filter((x) => x !== t));
      onToast(`订阅失败：${e}`, false);
    }
  }

  function removeSubscription(t: string) {
    const wasActive = activeSubs.has(t);
    setSubs((prev) => prev.filter((x) => x !== t));
    setActiveSubs((prev) => {
      const n = new Set(prev);
      n.delete(t);
      return n;
    });
    if (connected && wasActive) {
      invoke("mqtt_unsubscribe", { sessionId: sid, topic: t }).catch((e: any) =>
        onToast(`取消订阅失败：${e}`, false)
      );
    }
  }

  async function toggleReceive(t: string, next: boolean) {
    if (!connected) {
      onToast("先连接 Broker 才能切换接收", false);
      return;
    }
    try {
      if (next) {
        await invoke("mqtt_subscribe", { sessionId: sid, topic: t, qos: 0 });
        setActiveSubs((prev) => new Set(prev).add(t));
      } else {
        await invoke("mqtt_unsubscribe", { sessionId: sid, topic: t });
        setActiveSubs((prev) => {
          const n = new Set(prev);
          n.delete(t);
          return n;
        });
      }
    } catch (e: any) {
      onToast(`${next ? "恢复" : "暂停"}接收失败：${e}`, false);
    }
  }

  async function publish() {
    const t = pubTopic.trim();
    if (!t) {
      onToast("请填写发布 Topic", false);
      return;
    }
    try {
      await invoke("mqtt_publish", {
        sessionId: sid,
        topic: t,
        payload: pubPayload,
        qos: pubQos,
        retain: pubRetain,
      });
      appendRef.current([
        {
          seq: ++seqRef.current,
          dir: "out",
          topic: t,
          payload: pubPayload,
          qos: pubQos,
          retain: pubRetain,
          ts: new Date().toLocaleTimeString(),
        },
      ]);
      onToast(`已发布到 ${t}`);
    } catch (e: any) {
      onToast(`发布失败：${e}`, false);
    }
  }

  const filtered = useMemo(() => {
    const q = topicFilter.trim().toLowerCase();
    let list = msgs.filter((m) => !muted.has(m.topic));
    if (q) list = list.filter((m) => m.topic.toLowerCase().includes(q));
    if (latestOnly) {
      const seen = new Set<string>();
      list = list.filter((m) => {
        if (seen.has(m.topic)) return false;
        seen.add(m.topic);
        return true;
      });
    }
    return list;
  }, [msgs, topicFilter, muted, latestOnly]);

  const allTopics = useMemo(() => {
    const s = new Set<string>();
    for (const m of msgs) s.add(m.topic);
    return Array.from(s).sort();
  }, [msgs]);

  const selectedDiff = useMemo(() => {
    if (!selectedMsg) return null;
    const prevSame = msgs.find(
      (m) => m.topic === selectedMsg.topic && m.dir === selectedMsg.dir && m.seq < selectedMsg.seq
    );
    if (!prevSame) return null;
    const a = parseObject(prevSame.payload);
    const b = parseObject(selectedMsg.payload);
    if (!a || !b) return null;
    return diffJson(a, b);
  }, [selectedMsg, msgs]);

  const toggleMute = (topic: string) => {
    setMuted((prev) => {
      const n = new Set(prev);
      if (n.has(topic)) n.delete(topic);
      else n.add(topic);
      return n;
    });
  };

  async function exportLogs() {
    if (!msgs.length) {
      onToast("还没有可导出的消息", false);
      return;
    }
    try {
      const path = await save({
        defaultPath: `mqtt-${broker?.name || "log"}-${Date.now()}.jsonl`,
        filters: [{ name: "JSON Lines", extensions: ["jsonl"] }],
      });
      if (!path) return;
      const ordered = [...msgs].sort((a, b) => a.seq - b.seq);
      const lines = ordered.map((m) =>
        JSON.stringify({
          ts: m.ts,
          dir: m.dir,
          topic: m.topic,
          qos: m.qos,
          retain: m.retain,
          payload: m.payload,
        })
      );
      await invoke("local_write_text", {
        path: String(path),
        content: lines.join("\n") + "\n",
        eol: "\n",
        bom: false,
      });
      onToast(`已导出 ${ordered.length} 条消息`);
    } catch (e: any) {
      onToast(`导出失败：${e}`, false);
    }
  }

  if (!broker) return <div className="placeholder-page">Broker 不存在（可能已被删除）</div>;

  const tabs = session.tabs;

  function beginDetailResize(e: ReactPointerEvent<HTMLDivElement>) {
    const start = detailHeight;
    let current = start;
    beginPaneResize(
      e,
      "y",
      (delta) => {
        current = Math.max(90, Math.min(520, start - delta));
        setDetailHeight(current);
      },
      () => {
        try {
          localStorage.setItem(MQTT_DETAIL_HEIGHT_KEY, String(Math.round(current)));
        } catch {
          /* ignore */
        }
      }
    );
  }

  function resetDetailHeight() {
    setDetailHeight(180);
    try {
      localStorage.removeItem(MQTT_DETAIL_HEIGHT_KEY);
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="mqtt">
      <div className="sub-tabs">
        <nav className="seg">
          {tabs.map((t) => (
            <button
              key={t}
              className={"seg-btn" + (session.activeTab === t ? " active" : "")}
              onClick={() => onTab(t)}
            >
              {t}
            </button>
          ))}
        </nav>
        <span className={"mqtt-state " + (connected ? "ok" : "off")}>
          <i />
          {status}
        </span>
      </div>

      {session.activeTab === "连接" && (
        <div className="mqtt-connect">
          <div className="mqtt-card">
            <div className="mqtt-card-head">
              <div>
                <h3>{broker.name}</h3>
                <p className="mqtt-addr">
                  {broker.host}:{broker.port}
                  {broker.username ? ` · ${broker.username}` : ""}
                </p>
              </div>
              {connected ? (
                <button className="btn-ghost" onClick={disconnect} disabled={busy}>
                  断开
                </button>
              ) : (
                <button className="btn-primary" onClick={connect} disabled={busy}>
                  {busy ? "连接中…" : "连接"}
                </button>
              )}
            </div>
            <div className="mqtt-stats">
              <div>
                <label>状态</label>
                <span className={connected ? "txt-ok" : ""}>{connected ? "已连接" : "未连接"}</span>
              </div>
              <div>
                <label>订阅</label>
                <span>{subs.length}</span>
              </div>
              <div>
                <label>消息</label>
                <span title={`累计 ${totalCount} 条，当前缓冲 ${msgs.length} 条（每话题 ${PER_TOPIC_LIMIT} 条）`}>
                  {totalCount}
                </span>
              </div>
              <div>
                <label>备注</label>
                <span>{broker.notes || "—"}</span>
              </div>
            </div>
          </div>

          <div className="mqtt-card mqtt-sub-card">
            <div className="mqtt-sub-head">
              <div>
                <div className="mqtt-sub-title">已保存的订阅</div>
              </div>
              <span className="mqtt-sub-count">{subs.length} 个</span>
            </div>
            {subs.length === 0 && <div className="fp-tip">还没有订阅，在下方添加 Topic</div>}
            {subs.map((t) => (
              <div
                key={t}
                className="mqtt-sub-item"
                onDoubleClick={() => onTab("订阅")}
                title="双击进入「订阅」页查看接收"
              >
                <span className="mqtt-topic">{t}</span>
                <button className="btn-mini" onClick={() => removeSubscription(t)}>
                  删除
                </button>
              </div>
            ))}
            <div className="mqtt-sub-add">
              <input
                className="mqtt-input"
                placeholder="新增 Topic，支持 + 和 # 通配符"
                value={subInput}
                onChange={(e) => setSubInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") subscribe();
                }}
              />
              <select
                className="mqtt-select"
                value={subQos}
                onChange={(e) => setSubQos(Number(e.target.value))}
                title="新订阅使用的 QoS"
              >
                <option value={0}>QoS 0</option>
                <option value={1}>QoS 1</option>
                <option value={2}>QoS 2</option>
              </select>
              <button className="btn-mini" onClick={subscribe}>
                添加
              </button>
            </div>
          </div>
        </div>
      )}

      {session.activeTab === "订阅" && (
        <div className="mqtt-sub-page">
          <div className="mqtt-receive">
            <div className="mqtt-receive-head">
              <div>
                <div className="mqtt-receive-title">接收 Topic</div>
                <p className="mqtt-receive-note">
                  只控制本次连接接收，不会增删或改动连接页保存的订阅
                </p>
              </div>
              <span className="mqtt-receive-count">
                {connected ? `${activeSubs.size}/${subs.length} 接收` : "未连接"}
              </span>
            </div>
            {subs.length === 0 ? (
              <div className="mqtt-receive-empty">
                <span>连接页还没有保存订阅</span>
                <button className="btn-mini" onClick={() => onTab("连接")}>
                  去添加
                </button>
              </div>
            ) : (
              <div className="mqtt-sub-list">
                {subs.map((t) => {
                  const on = connected && activeSubs.has(t);
                  return (
                    <label
                      key={t}
                      className={"mqtt-receive-item" + (on ? " on" : "")}
                      title={connected ? "取消勾选只暂停本次接收，不会删除订阅" : "先连接 Broker"}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={!connected}
                        onChange={(e) => toggleReceive(t, e.target.checked)}
                      />
                      <span className="mqtt-topic">{t}</span>
                      <span className="mqtt-receive-state">
                        {connected ? (on ? "接收" : "暂停") : "待连接"}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mqtt-msg-bar">
            <input
              className="mqtt-input"
              placeholder="按 topic 过滤收到的消息"
              list="mqtt-topic-options"
              value={topicFilter}
              onChange={(e) => setTopicFilter(e.target.value)}
            />
            <datalist id="mqtt-topic-options">
              {allTopics.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
            <label className="logv-chk">
              <input type="checkbox" checked={pause} onChange={(e) => setPause(e.target.checked)} />
              暂停
            </label>
            <button
              className={"btn-mini" + (latestOnly ? " on" : "")}
              title="每个话题只保留最新一条快照"
              onClick={() => setLatestOnly((v) => !v)}
            >
              每话题最新
            </button>
            <button className="btn-mini" title="导出当前缓冲为 JSONL" onClick={exportLogs}>
              导出
            </button>
            <button
              className="btn-mini"
              onClick={() => {
                setMsgs([]);
                setSelectedMsg(null);
                setTotalCount(0);
                seqRef.current = 0;
              }}
            >
              清空
            </button>
            <span className="logv-count" title={`当前显示 ${filtered.length} 条，缓冲 ${msgs.length} 条`}>
              {filtered.length} 条
            </span>
            {muted.size > 0 && (
              <div className="mqtt-muted-row">
                <span className="mqtt-muted-label">已静音</span>
                {Array.from(muted).map((t) => (
                  <button
                    key={t}
                    className="mqtt-muted-chip"
                    title="点击取消静音"
                    onClick={() => toggleMute(t)}
                  >
                    {t} ×
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mqtt-msgs" style={msgCols.style}>
            <div className="mqtt-msg-head">
              <ResizableTh cols={msgCols} index={0}>时间</ResizableTh>
              <ResizableTh cols={msgCols} index={1}>方向</ResizableTh>
              <ResizableTh cols={msgCols} index={2}>Topic</ResizableTh>
              <ResizableTh cols={msgCols} index={3}>Payload</ResizableTh>
            </div>
            {filtered.length === 0 && (
              <div className="fp-tip">{connected ? "等待消息…" : "未连接 Broker"}</div>
            )}
            {filtered.map((m) => (
              <div
                key={m.seq}
                className={"mqtt-msg-row" + (selectedMsg?.seq === m.seq ? " active" : "")}
                onClick={() => setSelectedMsg(m)}
                title="点击查看完整 payload / 与上一条对比"
              >
                <span className="m-ts">{m.ts}</span>
                <span className={"m-dir " + m.dir}>{m.dir === "in" ? "收" : "发"}</span>
                <span className="m-topic">{m.topic}</span>
                <span className="m-payload">{m.payload.replace(/\n/g, " ")}</span>
              </div>
            ))}
          </div>

          {selectedMsg && (
            <>
              <div
                className="pane-resizer horizontal mqtt-detail-resizer"
                role="separator"
                aria-orientation="horizontal"
                title="拖拽调整消息详情高度，双击恢复默认"
                onPointerDown={beginDetailResize}
                onDoubleClick={resetDetailHeight}
              />
              <div
                className="mqtt-detail"
                style={{ height: detailHeight, flex: "0 0 auto", maxHeight: "none" }}
              >
                <div className="mqtt-detail-head">
                <span>{selectedMsg.topic}</span>
                <span className="m-ts">
                  {selectedMsg.ts} · QoS {selectedMsg.qos}
                  {selectedMsg.retain ? " · retain" : ""}
                </span>
                <button
                  className={"btn-mini" + (muted.has(selectedMsg.topic) ? " on" : "")}
                  title="静音后该子话题不再显示，但环形缓冲仍保留最近消息"
                  onClick={() => toggleMute(selectedMsg.topic)}
                >
                  {muted.has(selectedMsg.topic) ? "取消静音" : "静音该话题"}
                </button>
                <button className="btn-mini" onClick={() => setSelectedMsg(null)}>
                  关闭
                </button>
              </div>
              <pre>{selectedMsg.payload}</pre>
              {selectedDiff && selectedDiff.length > 0 && (
                <div className="mqtt-diff">
                  <div className="mqtt-diff-title">与同话题上一条的差异（{selectedDiff.length} 项）</div>
                  {selectedDiff.slice(0, 40).map((d) => (
                    <div className="mqtt-diff-row" key={d.path}>
                      <span className="mqtt-diff-path">{d.path}</span>
                      <span className="mqtt-diff-before">{d.before ?? "∅"}</span>
                      <span className="mqtt-diff-arrow">→</span>
                      <span className="mqtt-diff-after">{d.after ?? "∅"}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </>
          )}
        </div>
      )}

      {session.activeTab === "发布" && (
        <div className="mqtt-publish">
          <div className="mqtt-pub-row">
            <label>Topic</label>
            <input
              className="mqtt-input"
              placeholder="发布 Topic"
              value={pubTopic}
              onChange={(e) => setPubTopic(e.target.value)}
              disabled={!connected}
            />
          </div>
          <div className="mqtt-pub-row">
            <label>Payload</label>
            <textarea
              className="mqtt-textarea"
              rows={10}
              value={pubPayload}
              onChange={(e) => setPubPayload(e.target.value)}
              disabled={!connected}
            />
          </div>
          <div className="mqtt-pub-foot">
            <select
              className="mqtt-select"
              value={pubQos}
              onChange={(e) => setPubQos(Number(e.target.value))}
              disabled={!connected}
            >
              <option value={0}>QoS 0</option>
              <option value={1}>QoS 1</option>
              <option value={2}>QoS 2</option>
            </select>
            <label className="logv-chk">
              <input
                type="checkbox"
                checked={pubRetain}
                onChange={(e) => setPubRetain(e.target.checked)}
                disabled={!connected}
              />
              retain
            </label>
            <button className="btn-primary" onClick={publish} disabled={!connected}>
              发布
            </button>
            {!connected && <span className="mqtt-hint">先连接 Broker 才能发布</span>}
          </div>
        </div>
      )}
    </div>
  );
}
