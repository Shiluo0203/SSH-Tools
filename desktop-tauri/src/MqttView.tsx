import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { MqttBroker, Session } from "./types";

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
  dir: "in" | "out";
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  ts: string;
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
        setMsgs((prev) =>
          [
            {
              dir: "in" as const,
              topic: p.topic || "",
              payload: p.payload || "",
              qos: p.qos ?? 0,
              retain: p.retain ?? false,
              ts: p.ts,
            },
            ...prev,
          ].slice(0, 800)
        );
      }
    });
    return () => {
      un.then((f) => f());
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
      setMsgs((prev) =>
        [
          {
            dir: "out" as const,
            topic: t,
            payload: pubPayload,
            qos: pubQos,
            retain: pubRetain,
            ts: new Date().toLocaleTimeString(),
          },
          ...prev,
        ].slice(0, 800)
      );
      onToast(`已发布到 ${t}`);
    } catch (e: any) {
      onToast(`发布失败：${e}`, false);
    }
  }

  const filtered = useMemo(() => {
    const q = topicFilter.trim();
    if (!q) return msgs;
    return msgs.filter((m) => m.topic.includes(q));
  }, [msgs, topicFilter]);

  if (!broker) return <div className="placeholder-page">Broker 不存在（可能已被删除）</div>;

  const tabs = session.tabs;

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
                <span>{msgs.length}</span>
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
              value={topicFilter}
              onChange={(e) => setTopicFilter(e.target.value)}
            />
            <label className="logv-chk">
              <input type="checkbox" checked={pause} onChange={(e) => setPause(e.target.checked)} />
              暂停接收
            </label>
            <button className="btn-mini" onClick={() => setMsgs([])}>
              清空
            </button>
            <span className="logv-count">{filtered.length} 条</span>
          </div>

          <div className="mqtt-msgs">
            <div className="mqtt-msg-head">
              <span>时间</span>
              <span>方向</span>
              <span>Topic</span>
              <span>Payload</span>
            </div>
            {filtered.length === 0 && (
              <div className="fp-tip">{connected ? "等待消息…" : "未连接 Broker"}</div>
            )}
            {filtered.map((m, i) => (
              <div
                key={i}
                className="mqtt-msg-row"
                onClick={() => setSelectedMsg(m)}
                title="点击查看完整 payload"
              >
                <span className="m-ts">{m.ts}</span>
                <span className={"m-dir " + m.dir}>{m.dir === "in" ? "收" : "发"}</span>
                <span className="m-topic">{m.topic}</span>
                <span className="m-payload">{m.payload.replace(/\n/g, " ")}</span>
              </div>
            ))}
          </div>

          {selectedMsg && (
            <div className="mqtt-detail">
              <div className="mqtt-detail-head">
                <span>{selectedMsg.topic}</span>
                <span className="m-ts">
                  {selectedMsg.ts} · QoS {selectedMsg.qos}
                  {selectedMsg.retain ? " · retain" : ""}
                </span>
                <button className="btn-mini" onClick={() => setSelectedMsg(null)}>
                  关闭
                </button>
              </div>
              <pre>{selectedMsg.payload}</pre>
            </div>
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
