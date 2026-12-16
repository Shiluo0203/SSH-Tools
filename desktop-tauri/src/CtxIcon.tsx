export type CtxIconName =
  | "edit"
  | "terminal"
  | "refresh"
  | "copy"
  | "folder"
  | "folder-plus"
  | "trash"
  | "plus"
  | "mqtt"
  | "tab"
  | "clipboard"
  | "paste"
  | "close"
  | "clear"
  | "link"
  | "upload"
  | "upload-folder"
  | "download"
  | "file"
  | "select-all"
  | "check"
  | "eye"
  | "eye-off";

/** 右键菜单统一线性图标，16×16，颜色跟随菜单项 */
export default function CtxIcon({ name }: { name: CtxIconName }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (name) {
    case "edit":
      return (
        <svg {...common}>
          <path d="M3 13h2.4l7.1-7.1-2.4-2.4L3 10.6V13Z" />
          <path d="M9.4 4.2l2.4 2.4" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common}>
          <rect x="2" y="3" width="12" height="10" rx="1.6" />
          <path d="M4.8 7l2 2-2 2" />
          <path d="M8.6 11h3" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common}>
          <path d="M13 7.5A5 5 0 0 0 4.2 4.3L2.8 5.7" />
          <path d="M2.8 2.7v3h3" />
          <path d="M3 8.5A5 5 0 0 0 11.8 11.7l1.4-1.4" />
          <path d="M13.2 13.3v-3h-3" />
        </svg>
      );
    case "copy":
      return (
        <svg {...common}>
          <rect x="5.2" y="2.5" width="8.3" height="9.3" rx="1.3" />
          <path d="M10.8 12.2v1.3H2.5V5.1h1.3" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M2.2 5.2h4.2l1.4 1.5h6v6.1H2.2V5.2Z" />
          <path d="M2.2 5.2V3.2h4.4l1.4 2" />
        </svg>
      );
    case "folder-plus":
      return (
        <svg {...common}>
          <path d="M2.2 5.2h4.2l1.4 1.5h6v6.1H2.2V5.2Z" />
          <path d="M2.2 5.2V3.2h4.4l1.4 2" />
          <path d="M8 8.6v3.2M6.4 10.2h3.2" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M3.4 4.6h9.2" />
          <path d="M6 4.6V3.2h4v1.4" />
          <path d="M4.6 4.6l.6 8.3h5.6l.6-8.3" />
          <path d="M6.7 7v3.5M9.3 7v3.5" />
        </svg>
      );
    case "plus":
      return (
        <svg {...common}>
          <rect x="2.8" y="2.8" width="10.4" height="10.4" rx="2" />
          <path d="M8 5.6v4.8M5.6 8h4.8" />
        </svg>
      );
    case "mqtt":
      return (
        <svg {...common}>
          <circle cx="8" cy="9.5" r="1.3" />
          <path d="M5.2 6.7a3.8 3.8 0 0 1 5.6 0" />
          <path d="M3.3 4.8a6.4 6.4 0 0 1 9.4 0" />
          <path d="M8 10.8v2.2" />
        </svg>
      );
    case "tab":
      return (
        <svg {...common}>
          <rect x="2.5" y="3.5" width="11" height="9" rx="1.3" />
          <path d="M2.5 6.2h11" />
          <path d="M9.8 11.2h2.8" />
        </svg>
      );
    case "clipboard":
      return (
        <svg {...common}>
          <rect x="3.2" y="3.2" width="9.6" height="10.5" rx="1.4" />
          <path d="M5.6 3.2V2.3h4.8v.9" />
          <path d="M5.6 7h4.8M5.6 9.7h3.4" />
        </svg>
      );
    case "paste":
      return (
        <svg {...common}>
          <rect x="3.5" y="4.3" width="9" height="9.4" rx="1.4" />
          <path d="M5.8 4.3V3.3h4.4v1" />
          <path d="M8 6.8v4M6.3 9.2L8 10.8l1.7-1.6" />
        </svg>
      );
    case "close":
      return (
        <svg {...common}>
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      );
    case "clear":
      return (
        <svg {...common}>
          <path d="M3 11.5l6.8-6.8 2.5 2.5-5.3 5.3H3v-1Z" />
          <path d="M8.2 6.3l2.5 2.5" />
          <path d="M9.4 13h4" />
        </svg>
      );
    case "link":
      return (
        <svg {...common}>
          <path d="M6.4 9.6l3.2-3.2" />
          <path d="M7.3 4.5l1.2-1.2a2.4 2.4 0 0 1 3.4 3.4l-1.2 1.2" />
          <path d="M8.7 11.5l-1.2 1.2a2.4 2.4 0 0 1-3.4-3.4l1.2-1.2" />
        </svg>
      );
    case "upload":
      return (
        <svg {...common}>
          <path d="M3 11.5v1.3h10v-1.3" />
          <path d="M8 10V3.2" />
          <path d="M5.3 5.9L8 3.2l2.7 2.7" />
        </svg>
      );
    case "upload-folder":
      return (
        <svg {...common}>
          <path d="M2.2 5.2h4.2l1.4 1.5h6v6.1H2.2V5.2Z" />
          <path d="M2.2 5.2V3.2h4.4l1.4 2" />
          <path d="M8 11V7.2M6.4 8.8L8 7.2l1.6 1.6" />
        </svg>
      );
    case "download":
      return (
        <svg {...common}>
          <path d="M3 11.5v1.3h10v-1.3" />
          <path d="M8 3.2v6.8" />
          <path d="M5.3 7.3L8 10l2.7-2.7" />
        </svg>
      );
    case "file":
      return (
        <svg {...common}>
          <path d="M4 2.5h5l3 3v8H4v-11Z" />
          <path d="M9 2.5v3h3" />
        </svg>
      );
    case "select-all":
      return (
        <svg {...common}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" strokeDasharray="2 2" />
          <path d="M5.2 8.3l1.8 1.8 3.8-4" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <path d="M3.2 8.5l3.1 3.1 6.5-6.8" />
        </svg>
      );
    case "eye":
      return (
        <svg {...common}>
          <path d="M2.2 8s2.1-3.6 5.8-3.6S13.8 8 13.8 8 11.7 11.6 8 11.6 2.2 8 2.2 8Z" />
          <circle cx="8" cy="8" r="1.8" />
        </svg>
      );
    case "eye-off":
      return (
        <svg {...common}>
          <path d="M2.2 8s2.1-3.6 5.8-3.6S13.8 8 13.8 8 11.7 11.6 8 11.6 2.2 8 2.2 8Z" opacity=".55" />
          <circle cx="8" cy="8" r="1.8" />
          <path d="M3.2 3.2l9.6 9.6" />
        </svg>
      );
  }
}
