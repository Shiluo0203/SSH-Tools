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
  routes?: string; // 多路由方案 JSON 数组，由拓扑卡维护
  groupId: number | null;
  notes: string;
  startupCommands: string;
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
  routes: "[]",
  groupId: null,
  notes: "",
  startupCommands: "",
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
      startupCommands: (base as any).startupCommands ?? "",
      routes: (base as any).routes ?? "[]",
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
  const availableJumps = jumpCandidates.filter((h) => h.id != null && !jumpIds.includes(h.id));
  const usedAsJumpBy = isEdit
    ? allHosts.filter((h) => {
        if (h.id == null || h.id === selfId) return false;
        try {
          const arr = JSON.parse(h.jumpChain || "[]");
          return Array.isArray(arr) && arr.map(Number).includes(selfId as number);
        } catch {
          return false;
        }
      })
    : [];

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
      const raw = String(e ?? "未知错误").replace(/^连接失败[:：]\s*/, "");
      setTestText(`连接失败：${raw || "未知错误"}`);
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
          routes: form.routes && form.routes.trim() ? form.routes : "[]",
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
      <div className="dlg host-dlg" onClick={(e) => e.stopPropagation()}>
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

          {/* 跳板机链：紧凑行内布局，避免空态撑出大块空白 */}
          <div className="dlg-row dlg-jump-row">
            <span>跳板机链</span>
            <div className="jump-box">
              <div className="jump-flow">
                {jumpIds.length === 0 ? (
                  <span className="jump-empty">直连目标主机</span>
                ) : (
                  jumpIds.map((jid, i) => {
                    const h = allHosts.find((x) => x.id === jid);
                    return (
                      <span className="jump-step" key={jid}>
                        {i > 0 && <span className="jump-arrow" aria-hidden="true">→</span>}
                        <span className="jump-chip" title={h ? `${h.name} (${h.username}@${h.host}:${h.port})` : `#${jid}`}>
                          <span className="dlg-jump-idx">{i + 1}</span>
                          <span className="dlg-jump-name">
                            {h ? h.name : `#${jid}（不存在）`}
                          </span>
                          <button
                            type="button"
                            className="jump-x"
                            title="移除该跳板机"
                            onClick={() =>
                              setJumpIds((js) => js.filter((x) => x !== jid))
                            }
                          >
                            ×
                          </button>
                        </span>
                      </span>
                    );
                  })
                )}
              </div>
              <select
                className="jump-add"
                value=""
                disabled={availableJumps.length === 0}
                title={availableJumps.length === 0 ? "没有可添加的跳板机" : "添加跳板机"}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  if (id && !jumpIds.includes(id)) {
                    setJumpIds((js) => [...js, id]);
                  }
                  e.target.value = "";
                }}
              >
                <option value="">
                  {availableJumps.length === 0 ? "已全部添加" : "+ 添加跳板机…"}
                </option>
                {availableJumps.map((h) => (
                  <option key={String(h.id)} value={String(h.id)}>
                    {h.name} ({h.host})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="jump-hint">
            按添加顺序逐级跳转；不选则直连目标主机。子板卡或内网设备建议把所在主机设为跳板机。
            {usedAsJumpBy.length > 0 && (
              <span className="jump-used">
                当前已作为 {usedAsJumpBy.length} 台主机的跳板机：
                {usedAsJumpBy.slice(0, 3).map((h) => h.name).join("、")}
                {usedAsJumpBy.length > 3 ? " 等" : ""}
              </span>
            )}
          </div>

          <label className="dlg-row">
            <span>备注</span>
            <input
              value={form.notes}
              onChange={(e) => patch("notes", e.target.value)}
            />
          </label>

          <label className="dlg-row dlg-row-top">
            <span>启动命令</span>
            <textarea
              className="dlg-textarea"
              rows={2}
              value={form.startupCommands}
              onChange={(e) => patch("startupCommands", e.target.value)}
              placeholder="每行一条，终端连接成功后自动执行（可选）"
              spellCheck={false}
            />
          </label>
          <div className="dlg-hint">
            终端每次连接成功后按顺序发送启动命令；空行会被忽略，例如 <code>cd /opt/app</code>。
          </div>

          {/* 测试按钮与失败提示统一放到弹窗底栏，和取消/保存保持同一行 */}
        </div>

        <div className="dlg-foot host-dlg-foot">
          <button
            type="button"
            className="btn-ghost host-test-btn"
            onClick={testConnection}
            disabled={testing}
          >
            {testing ? "检测中…" : "测试连通性"}
          </button>
          {testText && (
            <span className="host-test-msg" style={{ color: testColor }}>
              {testText}
            </span>
          )}
          <div className="host-foot-actions">
            <button className="btn-ghost" onClick={onClose}>
              取消
            </button>
            <button className="btn-primary" onClick={save}>
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
