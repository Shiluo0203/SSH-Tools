// 文档预览类型识别与说明文案。
export type DocumentKind = "pdf" | "docx" | "doc" | "xlsx" | "pptx" | null;

export function fileExtOf(pathOrName: string): string {
  const clean = pathOrName.split(/[?#]/)[0].trim();
  const base = clean.split(/[\\/]/).pop() || clean;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

export function documentKind(pathOrName: string): DocumentKind {
  const ext = fileExtOf(pathOrName);
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "doc") return "doc";
  if (ext === "xlsx" || ext === "xls" || ext === "ods") return "xlsx";
  if (ext === "pptx") return "pptx";
  return null;
}

export function isDocumentPath(pathOrName: string): boolean {
  return documentKind(pathOrName) !== null;
}

export function documentFormatLabel(pathOrName: string): string {
  const ext = fileExtOf(pathOrName);
  switch (ext) {
    case "pdf":
      return "PDF";
    case "docx":
      return "Word";
    case "doc":
      return "旧版 Word";
    case "xlsx":
      return "Excel";
    case "xls":
      return "Excel 97-2003";
    case "ods":
      return "OpenDocument 表格";
    case "pptx":
      return "PowerPoint";
    default:
      return ext ? ext.toUpperCase() : "文档";
  }
}

export const DOCUMENT_SUPPORT_HINT =
  "支持 PDF / DOCX / XLSX / XLS / ODS / PPTX；旧版 .doc 请另存为 .docx 后预览";