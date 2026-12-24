import { ascii, concatBytes, dataView } from "./bytes";
import { crc32 } from "./crc32";
import { deflateZlib } from "./deflate";
import type { CompressionProfile } from "./profiles";
import { mimeForKind } from "./sniff";
import type { ImageCategory, ImageKind, OutputImageKind } from "./types";

const JPEG_HEADER_BYTES = 36; // 방향 정보(EXIF APP1)를 다시 붙일 때 쓰는 크기

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface PhotoProcessOptions {
  profile: CompressionProfile;
  /** 새 그림이 파일 안에서 차지할 수 있는 최대 바이트 */
  limitBytes: number;
  /** DPI 힌트와 프로필을 반영해 계산한 최대 긴 변(px) */
  edgeCap: number;
  generatePreviews: boolean;
  signal?: AbortSignal;
  /** 원본 그림의 긴 변(px). 외부 이미지 어댑터가 후보 해상도를 정할 때 쓴다. */
  sourceLongEdge?: number;
}

export type PhotoMethod = "jpeg" | "png-graphic" | "png-transparent";

export interface PhotoProcessResult {
  status: "optimized" | "unchanged" | "failed";
  data?: Uint8Array;
  outputKind?: OutputImageKind;
  method?: PhotoMethod;
  sourceWidth?: number;
  sourceHeight?: number;
  width?: number;
  height?: number;
  category: ImageCategory;
  previewBefore?: string;
  previewAfter?: string;
  reason?: string;
}

function abortError(): Error {
  const error = new Error("작업이 취소되었습니다.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/* ───────────────────────── 애니메이션·방향 감지 ───────────────────────── */

/** 움직이는 GIF/PNG/WebP는 첫 프레임만 저장하면 깨지므로 건드리지 않는다. */
export function isAnimatedImage(d: Uint8Array, kind: ImageKind): boolean {
  if (kind === "gif") return isAnimatedGif(d);
  if (kind === "png") return isAnimatedPng(d);
  if (kind === "webp") return isAnimatedWebp(d);
  return false;
}

function isAnimatedGif(d: Uint8Array): boolean {
  if (d.length < 13) return false;
  let p = 13;
  const packed = d[10];
  if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
  const skipSubBlocks = () => {
    while (p < d.length) {
      const size = d[p++];
      if (size === 0) break;
      p += size;
    }
  };
  let frames = 0;
  while (p < d.length) {
    const marker = d[p++];
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      if (p < d.length) {
        p++;
        skipSubBlocks();
      }
    } else if (marker === 0x2c) {
      frames++;
      if (frames > 1) return true;
      if (p + 9 > d.length) break;
      const localPacked = d[p + 8];
      p += 9;
      if (localPacked & 0x80) p += 3 * (1 << ((localPacked & 7) + 1));
      if (p >= d.length) break;
      p++;
      skipSubBlocks();
    } else {
      break;
    }
  }
  return false;
}

function isAnimatedPng(d: Uint8Array): boolean {
  const view = dataView(d);
  let p = 8;
  while (p + 12 <= d.length) {
    const length = view.getUint32(p, false);
    const type = ascii(d, p + 4, 4);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    const next = p + 12 + length;
    if (next <= p || next > d.length) break;
    p = next;
  }
  return false;
}

function isAnimatedWebp(d: Uint8Array): boolean {
  const view = dataView(d);
  let p = 12;
  while (p + 8 <= d.length) {
    const fourcc = ascii(d, p, 4);
    const size = view.getUint32(p + 4, true);
    if (fourcc === "ANIM" || fourcc === "ANMF") return true;
    if (fourcc === "VP8X" && p + 8 < d.length && (d[p + 8] & 0x02) !== 0) return true;
    const next = p + 8 + size + (size & 1);
    if (next <= p || next > d.length) break;
    p = next;
  }
  return false;
}

export interface OrientationSpot {
  offset: number;
  littleEndian: boolean;
  value: number;
}

/** JPEG의 EXIF APP1에서 방향(orientation) 태그 위치를 찾는다. */
export function findJpegOrientation(d: Uint8Array): OrientationSpot | null {
  if (d.length < 4 || d[0] !== 0xff || d[1] !== 0xd8) return null;
  const view = dataView(d);
  let p = 2;
  while (p + 4 <= d.length) {
    if (d[p] !== 0xff) {
      p++;
      continue;
    }
    const marker = d[p + 1];
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const length = view.getUint16(p + 2, false);
    if (length < 2 || p + 2 + length > d.length) break;

    if (marker === 0xe1 && length >= 16 && ascii(d, p + 4, 5) === "Exif\0") {
      const t = p + 10;
      const little = d[t] === 0x49 && d[t + 1] === 0x49;
      const big = d[t] === 0x4d && d[t + 1] === 0x4d;
      if ((little || big) && t + 8 <= d.length) {
        const r16 = (o: number) => (little ? d[o] | (d[o + 1] << 8) : (d[o] << 8) | d[o + 1]);
        const r32 = (o: number) => (little ? view.getUint32(o, true) : view.getUint32(o, false));
        if (r16(t + 2) === 42) {
          const ifd = t + r32(t + 4);
          if (ifd + 2 <= d.length) {
            const count = Math.min(r16(ifd), Math.floor((d.length - ifd - 2) / 12));
            for (let i = 0; i < count; i++) {
              const entry = ifd + 2 + i * 12;
              if (r16(entry) !== 0x0112) continue;
              const type = r16(entry + 2);
              const n = r32(entry + 4);
              if (type !== 3 || n < 1) return null;
              const valueOffset = n === 1 ? entry + 8 : t + r32(entry + 8);
              if (valueOffset + 2 > d.length) return null;
              return { offset: valueOffset, littleEndian: little, value: r16(valueOffset) };
            }
          }
        }
      }
    }
    p += 2 + length;
  }
  return null;
}

/** 방향 값만 담은 가장 작은 EXIF APP1 조각(36바이트). */
function exifOrientationSegment(orientation: number): Uint8Array {
  const segment = new Uint8Array(JPEG_HEADER_BYTES);
  segment.set([
    0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01,
  ]);
  segment[29] = orientation;
  return segment;
}

function stripOrientation(d: Uint8Array, spot: OrientationSpot): { bytes: Uint8Array; orientation: number } {
  if (spot.value <= 1 || spot.value > 8) return { bytes: d, orientation: 1 };
  const copy = d.slice();
  dataView(copy).setUint16(spot.offset, 1, spot.littleEndian);
  return { bytes: copy, orientation: spot.value };
}

function addExifOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  return concatBytes([jpeg.subarray(0, 2), exifOrientationSegment(orientation), jpeg.subarray(2)]);
}

/* ───────────────────────── 크기 읽기·메타데이터 정리 ───────────────────────── */

/** 그림을 디코딩하지 않고 헤더만 보고 픽셀 크기를 읽는다. 진단 표에 쓴다. */
export function readImageDimensions(d: Uint8Array, kind: ImageKind): { width: number; height: number } | null {
  try {
    const view = dataView(d);
    if (kind === "png" && d.length >= 24) {
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
    }
    if (kind === "gif" && d.length >= 10) {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    if (kind === "bmp" && d.length >= 26) {
      const width = view.getInt32(18, true);
      const height = view.getInt32(22, true);
      if (width > 0 && height !== 0) return { width, height: Math.abs(height) };
    }
    if (kind === "jpeg") {
      let p = 2;
      while (p + 9 <= d.length) {
        if (d[p] !== 0xff) {
          p++;
          continue;
        }
        const marker = d[p + 1];
        if (marker === 0xff) {
          p++;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          p += 2;
          continue;
        }
        if (marker === 0xda || marker === 0xd9) break;
        const length = view.getUint16(p + 2, false);
        if (length < 2) break;
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof && p + 9 <= d.length) {
          const height = view.getUint16(p + 5, false);
          const width = view.getUint16(p + 7, false);
          if (width > 0 && height > 0) return { width, height };
        }
        p += 2 + length;
      }
    }
    if (kind === "webp" && d.length >= 30 && ascii(d, 12, 4) === "VP8X") {
      const width = 1 + (d[24] | (d[25] << 8) | (d[26] << 16));
      const height = 1 + (d[27] | (d[28] << 8) | (d[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // 헤더가 짧거나 손상된 경우
  }
  return null;
}

/**
 * 픽셀을 바꾸지 않고 필요 없는 메타데이터만 덜어낸다. (무손실)
 * - JPEG: EXIF/XMP/코멘트/썸네일 제거. 방향 값은 최소 EXIF로 다시 붙이고, JFIF·ICC·Adobe 색상 정보는 유지.
 * - PNG: 텍스트·시각·EXIF 보조 청크 제거. 색상·투명도·해상도 정보는 유지.
 * 줄어드는 것이 없으면 null.
 */
export function stripImageMetadata(source: Uint8Array, kind: ImageKind): Uint8Array | null {
  if (kind === "jpeg") return stripJpegMetadata(source);
  if (kind === "png") return stripPngMetadata(source);
  return null;
}

function stripJpegMetadata(d: Uint8Array): Uint8Array | null {
  if (d.length < 4 || d[0] !== 0xff || d[1] !== 0xd8) return null;
  const view = dataView(d);
  const spot = findJpegOrientation(d);
  const orientation = spot && spot.value > 1 && spot.value <= 8 ? spot.value : 1;
  const parts: Uint8Array[] = [d.subarray(0, 2)];
  let p = 2;
  let removed = false;
  let scanAt = -1;

  while (p + 2 <= d.length) {
    if (d[p] !== 0xff) return null;
    const marker = d[p + 1];
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(d.subarray(p, p + 2));
      p += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      scanAt = p;
      break;
    }
    if (p + 4 > d.length) return null;
    const length = view.getUint16(p + 2, false);
    if (length < 2 || p + 2 + length > d.length) return null;
    const end = p + 2 + length;

    // APP0(JFIF), APP2(ICC), APP14(Adobe)는 색 재현에 필요할 수 있어 남긴다.
    let keep = true;
    if (marker === 0xe1) keep = false; // EXIF(방향은 아래에서 최소로 다시 붙임), XMP
    else if (marker === 0xfe) keep = false; // COM
    else if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) keep = false; // 기타 APPn
    if (!keep) removed = true;
    else parts.push(d.subarray(p, end));
    p = end;
  }

  if (scanAt < 0) return null;
  if (!removed && orientation <= 1) return null;
  if (orientation > 1) parts.push(exifOrientationSegment(orientation));
  parts.push(d.subarray(scanAt));
  const out = concatBytes(parts);
  return out.length < d.length ? out : null;
}

function stripPngMetadata(d: Uint8Array): Uint8Array | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (d.length < 33 || !signature.every((value, index) => d[index] === value)) return null;
  const drop = new Set(["tEXt", "zTXt", "iTXt", "tIME", "eXIf"]);
  const parts: Uint8Array[] = [d.subarray(0, 8)];
  const view = dataView(d);
  let p = 8;
  let removed = false;
  while (p + 12 <= d.length) {
    const length = view.getUint32(p, false);
    const end = p + 12 + length;
    if (end > d.length) return null;
    const type = ascii(d, p + 4, 4);
    if (drop.has(type)) removed = true;
    else parts.push(d.subarray(p, end));
    p = end;
    if (type === "IEND") break;
  }
  if (!removed) return null;
  const out = concatBytes(parts);
  return out.length < d.length ? out : null;
}

/* ───────────────────────── 캔버스(창/워커 공용) ───────────────────────── */

function createCanvas(width: number, height: number): { canvas: AnyCanvas; ctx: AnyContext } {
  if (typeof document === "undefined") {
    if (typeof OffscreenCanvas === "undefined") throw new Error("이 환경에서는 캔버스를 쓸 수 없습니다.");
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("2d context unavailable");
    return { canvas, ctx: ctx as AnyContext };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("2d context unavailable");
  return { canvas, ctx };
}

function canvasToBlob(canvas: AnyCanvas, type: string, quality?: number): Promise<Blob> {
  if ("convertToBlob" in canvas) {
    return canvas.convertToBlob({ type, quality });
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("이미지 인코딩 실패"))), type, quality);
  });
}

function scaleDimensions(width: number, height: number, side: number): { width: number; height: number } {
  const ratio = Math.min(1, side / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

function drawToCanvas(
  source: ImageBitmap,
  width: number,
  height: number,
  side: number,
  whiteBackground: boolean,
): { canvas: AnyCanvas; ctx: AnyContext; width: number; height: number } {
  const target = scaleDimensions(width, height, side);
  const { canvas, ctx } = createCanvas(target.width, target.height);
  if (whiteBackground) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, target.width, target.height);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, target.width, target.height);
  return { canvas, ctx, width: target.width, height: target.height };
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

/** 표본 픽셀로 투명도와 그림 종류(사진/그래픽)를 판단한다. */
function analyzePixels(ctx: AnyContext, width: number, height: number): { transparent: boolean; category: ImageCategory } {
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let transparent = false;
  const histogram = new Map<number, number>();
  const total = width * height;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 250) transparent = true;
    const key = ((pixels[i] >> 3) << 10) | ((pixels[i + 1] >> 3) << 5) | (pixels[i + 2] >> 3);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  if (transparent) return { transparent: true, category: "graphic" };

  const counts = Array.from(histogram.values()).sort((a, b) => b - a);
  let top = 0;
  for (let i = 0; i < Math.min(8, counts.length); i++) top += counts[i];
  const topCoverage = top / total;
  const distinctRatio = histogram.size / total;
  // 색이 적고 상위 몇 색이 화면을 거의 채우면 문서 캡처·도장·QR·도표 같은 그래픽으로 본다.
  const category: ImageCategory = topCoverage >= 0.88 || distinctRatio <= 0.035 ? "graphic" : "photo";
  return { transparent: false, category };
}

async function makeImagePreview(source: Uint8Array, kind: ImageKind, signal?: AbortSignal): Promise<string | null> {
  throwIfAborted(signal);
  let bitmap: ImageBitmap;
  try {
    const blob = new Blob([source as unknown as BlobPart], { type: mimeForKind(kind) });
    bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    return null;
  }
  try {
    const { canvas } = drawToCanvas(bitmap, bitmap.width, bitmap.height, 520, true);
    const blob = await canvasToBlob(canvas, "image/jpeg", 0.78);
    return bytesToDataUrl(new Uint8Array(await blob.arrayBuffer()), "image/jpeg");
  } catch {
    return null;
  } finally {
    bitmap.close();
  }
}

async function previewFromBitmap(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  transparent: boolean,
): Promise<string> {
  if (transparent) {
    const { ctx, width: cw, height: ch } = drawToCanvas(bitmap, width, height, 520, false);
    const png = await quantizeToPng(ctx.getImageData(0, 0, cw, ch));
    return bytesToDataUrl(png, "image/png");
  }
  const { canvas } = drawToCanvas(bitmap, width, height, 520, true);
  const blob = await canvasToBlob(canvas, "image/jpeg", 0.78);
  return bytesToDataUrl(new Uint8Array(await blob.arrayBuffer()), "image/jpeg");
}

/** 무손실 정리만 한 그림의 진단용 미리보기. */
export async function makePhotoPreview(source: Uint8Array, kind: ImageKind, signal?: AbortSignal): Promise<string | null> {
  try {
    return await makeImagePreview(source, kind, signal);
  } catch {
    return null;
  }
}

/* ───────────────────────── 팔레트 PNG ───────────────────────── */

interface ColorBin {
  key: number;
  count: number;
  sr: number;
  sg: number;
  sb: number;
  sa: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

interface ColorBox {
  items: ColorBin[];
  count: number;
  axis: number;
  score: number;
}

function makeBox(items: ColorBin[]): ColorBox {
  let count = 0;
  const min = [255, 255, 255, 255];
  const max = [0, 0, 0, 0];
  for (const item of items) {
    count += item.count;
    const values = [item.r, item.g, item.b, item.a];
    for (let c = 0; c < 4; c++) {
      if (values[c] < min[c]) min[c] = values[c];
      if (values[c] > max[c]) max[c] = values[c];
    }
  }
  let axis = 0;
  let widest = -1;
  for (let c = 0; c < 4; c++) {
    const range = max[c] - min[c];
    if (range > widest) {
      widest = range;
      axis = c;
    }
  }
  return { items, count, axis, score: Math.max(0, widest) * Math.sqrt(count) };
}

function pngChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.length);
  const view = dataView(out);
  view.setUint32(0, payload.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  view.setUint32(8 + payload.length, crc32(out.subarray(4, 8 + payload.length)), false);
  return out;
}

/** 색을 255개 이하의 팔레트로 줄여 알파 채널까지 살린 PNG를 만든다. */
export async function quantizeToPng(image: ImageData): Promise<Uint8Array> {
  const { width: w, height: h, data: px } = image;
  if (w === 0 || h === 0) throw new Error("empty image");

  const bins = new Map<number, ColorBin>();
  const keyOf = (i: number): number => {
    const a = px[i + 3];
    if (a < 8) return 0;
    return 1 + (((px[i] >> 3) << 13) | ((px[i + 1] >> 3) << 8) | ((px[i + 2] >> 3) << 3) | (a >> 5));
  };

  for (let i = 0; i < px.length; i += 4) {
    const key = keyOf(i);
    let bin = bins.get(key);
    if (!bin) {
      bin = { key, count: 0, sr: 0, sg: 0, sb: 0, sa: 0, r: 0, g: 0, b: 0, a: 0 };
      bins.set(key, bin);
    }
    bin.count++;
    bin.sr += px[i];
    bin.sg += px[i + 1];
    bin.sb += px[i + 2];
    bin.sa += px[i + 3];
  }
  for (const bin of bins.values()) {
    bin.r = bin.sr / bin.count;
    bin.g = bin.sg / bin.count;
    bin.b = bin.sb / bin.count;
    bin.a = bin.sa / bin.count;
  }
  bins.delete(0);

  const boxes: ColorBox[] = bins.size > 0 ? [makeBox(Array.from(bins.values()))] : [];
  while (boxes.length > 0 && boxes.length < 255) {
    let pick = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].items.length > 1 && boxes[i].score > 0 && (pick < 0 || boxes[i].score > boxes[pick].score)) pick = i;
    }
    if (pick < 0) break;
    const box = boxes[pick];
    const channel = (["r", "g", "b", "a"] as const)[box.axis];
    box.items.sort((x, y) => x[channel] - y[channel]);

    const half = box.count / 2;
    let accumulated = 0;
    let cut = 1;
    for (let i = 0; i < box.items.length - 1; i++) {
      accumulated += box.items[i].count;
      cut = i + 1;
      if (accumulated >= half) break;
    }
    boxes.splice(pick, 1, makeBox(box.items.slice(0, cut)), makeBox(box.items.slice(cut)));
  }

  const palette: Array<[number, number, number, number]> = [[0, 0, 0, 0]];
  // keyOf는 R·G·B 각 5비트와 알파 3비트를 합친 18비트 값(0~262143)에 1을 더해 쓴다.
  const slotByBin = new Int32Array((1 << 18) + 1).fill(-1);
  for (const box of boxes) {
    let n = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    const paletteIndex = palette.length;
    for (const item of box.items) {
      slotByBin[item.key] = paletteIndex;
      n += item.count;
      r += item.sr;
      g += item.sg;
      b += item.sb;
      a += item.sa;
    }
    palette.push([Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round(a / n)]);
  }

  const stride = w + 1;
  const raw = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    let p = y * w * 4;
    for (let x = 0; x < w; x++, p += 4) {
      const key = keyOf(p);
      let index = 0;
      if (key !== 0) {
        const mapped = slotByBin[key];
        if (mapped >= 0) index = mapped;
      }
      raw[rowStart + 1 + x] = index;
    }
  }

  const ihdr = new Uint8Array(13);
  const iv = dataView(ihdr);
  iv.setUint32(0, w, false);
  iv.setUint32(4, h, false);
  ihdr[8] = 8;
  ihdr[9] = 3;
  const plte = new Uint8Array(palette.length * 3);
  const trns = new Uint8Array(palette.length);
  palette.forEach((color, i) => {
    plte[i * 3] = color[0];
    plte[i * 3 + 1] = color[1];
    plte[i * 3 + 2] = color[2];
    trns[i] = color[3];
  });

  const idat = await deflateZlib(raw);
  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return concatBytes([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("tRNS", trns),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/* ───────────────────────── 인코딩 ───────────────────────── */

/** 긴 변을 maxEdge에서 시작해 점점 줄여 가는 후보 목록. 원본보다 키우지는 않는다. */
function sideCandidates(maxEdge: number, longEdge: number, factor: number, minSide: number): number[] {
  const start = Math.max(1, Math.min(maxEdge, longEdge));
  const sides = [start];
  let current = start;
  while (current > minSide) {
    let next = Math.max(minSide, Math.round((current * factor) / 2) * 2);
    if (next >= current) next = Math.max(minSide, current - 2);
    if (next >= current) break;
    sides.push(next);
    if (next <= minSide) break;
    current = next;
  }
  return sides;
}

function jpegBlob(canvas: AnyCanvas, quality: number): Promise<Blob> {
  return canvasToBlob(canvas, "image/jpeg", quality / 100);
}

async function encodePalettePng(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  limitBytes: number,
  edgeCap: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  const sides = sideCandidates(edgeCap, Math.max(width, height), 0.84, 64);
  for (const side of sides) {
    throwIfAborted(signal);
    const { ctx, width: cw, height: ch } = drawToCanvas(bitmap, width, height, side, false);
    const png = await quantizeToPng(ctx.getImageData(0, 0, cw, ch));
    throwIfAborted(signal);
    if (png.length <= limitBytes) return { data: png, width: cw, height: ch };
  }
  return null;
}

async function encodeOpaqueJpeg(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  limitBytes: number,
  edgeCap: number,
  profile: CompressionProfile,
  orientation: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  const budget = limitBytes - (orientation > 1 ? JPEG_HEADER_BYTES : 0);
  if (budget < 512) return null;
  const sides = sideCandidates(edgeCap, Math.max(width, height), 0.84, 72);
  for (const side of sides) {
    throwIfAborted(signal);
    const { canvas, width: cw, height: ch } = drawToCanvas(bitmap, width, height, side, true);

    const maxBlob = await jpegBlob(canvas, profile.maxQuality);
    throwIfAborted(signal);
    if (maxBlob.size <= budget) {
      const raw = new Uint8Array(await maxBlob.arrayBuffer());
      return { data: orientation > 1 ? addExifOrientation(raw, orientation) : raw, width: cw, height: ch };
    }

    const minBlob = await jpegBlob(canvas, profile.minQuality);
    throwIfAborted(signal);
    if (minBlob.size > budget) continue;

    let lo = profile.minQuality;
    let hi = profile.maxQuality - 1;
    let best = minBlob;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = await jpegBlob(canvas, mid);
      throwIfAborted(signal);
      if (candidate.size <= budget) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const raw = new Uint8Array(await best.arrayBuffer());
    return { data: orientation > 1 ? addExifOrientation(raw, orientation) : raw, width: cw, height: ch };
  }
  return null;
}

/**
 * 사진 한 장을 다시 만든다. 사진은 JPEG, 문서 캡처·도장·QR 같은 그래픽은 팔레트 PNG,
 * 투명한 그림은 알파를 살린 팔레트 PNG로 저장한다.
 */
export async function processPhoto(
  source: Uint8Array,
  kind: ImageKind,
  options: PhotoProcessOptions,
): Promise<PhotoProcessResult> {
  const { profile, limitBytes, edgeCap, generatePreviews, signal } = options;
  throwIfAborted(signal);
  if (kind === "tiff" || limitBytes <= 512) return { status: "unchanged", category: "unknown", reason: "지원하지 않는 형식이에요." };
  if (isAnimatedImage(source, kind)) return { status: "unchanged", category: "unknown", reason: "움직이는 그림이에요." };

  const headerDims = readImageDimensions(source, kind) ?? undefined;
  let decodeBytes = source;
  let orientation = 1;
  if (kind === "jpeg") {
    const spot = findJpegOrientation(source);
    if (spot) {
      const stripped = stripOrientation(source, spot);
      decodeBytes = stripped.bytes;
      orientation = stripped.orientation;
    }
  }

  let bitmap: ImageBitmap;
  try {
    const blob = new Blob([decodeBytes as unknown as BlobPart], { type: mimeForKind(kind) });
    bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    return { status: "failed", category: "unknown", reason: "그림을 읽지 못했어요.", sourceWidth: headerDims?.width, sourceHeight: headerDims?.height };
  }

  let previewBefore: string | undefined;
  try {
    throwIfAborted(signal);
    const { width, height } = bitmap;
    if (!width || !height) return { status: "failed", category: "unknown", reason: "그림 크기가 0이에요." };

    if (generatePreviews) {
      try {
        previewBefore = (await makeImagePreview(source, kind, signal)) ?? undefined;
      } catch (error) {
        if (isAbortError(error)) throw error;
      }
    }

    const sample = drawToCanvas(bitmap, width, height, 256, false);
    const { transparent, category } = analyzePixels(sample.ctx, sample.width, sample.height);
    throwIfAborted(signal);

    let encoded: { data: Uint8Array; width: number; height: number } | null = null;
    let outputKind: OutputImageKind = "jpeg";
    let method: PhotoMethod = "jpeg";

    if (transparent) {
      encoded = await encodePalettePng(bitmap, width, height, limitBytes, edgeCap, signal);
      outputKind = "png";
      method = "png-transparent";
    } else if (category === "graphic") {
      encoded = await encodePalettePng(bitmap, width, height, limitBytes, edgeCap, signal);
      outputKind = "png";
      method = "png-graphic";
      if (!encoded) {
        encoded = await encodeOpaqueJpeg(bitmap, width, height, limitBytes, edgeCap, profile, orientation, signal);
        outputKind = "jpeg";
        method = "jpeg";
      }
    } else {
      encoded = await encodeOpaqueJpeg(bitmap, width, height, limitBytes, edgeCap, profile, orientation, signal);
      outputKind = "jpeg";
      method = "jpeg";
    }

    if (!encoded) {
      return {
        status: "unchanged",
        category,
        sourceWidth: width,
        sourceHeight: height,
        previewBefore,
        reason: "목표 크기 안에서 화질을 유지하기 어려워요.",
      };
    }

    let previewAfter: string | undefined;
    if (generatePreviews) {
      try {
        throwIfAborted(signal);
        const outBlob = new Blob([encoded.data as unknown as BlobPart], { type: mimeForKind(outputKind) });
        const outBitmap = await createImageBitmap(outBlob, { imageOrientation: "from-image" });
        try {
          previewAfter = await previewFromBitmap(outBitmap, outBitmap.width, outBitmap.height, outputKind === "png" && transparent);
        } finally {
          outBitmap.close();
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
      }
    }

    return {
      status: "optimized",
      data: encoded.data,
      outputKind,
      method,
      sourceWidth: width,
      sourceHeight: height,
      width: encoded.width,
      height: encoded.height,
      category,
      previewBefore,
      previewAfter,
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return {
      status: "failed",
      category: "unknown",
      reason: "그림을 다시 만드는 중 문제가 생겼어요.",
      sourceWidth: bitmap.width,
      sourceHeight: bitmap.height,
      previewBefore,
    };
  } finally {
    bitmap.close();
  }
}
