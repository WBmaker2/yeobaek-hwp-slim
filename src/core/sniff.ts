import type { ImageKind, OutputImageKind } from "./types";

/** 파일 앞부분의 매직 바이트만 보고 실제 그림 형식을 알아낸다. 확장자를 믿지 않는다. */
export function sniffImageKind(d: Uint8Array): ImageKind | null {
  if (d.length < 12) {
    if (d.length >= 2 && d[0] === 0xff && d[1] === 0xd8) return "jpeg";
    if (d.length >= 2 && d[0] === 0x42 && d[1] === 0x4d) return "bmp";
    return null;
  }
  if (d[0] === 0xff && d[1] === 0xd8) return "jpeg";
  if (d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47 && d[4] === 0x0d && d[5] === 0x0a && d[6] === 0x1a && d[7] === 0x0a) return "png";
  if (d[0] === 0x42 && d[1] === 0x4d) return "bmp";
  if (d[0] === 0x47 && d[1] === 0x49 && d[2] === 0x46 && d[3] === 0x38 && (d[4] === 0x37 || d[4] === 0x39) && d[5] === 0x61) return "gif";
  if (d[0] === 0x52 && d[1] === 0x49 && d[2] === 0x46 && d[3] === 0x46 && d[8] === 0x57 && d[9] === 0x45 && d[10] === 0x42 && d[11] === 0x50) return "webp";
  if ((d[0] === 0x49 && d[1] === 0x49 && d[2] === 0x2a && d[3] === 0x00) || (d[0] === 0x4d && d[1] === 0x4d && d[2] === 0x00 && d[3] === 0x2a)) return "tiff";
  return null;
}

export const PHOTO_EXTENSION = /\.(jpe?g|png|bmp|gif|webp|tiff?)$/i;

export function outputExtensionFor(kind: OutputImageKind, oldExtWithDot: string, fixedLength: boolean): string | null {
  const old = oldExtWithDot.toLowerCase();
  const oldLength = oldExtWithDot.length;
  if (kind === "jpeg") {
    if (old === ".jpeg" || old === ".jpg") return oldExtWithDot;
    if (!fixedLength) return ".jpg";
    if (oldLength === 4) return ".jpg";
    if (oldLength === 5) return ".jpeg";
    return null;
  }
  // PNG
  if (old === ".png") return oldExtWithDot;
  if (!fixedLength) return ".png";
  if (oldLength === 4) return ".png";
  return null;
}

export function mimeForKind(kind: ImageKind | OutputImageKind): string {
  switch (kind) {
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "bmp":
      return "image/bmp";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "tiff":
      return "image/tiff";
  }
}
