/**
 * 终端输出的轻量语义高亮。
 *
 * 远端脚本、cat 文件、设备状态输出经常是一整段纯文本，xterm 只能按默认色显示。
 * 这里在写入终端前就地插入少量 ANSI 颜色，只突出真正有语义的片段：
 * 日志级别、错误/成功关键词、IP、URL、键值字段，以及 XML 标签和属性。
 * 不给时间戳、耗时、线程号、行号、裸数字、普通文件名或路径补色。
 * shell 提示符的 user@host 统一高亮：普通用户绿色、root 蓝色；远端已有颜色完整保留。
 * 远端已经带 ANSI 时保留原色，只对普通文本片段补语义色，避免整块跳过。
 */

const ESC = "\x1b[";
const RESET = "\x1b[0m";
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;
const SGR_RE = /^\x1b\[[0-9;]*m$/;
const OSC_RE = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)$/;
const MODE_RE = /^\x1b\[\?(?:2004|25)[hl]$/;
// 全屏程序（vim / less / top / htop）会切到备用屏幕，它们自己按行列定位绘制，
// 任何额外插入的转义序列都会串色甚至挪位，所以整段时间内一律原样透传。
const ALT_ON_RE = /\x1b\[\?(?:1049|1047|47)h/g;
const ALT_OFF_RE = /\x1b\[\?(?:1049|1047|47)l/g;
let altScreen = false;

function paint(text: string, code: string, restore = "") {
  return ESC + code + "m" + text + RESET + restore;
}

const TOKEN_RE = new RegExp(
  [
    // shell 提示符中的 user@host；只匹配带 :path# / :path$ 的提示符，不误伤邮件地址
    "(?<prompt>(?<![\\w.-])[A-Za-z_][\\w.-]*@[A-Za-z0-9_.-]+)(?=:[^\\s]*[#$](?:\\s|$))",
    // XML 标签开始/结束标记
    "(?<tag><\\/?[A-Za-z_][\\w:.-]*|\\/?>)",
    // XML / 配置属性：键 = "值"
    "(?<attr>[A-Za-z_:][\\w:.-]*)(?<eq>=)(?<val>\"[^\"]*\"|'[^']*')",
    // JSON / YAML 键
    "(?<jkey>\"(?:[^\"\\\\]|\\\\.)*\")(?<colon>\\s*:)",
    // 日志级别（带括号或独立单词）
    "(?<level>\\[(?:INFO|WARNING|WARN|ERROR|DEBUG|TRACE|FATAL)\\])",
    "(?<levelword>\\b(?:INFO|WARNING|WARN|ERROR|FATAL|DEBUG|TRACE)\\b)",
    // 异常/失败
    "(?<bad>\\b(?:FAIL(?:ED|URE)?|TIMEOUT|REFUSED|DENIED|NOT\\s+FOUND)\\b)",
    // 警告
    "(?<warn>\\bWARN(?:ING)?\\b)",
    // 成功/完成
    "(?<good>\\b(?:SUCCESS|OK|DONE|CONNECTED|READY)\\b)",
    // 键值字段：只认有明确键名的字段，不碰裸数字
    "(?<kv>[A-Za-z_][\\w.-]*)(?<kvEq>=)(?<kvVal>[^\\s,;)\\]]+)",
    // IPv4
    "(?<ip>(?:\\b\\d{1,3}\\.){3}\\d{1,3}\\b)",
    // URL
    "(?<url>(?:https?|mqtts?|tcp|udp):\\/\\/[^\\s\"'<>]+)",
  ].join("|"),
  "gi"
);

function colorLine(line: string, restore = "") {
  return line.replace(TOKEN_RE, (match, ...rest) => {
    const groups = rest[rest.length - 1] as Record<string, string | undefined>;
    if (groups.prompt) return paint(match, match.toLowerCase().startsWith("root@") ? "34;1" : "32;1", restore);
    if (groups.tag) return paint(match, "34;1", restore);
    if (groups.attr) {
      return (
        paint(groups.attr, "36", restore) +
        paint(groups.eq || "=", "90", restore) +
        paint(groups.val || "", "33", restore)
      );
    }
    if (groups.jkey) return paint(groups.jkey, "36;1", restore) + paint(groups.colon || ":", "90", restore);
    if (groups.level || groups.levelword) {
      const lv = (groups.level || groups.levelword || "").toUpperCase();
      const code = /ERROR|FATAL/.test(lv) ? "31;1" : /WARN/.test(lv) ? "33;1" : "36";
      return paint(match, code, restore);
    }
    if (groups.bad) return paint(match, "31;1", restore);
    if (groups.warn) return paint(match, "33;1", restore);
    if (groups.good) return paint(match, "32;1", restore);
    if (groups.kv) {
      return (
        paint(groups.kv, "36", restore) +
        paint(groups.kvEq || "=", "90", restore) +
        paint(groups.kvVal || "", "33", restore)
      );
    }
    if (groups.ip) return paint(match, "36", restore);
    if (groups.url) return paint(match, "4;34", restore);
    return match;
  });
}

/** 只含颜色、OSC 标题或终端模式切换时，可以安全补语义色；清屏和光标移动则跳过 */
function isPlainColorAnsi(text: string) {
  const escCount = (text.match(/\x1b/g) || []).length;
  let matchedEsc = 0;
  for (const m of text.matchAll(ANSI_RE)) {
    const seq = m[0];
    if (!SGR_RE.test(seq) && !OSC_RE.test(seq) && !MODE_RE.test(seq)) return false;
    matchedEsc += (seq.match(/\x1b/g) || []).length;
  }
  return matchedEsc === escCount;
}

/** 保留远端 ANSI，只对普通文本片段补语义高亮 */
function colorAnsiText(text: string) {
  let out = "";
  let last = 0;
  let active = "";
  for (const m of text.matchAll(ANSI_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out += colorLine(text.slice(last, idx), active);
    out += m[0];
    if (SGR_RE.test(m[0])) {
      const params = m[0].slice(2, -1);
      active = params === "" || /^0(?:;0)*$/.test(params) ? "" : m[0];
    }
    last = idx + m[0].length;
  }
  if (last < text.length) out += colorLine(text.slice(last), active);
  return out;
}

export function highlightTermData(bytes: Uint8Array): Uint8Array {
  let text = "";
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);

  // 备用屏幕状态跟踪：进入 vim/less/top 后一律原样透传，退出后再恢复补色。
  const wasAlt = altScreen;
  let toggled = false;
  for (const m of text.matchAll(ALT_ON_RE)) {
    void m;
    altScreen = true;
    toggled = true;
  }
  for (const m of text.matchAll(ALT_OFF_RE)) {
    void m;
    altScreen = false;
    toggled = true;
  }
  if (wasAlt || altScreen || toggled) return bytes;

  // 清屏、光标移动等全屏程序输出保持原样，避免破坏 vim/htop/top 的布局。
  if (text.includes("\x1b")) {
    if (!isPlainColorAnsi(text)) return bytes;
    text = colorAnsiText(text);
  } else {
    text = colorLine(text);
  }

  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

