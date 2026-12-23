import { useEffect, useRef, useState } from "react";

interface Props {
  title: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onCancel: () => void;
  onSubmit: (value: string) => boolean | Promise<boolean>;
}

/** 应用内单行输入框，替代在 Tauri WebView 下不可靠的 window.prompt。 */
export default function InputDialog({
  title,
  label = "名称",
  initialValue = "",
  placeholder,
  confirmLabel = "确定",
  cancelLabel = "取消",
  onCancel,
  onSubmit,
}: Props) {
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const submit = async () => {
    const name = value.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const ok = await onSubmit(name);
      if (ok) onCancel();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="dlg-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="dlg input-dlg" role="dialog" aria-modal="true" aria-label={title}>
        <div className="dlg-title">{title}</div>
        <div className="dlg-body">
          <label className="input-dlg-field">
            <span>{label}</span>
            <input
              ref={inputRef}
              type="text"
              value={value}
              placeholder={placeholder}
              spellCheck={false}
              disabled={busy}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
          </label>
        </div>
        <div className="dlg-foot">
          <button className="btn-ghost" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className="btn-primary" disabled={busy || !value.trim()} onClick={() => void submit()}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}