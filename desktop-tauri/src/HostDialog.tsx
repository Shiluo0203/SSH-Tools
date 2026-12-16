import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import CtxIcon from "./CtxIcon";

// 与后端 db::HostInput 字段对齐
export interface HostInput {
  id: number | null;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: "password" | "private_key" | "agent";
  password: string;
  privateKey: string;
  passphrase: string;
  jumpChain: string; // JSON 数组
  groupId: number | null;
  notes: string;
}

export interface GroupLite {
  id: number;
  name: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  host?: HostInput | null;
  defaultGroupId?: number | null;
  allHosts?: HostInput[]; // 给跳板机链挑候选
  groups: GroupLite[];
}

const EMPTY: HostInput = {
  id: null,
  name: "",
  host: "",
  port: 22,
  username: "",
  authType: "password",
  password: "",
  privateKey: "",
  passphrase: "",
  jumpChain: "[]",
  groupId: null,
  notes: "",
};

export default function HostDialog({
  open,
  onClose,
  onSaved,
  host,
  defaultGroupId,
  allHosts = [],
  groups,
}: Props) {
  const [form, setForm] = useState<HostInput>(EMPTY);
  const [jumpIds, setJumpIds] = useState<number[]>([]);
  const [testText, setTestText] = useState("");
  const [testColor, setTestColor] = useState("");
  const [testing, setTesting] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [showPp, setShowPp] = useState(false);

  useEffect(() => {
    if (!open) return;
    const base = host ?? EMPTY;
    setForm({
      ...base,
      groupId: base.groupId ?? defaultGroupId ?? null,
      privateKey: (base as any).privateKey ?? "",
      passphrase: (base as any).passphrase ?? "",
    });
    try {
      setJumpIds(JSON.parse(base.jumpChain || "[]"));
    } catch {
      setJumpIds([]);
    }
    setTestText("");
    setTestColor("");
  }, [open, host, defaultGroupId]);

  if (!open) return null;

  const isEdit = form.id != null;
  const selfId = form.id;
  const jumpCandidates = allHosts.filter((h) => h.id !== selfId);

  const patch = <K extends keyof HostInput>(k: K, v: HostInput[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const testConnection = async () => {
    if (!form.host || !form.username) {
      setTestText("先填写主机地址和用户名");
      setTestColor("#b91c1c");
      return;
    }
    setTesting(true);
    setTestText("正在检测（TCP + SSH 登录 + 执行 echo）…");
    setTestColor("#6b7280");
    try {
      const msg = await invoke<string>("ssh_test", {
        hostId: form.id ?? null,
        host: form.host.trim(),
        port: Number(form.port) || 22,
        username: form.username.trim(),
        authType: form.authType,
        password: form.password,
        privateKey: form.privateKey,
        passphrase: form.passphrase,
        jumpChain: JSON.stringify(jumpIds),
      });
      setTestText(`连接成功：${msg}`);
      setTestColor("#15803d");
    } catch (e: any) {
      setTestText(`连接失败：${e}`);
      setTestColor("#b91c1c");
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    if (!form.name.trim() || !form.host.trim() || !form.username.trim()) return;
    try {
      await invoke<number>("save_host", {
        input: {
          ...form,
          jumpChain: JSON.stringify(jumpIds),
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
        <div className="dlg-title">{isEdit ? "编辑主机" : "新建主机"}</div>

        <div className="dlg-body">
          <label className="dlg-row">
            <span>别名</span>
            <input
              value={form.name}
              onChange={(e) => patch("name", e.target.value)}
              placeholder="显示名称"
              autoFocus
            />
          </label>
          <label className="dlg-row">
            <span>主机</span>
            <input
              value={form.host}
              onChange={(e) => patch("host", e.target.value)}
              placeholder="IP 或域名"
            />
          </label>
          <div className="dlg-row">
            <span>端口</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(e) => patch("port", Number(e.target.value))}
            />
          </div>
          <label className="dlg-row">
            <span>用户名</span>
            <input
              value={form.username}
              onChange={(e) => patch("username", e.target.value)}
            />
          </label>

          {/* 分组 */}
          <div className="dlg-row">
            <span>分组</span>
            <select
              value={form.groupId ?? ""}
              onChange={(e) =>
                patch("groupId", e.target.value === "" ? null : Number(e.target.value))
              }
            >
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </div>

          {/* 认证 */}
          <div className="dlg-section">认证信息</div>
          <div className="dlg-row">
            <span>认证方式</span>
            <select
              value={form.authType}
              onChange={(e) => patch("authType", e.target.value as any)}
            >
              <option value="password">密码</option>
              <option value="private_key">私钥</option>
              <option value="agent">SSH Agent</option>
            </select>
          </div>

          {form.authType === "password" && (
            <div className="dlg-row">
              <span>密码</span>
              <div className="pw-input-wrap">
                <input
                  type={showPw ? "text" : "password"}
                  value={form.password}
                  onChange={(e) => patch("password", e.target.value)}
                  placeholder="留空=使用已保存的密码"
                />
                <button
                  type="button"
                  className="pw-eye"
                  onClick={() => setShowPw((s) => !s)}
                  title={showPw ? "隐藏密码" : "显示密码"}
                >
                  <CtxIcon name={showPw ? "eye-off" : "eye"} />
                </button>
              </div>
            </div>
          )}

          {form.authType === "private_key" && (
            <>
              <label className="dlg-row">
                <span>私钥路径</span>
                <input
                  value={form.privateKey}
                  onChange={(e) => patch("privateKey", e.target.value)}
                  placeholder="~/.ssh/id_rsa"
                />
              </label>
              <div className="dlg-row">
                <span>私钥口令</span>
                <div className="pw-input-wrap">
                  <input
                    type={showPp ? "text" : "password"}
                    value={form.passphrase}
                    onChange={(e) => patch("passphrase", e.target.value)}
                  />
                  <button
                    type="button"
                    className="pw-eye"
                    onClick={() => setShowPp((s) => !s)}
                    title={showPp ? "隐藏口令" : "显示口令"}
                  >
                    <CtxIcon name={showPp ? "eye-off" : "eye"} />
                  </button>
                </div>
              </div>
            </>
          )}

          {/* 跳板机链 */}
          <div className="dlg-section">跳板机链（按顺序逐级跳转）</div>
          <div className="dlg-jump-list">
            {jumpIds.length === 0 && (
              <div className="dlg-empty">暂无跳板机</div>
            )}
            {jumpIds.map((jid, i) => {
              const h = allHosts.find((x) => x.id === jid);
              return (
                <div key={jid} className="dlg-jump-item">
                  <span className="dlg-jump-idx">{i + 1}</span>
                  <span className="dlg-jump-name">
                    {h ? `${h.name} (${h.host})` : `#${jid}（不存在）`}
                  </span>
                  <button
                    type="button"
                    className="btn-mini"
                    onClick={() =>
                      setJumpIds((js) => js.filter((x) => x !== jid))
                    }
                  >
                    移除
                  </button>
                </div>
              );
            })}
          </div>
          <div className="dlg-row">
            <select
              value=""
              onChange={(e) => {
                const id = Number(e.target.value);
                if (id && !jumpIds.includes(id)) {
                  setJumpIds((js) => [...js, id]);
                }
                e.target.value = "";
              }}
            >
              <option value="">+ 添加跳板机…</option>
              {jumpCandidates.map((h) => (
                <option key={String(h.id)} value={String(h.id)}>
                  {h.name} ({h.host})
                </option>
              ))}
            </select>
          </div>

          <label className="dlg-row">
            <span>备注</span>
            <input
              value={form.notes}
              onChange={(e) => patch("notes", e.target.value)}
            />
          </label>

          {/* 测试 + 保存 */}
          <div className="dlg-test-row">
            <button
              type="button"
              className="btn-ghost"
              onClick={testConnection}
              disabled={testing}
            >
              {testing ? "检测中…" : "测试连通性"}
            </button>
            {testText && (
              <span className="dlg-test-msg" style={{ color: testColor }}>
                {testText}
              </span>
            )}
          </div>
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
