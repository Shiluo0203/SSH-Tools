import { useEffect } from "react";

interface Props {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * 应用内确认框。
 * Linux WebKitGTK 下 window.confirm 会在弹窗仍显示时提前返回 true，
 * 导致删除动作在用户点击“取消”之前就已执行，因此危险操作统一使用此组件。
 */
export default function ConfirmDialog({
  title = "确认操作",
  message,
  confirmLabel = "确定",
  cancelLabel = "取消",
  danger = false,
  onCancel,
  onConfirm,
}: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="dlg-mask" onClick={onCancel}>
      <div
        className="dlg cf-dlg"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dlg-title">{title}</div>
        <div className="cf-body">
          <div className="confirm-msg">{message}</div>
        </div>
        <div className="dlg-foot">
          <button className="btn-ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className={danger ? "btn-danger" : "btn-primary"} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}