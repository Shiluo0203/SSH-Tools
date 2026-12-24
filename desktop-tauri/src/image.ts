const IMAGE_MIMES: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
};

export function imageExt(path: string): string {
  const clean = path.split(/[?#]/)[0].replace(/[\\/]+$/, "");
  const name = clean.split(/[\\/]/).pop() || "";
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

export function isImagePath(path: string): boolean {
  return imageExt(path) in IMAGE_MIMES;
}

export function isSvgPath(path: string): boolean {
  return imageExt(path) === "svg";
}

export function imageMime(path: string): string {
  return IMAGE_MIMES[imageExt(path)] || "application/octet-stream";
}

export function imageFormatLabel(path: string): string {
  const ext = imageExt(path);
  return ext ? ext.toUpperCase() : "IMG";
}