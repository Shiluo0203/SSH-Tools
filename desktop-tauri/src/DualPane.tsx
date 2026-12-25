import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import FilePane from "./FilePane";
import { FsEntry, fallbackLocalDir, joinLocal, joinRemote } from "./FsTypes";
import { TransfersPanel, useTransfers } from "./Transfers";

export default function DualPane({
  hostId,
  onToast,
}: {
  hostId: number;
  onToast: (text: string, ok?: boolean) => void;
}) {
  const [localPath, setLocalPath] = useState("");
  const [remotePath, setRemotePath] = useState("");
  const [localSel, setLocalSel] = useState<FsEntry[]>([]);
  const [remoteSel, setRemoteSel] = useState<FsEntry[]>([]);
  const [localReload, setLocalReload] = useState(0);
  const [remoteReload, setRemoteReload] = useState(0);
  const { items, register, cancel, clearDone } = useTransfers();

  useEffect(() => {
    invoke<{ home: string; roots: string[] }>("local_roots")
      .then((r) => setLocalPath((p) => p || r.home))
      .catch(() => setLocalPath((p) => p || fallbackLocalDir()));
    invoke<string>("sftp_home", { hostId })
      .then((p) => setRemotePath((r) => r || p))
      .catch((e) => onToast(`读取远程目录失败：${e}`, false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId]);

  async function upload() {
    const files = localSel.filter((e) => !e.isDir);
    if (!files.length) {
      onToast("请先在左侧选择要上传的文件", false);
      return;
    }
    if (!remotePath) {
      onToast("远端目录还没就绪", false);
      return;
    }
    const tasks = files.map((f, i) => {
      const id = `up-${Date.now()}-${i}`;
      register(id, f.name, "up");
      return invoke("sftp_upload", {
        hostId,
        localPath: f.path,
        remotePath: joinRemote(remotePath, f.name),
        transferId: id,
      });
    });
    const results = await Promise.allSettled(tasks);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    setRemoteReload((v) => v + 1);
    onToast(
      ok === files.length ? `已上传 ${ok} 个文件` : `上传完成 ${ok}/${files.length}`,
      ok === files.length
    );
  }

  async function download() {
    const files = remoteSel.filter((e) => !e.isDir);
    if (!files.length) {
      onToast("请先在右侧选择要下载的文件", false);
      return;
    }
    if (!localPath) {
      onToast("本地目录还没就绪", false);
      return;
    }
    const tasks = files.map((f, i) => {
      const id = `down-${Date.now()}-${i}`;
      register(id, f.name, "down");
      return invoke("sftp_download", {
        hostId,
        remotePath: f.path,
        localPath: joinLocal(localPath, f.name),
        transferId: id,
      });
    });
    const results = await Promise.allSettled(tasks);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    setLocalReload((v) => v + 1);
    onToast(
      ok === files.length ? `已下载 ${ok} 个文件` : `下载完成 ${ok}/${files.length}`,
      ok === files.length
    );
  }

  return (
    <div className="dual">
      <div className="dual-toolbar">
        <button
          className="transfer-btn"
          onClick={upload}
          disabled={!localSel.some((e) => !e.isDir)}
          title="把左侧选中的文件上传到右侧当前目录"
        >
          ↑ 上传到远程
          {localSel.filter((e) => !e.isDir).length > 0
            ? `（${localSel.filter((e) => !e.isDir).length}）`
            : ""}
        </button>
        <button
          className="transfer-btn down"
          onClick={download}
          disabled={!remoteSel.some((e) => !e.isDir)}
          title="把右侧选中的文件下载到左侧当前目录"
        >
          ↓ 下载到本地
          {remoteSel.filter((e) => !e.isDir).length > 0
            ? `（${remoteSel.filter((e) => !e.isDir).length}）`
            : ""}
        </button>
        <span className="dual-hint">双击目录进入 · Ctrl/⌘ 多选 · 选中文件后点上传/下载</span>
      </div>

      <div className="dual-panes">
        <FilePane
          mode="local"
          path={localPath}
          onPath={setLocalPath}
          onSelection={setLocalSel}
          reloadKey={localReload}
          onToast={onToast}
          title="本地文件"
          compact
        />
        <FilePane
          mode="remote"
          hostId={hostId}
          path={remotePath}
          onPath={setRemotePath}
          onSelection={setRemoteSel}
          reloadKey={remoteReload}
          onToast={onToast}
          title="远程文件"
          compact
        />
      </div>

      <TransfersPanel items={items} onCancel={cancel} onClear={clearDone} />
    </div>
  );
}
