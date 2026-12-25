import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Group, Host } from "./types";
import { useResizableColumns, ResizableTh, type ColSpec } from "./resizableColumns";

const BOARD_COLUMNS_KEY = "sshtools.table.board.v1";
const BOARD_COLUMNS: ColSpec[] = [
  { key: "slot", defaultWidth: 48, min: 38 },
  { key: "name", defaultWidth: 150, min: 74 },
  { key: "role", defaultWidth: 120, min: 66 },
  { key: "model", defaultWidth: 110, min: 66 },
  { key: "ip", defaultWidth: 160, min: 86 },
  { key: "port", defaultWidth: 64, min: 52 },
  { key: "username", defaultWidth: 96, min: 60 },
  { key: "notes", defaultWidth: 130, min: 66 },
  { key: "del", defaultWidth: 30, min: 26 },
];

export interface BoardCard {
  id: string;
  name: string;
  role: string;
  slot: string;
  model: string;
  ip: string;
  port: number;
  username: string;
  notes: string;
}

export interface BoardTemplate {
  id: string;
  name: string;
  description: string;
  boards: BoardCard[];
}

const STORE_KEY = "sshtools.boardTemplates.v1";

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function defaultTemplates(): BoardTemplate[] {
  return [
    {
      id: "tpl-agv-ipc",
      name: "AGV 工控机整机",
      description: "常见移动机器人机内板卡拓扑：主控 + 交换机 + 运动控制 + 电源管理",
      boards: [
        {
          id: "bd-main", name: "主控板", role: "核心控制", slot: "A1", model: "IPC-MB",
          ip: "192.168.10.11", port: 22, username: "root", notes: "系统主控 / 任务调度",
        },
        {
          id: "bd-switch", name: "交换机板", role: "网络交换", slot: "A2", model: "SW-8P",
          ip: "192.168.10.2", port: 22, username: "admin", notes: "机内千兆交换",
        },
        {
          id: "bd-motion", name: "运动控制板", role: "CAN / 电机", slot: "B1", model: "MCU-CAN4",
          ip: "192.168.10.21", port: 22, username: "root", notes: "底盘电机与编码器",
        },
        {
          id: "bd-power", name: "电源管理板", role: "电源监控", slot: "B2", model: "PWR-MON",
          ip: "192.168.10.31", port: 22, username: "admin", notes: "电池 / 电源状态采集",
        },
      ],
    },
  ];
}

function loadTemplates(): BoardTemplate[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) {
        return parsed
          .filter((t) => t && typeof t.name === "string" && Array.isArray(t.boards))
          .map((t) => ({
            id: typeof t.id === "string" ? t.id : uid("tpl"),
            name: t.name,
            description: typeof t.description === "string" ? t.description : "",
            boards: t.boards.map((b: any) => ({
              id: typeof b?.id === "string" ? b.id : uid("bd"),
              name: String(b?.name ?? ""),
              role: String(b?.role ?? ""),
              slot: String(b?.slot ?? ""),
              model: String(b?.model ?? ""),
              ip: String(b?.ip ?? ""),
              port: Number(b?.port) || 22,
              username: String(b?.username ?? ""),
              notes: String(b?.notes ?? ""),
            })),
          }));
      }
    }
  } catch {
    // 损坏时回落到默认模板
  }
  return defaultTemplates();
}

function emptyBoard(): BoardCard {
  return {
    id: uid("bd"),
    name: "",
    role: "",
    slot: "",
    model: "",
    ip: "",
    port: 22,
    username: "",
    notes: "",
  };
}

export default function BoardTemplateDialog({
  open,
  initialHostId,
  hosts,
  groups,
  onToast,
  onReload,
  onClose,
}: {
  open: boolean;
  initialHostId?: number | null;
  hosts: Host[];
  groups: Group[];
  onToast: (text: string, ok?: boolean) => void;
  onReload: () => void | Promise<void>;
  onClose: () => void;
}) {
  const [templates, setTemplates] = useState<BoardTemplate[]>(loadTemplates);
  const [activeId, setActiveId] = useState<string>(() => loadTemplates()[0]?.id ?? "");
  const [tab, setTab] = useState<"edit" | "apply">("edit");
  const [targetHostId, setTargetHostId] = useState<number | "">("");
  const [groupName, setGroupName] = useState("");
  const [groupTouched, setGroupTouched] = useState(false);
  const [useJump, setUseJump] = useState(true);
  const [applying, setApplying] = useState(false);
  const wasOpen = useRef(false);
  const boardCols = useResizableColumns(BOARD_COLUMNS_KEY, BOARD_COLUMNS);

  useEffect(() => {
    if (open && !wasOpen.current) {
      const list = loadTemplates();
      setTemplates(list);
      setActiveId(list[0]?.id ?? "");
      setTab(initialHostId != null ? "apply" : "edit");
      setTargetHostId(initialHostId ?? "");
      setGroupTouched(false);
      setUseJump(true);
    }
    wasOpen.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialHostId]);

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(templates));
    } catch {
      // localStorage 不可用时仅在当前会话生效
    }
  }, [templates]);

  const targetHost = hosts.find((h) => h.id === targetHostId) ?? null;
  const suggestedGroup = targetHost ? `${targetHost.name} · 板卡` : "";
  useEffect(() => {
    if (!groupTouched) setGroupName(suggestedGroup);
  }, [suggestedGroup, groupTouched]);

  const active = templates.find((t) => t.id === activeId) ?? templates[0] ?? null;
  const previewGroup = groupName.trim() || suggestedGroup;

  const existingBoardNames = useMemo(() => {
    const gid = groups.find((g) => g.name === previewGroup)?.id;
    const set = new Set<string>();
    if (gid == null) return set;
    for (const h of hosts) {
      if (h.groupId === gid) set.add(h.name);
    }
    return set;
  }, [groups, hosts, previewGroup]);

  if (!open) return null;

  const patchTemplate = (patch: Partial<BoardTemplate>) => {
    if (!active) return;
    setTemplates((list) => list.map((t) => (t.id === active.id ? { ...t, ...patch } : t)));
  };

  const patchBoard = (bid: string, patch: Partial<BoardCard>) => {
    if (!active) return;
    setTemplates((list) =>
      list.map((t) =>
        t.id === active.id
          ? { ...t, boards: t.boards.map((b) => (b.id === bid ? { ...b, ...patch } : b)) }
          : t
      )
    );
  };

  const addBoard = () => {
    if (!active) return;
    patchTemplate({ boards: [...active.boards, { ...emptyBoard(), port: 22 }] });
  };

  const removeBoard = (bid: string) => {
    if (!active) return;
    patchTemplate({ boards: active.boards.filter((b) => b.id !== bid) });
  };

  const newTemplate = () => {
    const tpl: BoardTemplate = {
      id: uid("tpl"),
      name: "新板卡模板",
      description: "",
      boards: [emptyBoard()],
    };
    setTemplates((list) => [...list, tpl]);
    setActiveId(tpl.id);
  };

  const duplicateTemplate = () => {
    if (!active) return;
    const tpl: BoardTemplate = {
      ...active,
      id: uid("tpl"),
      name: `${active.name} 副本`,
      boards: active.boards.map((b) => ({ ...b, id: uid("bd") })),
    };
    setTemplates((list) => [...list, tpl]);
    setActiveId(tpl.id);
  };

  const deleteTemplate = () => {
    if (!active || templates.length <= 1) {
      onToast("至少保留一套板卡模板", false);
      return;
    }
    const next = templates.filter((t) => t.id !== active.id);
    setTemplates(next);
    setActiveId(next[0]?.id ?? "");
    onToast(`已删除模板「${active.name}」`);
  };

  const applyTemplate = async () => {
    if (!targetHost) {
      onToast("先选择要套用板卡模板的主机", false);
      return;
    }
    if (!active) return;
    const validBoards = active.boards.filter((b) => b.name.trim());
    if (!validBoards.length) {
      onToast("模板里还没有有效板卡（板卡名称不能为空）", false);
      return;
    }
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(targetHost.host.trim()) && !targetHost.host.trim()) {
      onToast("目标主机地址为空，无法推导板卡地址", false);
      return;
    }
    const gName = previewGroup.trim();
    if (!gName) {
      onToast("分组名称不能为空", false);
      return;
    }
    setApplying(true);
    try {
      let gid = groups.find((g) => g.name === gName)?.id;
      if (gid == null) {
        gid = await invoke<number>("create_group", { name: gName });
      }
      let created = 0;
      let skipped = 0;
      for (const b of validBoards) {
        const name = `${targetHost.name}-${b.name.trim()}`;
        if (existingBoardNames.has(name)) {
          skipped++;
          continue;
        }
        const ip = b.ip.trim() || targetHost.host;
        const port = Number(b.port) || targetHost.port || 22;
        const username = b.username.trim() || targetHost.username;
        const jumpChain = useJump ? JSON.stringify([targetHost.id]) : "[]";
        const noteParts = [
          b.role.trim(),
          b.slot.trim() ? `槽位 ${b.slot.trim()}` : "",
          b.model.trim(),
          b.notes.trim(),
        ].filter(Boolean);
        await invoke<number>("save_host", {
          input: {
            id: null,
            name,
            host: ip,
            port,
            username,
            authType: "password",
            password: "",
            privateKey: "",
            passphrase: "",
            jumpChain,
            groupId: gid,
            notes: `[机内板卡] ${noteParts.join(" · ")}`.trim(),
            startupCommands: "",
          },
        });
        created++;
      }
      await onReload();
      onToast(
        skipped
          ? `模板「${active.name}」已套用：新建 ${created} 张板卡，跳过 ${skipped} 张已存在板卡`
          : `模板「${active.name}」已套用：在「${gName}」新建 ${created} 张板卡主机${useJump ? "，已挂接跳板机" : ""}`
      );
      onClose();
    } catch (e: any) {
      onToast(`套用模板失败：${e}`, false);
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="dlg-mask" onClick={onClose}>
      <div className="dlg board-dlg" onClick={(e) => e.stopPropagation()}>
        <div className="dlg-title board-title">
          <span>机内板卡模板</span>
          <div className="board-tabs">
            <button
              className={"board-tab" + (tab === "edit" ? " active" : "")}
              onClick={() => setTab("edit")}
            >
              模板配置
            </button>
            <button
              className={"board-tab" + (tab === "apply" ? " active" : "")}
              onClick={() => {
                setTab("apply");
                if (targetHostId === "" && hosts.length) {
                  setTargetHostId(initialHostId ?? hosts[0].id);
                }
              }}
            >
              套用到主机
            </button>
          </div>
        </div>

        {tab === "edit" ? (
          <div className="board-body">
            <aside className="bt-list">
              {templates.map((t) => (
                <button
                  key={t.id}
                  className={"bt-list-item" + (active?.id === t.id ? " active" : "")}
                  onClick={() => setActiveId(t.id)}
                >
                  <span className="bt-list-name">{t.name || "未命名模板"}</span>
                  <span className="bt-list-count">{t.boards.length} 张板卡</span>
                </button>
              ))}
              <div className="bt-list-actions">
                <button className="btn-mini" onClick={newTemplate}>+ 新建</button>
                <button className="btn-mini" onClick={duplicateTemplate} disabled={!active}>复制</button>
                <button className="btn-mini danger" onClick={deleteTemplate} disabled={!active} title={templates.length <= 1 ? "至少保留一套模板" : "删除当前模板"}>删除</button>
              </div>
            </aside>
            <div className="bt-editor">
              {!active ? (
                <div className="fp-tip">还没有模板，点击左侧“新建”创建一套</div>
              ) : (
                <>
                  <div className="bt-fields">
                    <label className="bt-field">
                      <span>模板名称</span>
                      <input
                        value={active.name}
                        onChange={(e) => patchTemplate({ name: e.target.value })}
                        placeholder="如 AGV 工控机整机"
                      />
                    </label>
                    <label className="bt-field bt-field-wide">
                      <span>说明</span>
                      <input
                        value={active.description}
                        onChange={(e) => patchTemplate({ description: e.target.value })}
                        placeholder="模板用途、适用机型（可选）"
                      />
                    </label>
                  </div>
                  <div className="bt-board-head">
                    <span>子板卡（{active.boards.length}）</span>
                    <button className="btn-mini" onClick={addBoard}>+ 添加板卡</button>
                  </div>
                  <div className="bt-board-table" style={boardCols.style}>
                    <div className="bt-board-row bt-board-row-head">
                      <ResizableTh cols={boardCols} index={0}>槽位</ResizableTh>
                      <ResizableTh cols={boardCols} index={1}>板卡名称*</ResizableTh>
                      <ResizableTh cols={boardCols} index={2}>角色 / 用途</ResizableTh>
                      <ResizableTh cols={boardCols} index={3}>型号</ResizableTh>
                      <ResizableTh cols={boardCols} index={4}>IP 地址</ResizableTh>
                      <ResizableTh cols={boardCols} index={5}>端口</ResizableTh>
                      <ResizableTh cols={boardCols} index={6}>用户名</ResizableTh>
                      <ResizableTh cols={boardCols} index={7}>备注</ResizableTh>
                      <ResizableTh cols={boardCols} index={8} />
                    </div>
                    {active.boards.map((b) => (
                      <div className="bt-board-row" key={b.id}>
                        <input value={b.slot} onChange={(e) => patchBoard(b.id, { slot: e.target.value })} placeholder="A1" />
                        <input value={b.name} onChange={(e) => patchBoard(b.id, { name: e.target.value })} placeholder="主控板" />
                        <input value={b.role} onChange={(e) => patchBoard(b.id, { role: e.target.value })} placeholder="核心控制" />
                        <input value={b.model} onChange={(e) => patchBoard(b.id, { model: e.target.value })} placeholder="IPC-MB" />
                        <input value={b.ip} onChange={(e) => patchBoard(b.id, { ip: e.target.value })} placeholder="留空沿用主机 IP" />
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={b.port}
                          onChange={(e) => patchBoard(b.id, { port: Number(e.target.value) || 22 })}
                        />
                        <input value={b.username} onChange={(e) => patchBoard(b.id, { username: e.target.value })} placeholder="留空沿用" />
                        <input value={b.notes} onChange={(e) => patchBoard(b.id, { notes: e.target.value })} placeholder="可选" />
                        <button className="bt-board-del" title="删除该板卡" onClick={() => removeBoard(b.id)}>×</button>
                      </div>
                    ))}
                    {active.boards.length === 0 && (
                      <div className="bt-empty">模板里还没有板卡，点击“+ 添加板卡”开始配置。</div>
                    )}
                  </div>
                  <div className="bt-tip">模板保存在本机；切到“套用到主机”即可一键生成整机板卡拓扑。</div>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="board-body apply-body">
            <div className="apply-form">
              <div className="dlg-row">
                <span>目标主机</span>
                <select
                  value={targetHostId === "" ? "" : String(targetHostId)}
                  onChange={(e) => {
                    setTargetHostId(e.target.value ? Number(e.target.value) : "");
                    setGroupTouched(false);
                  }}
                >
                  <option value="">选择要套用的主机…</option>
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} ({h.username}@{h.host}:{h.port})
                    </option>
                  ))}
                </select>
              </div>
              <div className="dlg-row">
                <span>板卡模板</span>
                <select value={active?.id ?? ""} onChange={(e) => setActiveId(e.target.value)}>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}（{t.boards.length} 张板卡）
                    </option>
                  ))}
                </select>
              </div>
              <div className="dlg-row">
                <span>生成到分组</span>
                <input
                  value={groupName}
                  onChange={(e) => {
                    setGroupTouched(true);
                    setGroupName(e.target.value);
                  }}
                  placeholder="如 AGV-01 · 板卡"
                />
              </div>
              <label className="apply-check">
                <input
                  type="checkbox"
                  checked={useJump}
                  onChange={(e) => setUseJump(e.target.checked)}
                />
                <span>
                  将目标主机设为子板卡跳板机（推荐）
                  <small>
                    {targetHost
                      ? `跳板机链：${targetHost.name} → 子板卡；先登录 ${targetHost.name}，再逐级跳转到板卡`
                      : "先选择目标主机；勾选后板卡会自动挂接该主机的跳板机链"}
                  </small>
                </span>
              </label>
              <div className="apply-jump-tip">
                跳板机挂接提示：子板卡与主机在同一台机器或同一网段可直连时，可取消勾选；跨网段/经主机转发时请保持勾选。
              </div>
            </div>

            <div className="apply-preview">
              <div className="apply-preview-head">
                <span>拓扑预览</span>
                <span className="bt-list-count">
                  {active?.boards.filter((b) => b.name.trim()).length ?? 0} 张板卡 · {previewGroup || "未设置分组"}
                </span>
              </div>
              {!targetHost ? (
                <div className="bt-empty">选择目标主机后，这里会预览将要生成的板卡主机与跳板机挂接关系。</div>
              ) : (
                <>
                  <div className="apply-topology">
                    <span className="apply-node host">{targetHost.name}</span>
                    <span className="apply-edge">{useJump ? "作为跳板机 →" : "同组生成 →"}</span>
                    <div className="apply-boards">
                      {(active?.boards ?? [])
                        .filter((b) => b.name.trim())
                        .map((b) => {
                          const name = `${targetHost.name}-${b.name.trim()}`;
                          const exists = existingBoardNames.has(name);
                          return (
                            <div className={"apply-board" + (exists ? " exists" : "")} key={b.id}>
                              <span className="apply-board-name">{b.name.trim()}</span>
                              <span className="apply-board-meta">
                                {b.slot ? `${b.slot} · ` : ""}
                                {b.ip.trim() || targetHost.host}:{Number(b.port) || targetHost.port}
                                {b.role ? ` · ${b.role}` : ""}
                              </span>
                              {exists && <span className="apply-board-tag">已存在，将跳过</span>}
                            </div>
                          );
                        })}
                    </div>
                  </div>
                  {!useJump && (
                    <div className="apply-warn">未挂接跳板机：板卡将按直连方式连接，请确认板卡 IP 可从本机直接访问。</div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <div className="dlg-foot board-foot">
          {tab === "edit" ? (
            <>
              <span className="board-foot-tip">配置会自动保存到本机</span>
              <button className="btn-ghost" onClick={onClose}>关闭</button>
              <button className="btn-primary" onClick={() => setTab("apply")}>下一步：套用到主机</button>
            </>
          ) : (
            <>
              <button className="btn-ghost" onClick={onClose}>取消</button>
              <button
                className="btn-primary"
                disabled={applying || !targetHost || !active || active.boards.filter((b) => b.name.trim()).length === 0}
                onClick={() => void applyTemplate()}
              >
                {applying ? "套用中…" : "套用并生成板卡主机"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}