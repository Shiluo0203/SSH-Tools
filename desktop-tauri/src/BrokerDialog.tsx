import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { MqttBroker } from "./types";

interface Props {
  open: boolean;
  broker?: MqttBroker | null;
  onClose: () => void;
  onSaved: () => void;
}

interface Form {
  id: number | null;
  name: string;
  host: string;
  port: number;
  clientId: string;
  username: string;
  password: string;
  keepalive: number;
  notes: string;
}

const EMPTY: Form = {
  id: null,
  name: "",
  host: "",
  port: 1883,
  clientId: "",
  username: "",
  password: "",
  keepalive: 60,
  notes: "",
};

export default function BrokerDialog({ open, broker, onClose, onSaved }: Props) {
  const [form, setForm] = useState<Form>(EMPTY);

  useEffect(() => {
    if (!open) return;
    setForm(
      broker
        ? {
            id: broker.id,
            name: broker.name,
            host: broker.host,
            port: broker.port,
            clientId: "",
            username: broker.username,
            password: "",
            keepalive: 60,
            notes: broker.notes,
          }
        : EMPTY
    );
  }, [open, broker]);

  if (!open) return null;

  const patch = <K extends keyof Form>(k: K, v: Form[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    if (!form.name.trim() || !form.host.trim()) {
      alert("名称和主机地址必填");
      return;
    }
    try {
      await invoke("save_broker", {
        input: {
          id: form.id,
          name: form.name.trim(),
          host: form.host.trim(),
          port: Number(form.port) || 1883,
          scheme: "mqtt",
          clientId: form.clientId.trim(),
          username: form.username,
          password: form.password,
          keepalive: Number(form.keepalive) || 60,
          protocol: "3.1.1",
          notes: form.notes,
        },
      });
      onSaved();
      onClose();
    } catch (e: any) {
      alert(`保存失败：${e}`);
    }
  };

  return (
    <div className="dlg-mask" onClick={onClose}>
      <div className="dlg" onClick={(e) => e.stopPropagation()}>
        <div className="dlg-title">{form.id ? "编辑 MQTT Broker" : "新建 MQTT Broker"}</div>
        <div className="dlg-body">
          <label className="dlg-row">
            <span>名称</span>
            <input value={form.name} onChange={(e) => patch("name", e.target.value)} autoFocus />
          </label>
          <label className="dlg-row">
            <span>主机</span>
            <input value={form.host} onChange={(e) => patch("host", e.target.value)} placeholder="broker 地址" />
          </label>
          <div className="dlg-row">
            <span>端口</span>
            <input
              type="number"
              value={form.port}
              onChange={(e) => patch("port", Number(e.target.value))}
            />
          </div>
          <div className="dlg-section">认证（可选）</div>
          <label className="dlg-row">
            <span>用户名</span>
            <input value={form.username} onChange={(e) => patch("username", e.target.value)} />
          </label>
          <label className="dlg-row">
            <span>密码</span>
            <input
              type="password"
              value={form.password}
              onChange={(e) => patch("password", e.target.value)}
            />
          </label>
          <div className="dlg-row">
            <span>Client ID</span>
            <input
              value={form.clientId}
              onChange={(e) => patch("clientId", e.target.value)}
              placeholder="留空自动生成"
            />
          </div>
          <div className="dlg-row">
            <span>Keepalive</span>
            <input
              type="number"
              value={form.keepalive}
              onChange={(e) => patch("keepalive", Number(e.target.value))}
            />
          </div>
          <label className="dlg-row">
            <span>备注</span>
            <input value={form.notes} onChange={(e) => patch("notes", e.target.value)} />
          </label>
        </div>
        <div className="dlg-foot">
          <button className="btn-ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" onClick={save}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
