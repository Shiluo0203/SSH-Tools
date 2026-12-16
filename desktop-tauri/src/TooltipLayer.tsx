import { useLayoutEffect, useRef, useState } from "react";

interface TipState {
  text: string;
  anchor: DOMRect;
  left: number;
  top: number;
  ready: boolean;
}

const DELAY = 420;
const TIP_ATTR = "data-sshtip-text";

/**
 * WebView2 的原生 title 提示是直角系统浮层，和应用的圆角 UI 不一致。
 * 这里在 title 出现时立刻迁移到 data-sshtip-text，彻底阻止系统提示，
 * 再由下面统一的 .app-tip 浮层接管，避免出现新旧提示交替或重叠。
 */
function absorbTitle(el: Element) {
  const title = el.getAttribute("title");
  if (title == null) return;
  if (title.trim()) el.setAttribute(TIP_ATTR, title);
  else el.removeAttribute(TIP_ATTR);
  el.removeAttribute("title");
}

function absorbTree(root: Element) {
  absorbTitle(root);
  root.querySelectorAll("[title]").forEach(absorbTitle);
}

export default function TooltipLayer() {
  const [tip, setTip] = useState<TipState | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const current = useRef<{ el: Element; text: string } | null>(null);
  const timer = useRef<number | null>(null);

  useLayoutEffect(() => {
    const clearTimer = () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };

    const hide = () => {
      clearTimer();
      current.current = null;
      setTip(null);
    };

    const showFor = (el: Element) => {
      absorbTitle(el);
      const text = el.getAttribute(TIP_ATTR) || "";
      if (!text.trim()) return;
      if (current.current && current.current.el !== el) hide();

      current.current = { el, text };
      timer.current = window.setTimeout(() => {
        timer.current = null;
        const r = el.getBoundingClientRect();
        if (!el.isConnected || r.width === 0 || r.height === 0) return;
        setTip({
          text,
          anchor: r,
          left: r.left + r.width / 2,
          top: r.bottom + 7,
          ready: false,
        });
      }, DELAY);
    };

    const onOver = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target || !(target instanceof Element)) return;
      const el = target.closest(`[${TIP_ATTR}],[title]`);
      if (!el) {
        if (current.current) hide();
        return;
      }
      absorbTitle(el);
      if (current.current?.el === el) return;
      hide();
      showFor(el);
    };

    const onOut = (e: MouseEvent) => {
      const el = current.current?.el;
      if (!el) return;
      const to = e.relatedTarget as Node | null;
      if (to && el.contains(to)) return;
      hide();
    };

    const onDown = () => hide();
    const onScroll = () => hide();

    // 先清理页面里已有的 title，再监听后续 React 动态挂上的 title。
    absorbTree(document.body);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.target instanceof Element) {
          absorbTitle(record.target);
          continue;
        }
        for (const node of record.addedNodes) {
          if (node instanceof Element) absorbTree(node);
        }
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["title"],
    });

    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("mouseout", onOut, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", hide);
    return () => {
      observer.disconnect();
      clearTimer();
      current.current = null;
      document.removeEventListener("mouseover", onOver, true);
      document.removeEventListener("mouseout", onOut, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !tipRef.current) return;
    const el = tipRef.current;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const pad = 8;
    let left = tip.anchor.left + tip.anchor.width / 2 - w / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - w - pad));
    let top = tip.anchor.bottom + 7;
    if (top + h > window.innerHeight - pad) {
      top = tip.anchor.top - h - 7;
    }
    top = Math.max(pad, top);
    if (Math.abs(left - tip.left) > 0.5 || Math.abs(top - tip.top) > 0.5 || !tip.ready) {
      setTip({ ...tip, left, top, ready: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tip?.text, tip?.anchor.left, tip?.anchor.top, tip?.anchor.width, tip?.anchor.height]);

  if (!tip) return null;
  return (
    <div
      ref={tipRef}
      className={"app-tip" + (tip.ready ? " show" : "")}
      style={{ left: tip.left, top: tip.top, visibility: tip.ready ? "visible" : "hidden" }}
      role="tooltip"
    >
      {tip.text}
    </div>
  );
}
