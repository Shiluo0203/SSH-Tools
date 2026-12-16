/**
 * 后端返回的连接错误通常自带“连接失败：”前缀，界面层再拼一次就会出现
 * “连接失败：连接失败：……”。这里统一去掉前缀，只保留原因本身。
 */
export function cleanConnectError(message?: string | null) {
  return (message || "").replace(/^连接失败\s*[：:]\s*/, "").trim();
}
