import sharp, { type Metadata, type Sharp } from "sharp";
import type { PhotoProcessOptions, PhotoProcessResult } from "../src/core/image";
import { isAnimatedImage, isAbortError, readImageDimensions, stripImageMetadata } from "../src/core/image";
import type { ImageOperations } from "../src/core/image-ops";
import { sniffImageKind } from "../src/core/sniff";
import type { ImageCategory, ImageKind } from "../src/core/types";

/**
 * Node CLI용 그림 연산 구현. 브라우저 Canvas 대신 sharp(libvips)를 쓴다.
 * 회전 정보(EXIF orientation)는 픽셀에 적용해 결과물이 바로 올바른 방향으로 보이게 한다.
 * sharp의 사전 빌드는 BMP 입력을 지원하지 않으므로, 일반적인 무압축 BMP는 여기서 직접 RGBA로 푼다.
 */

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("작업이 취소되었습니다.");
    error.name = "AbortError";
    throw error;
  }
}

function orientedDimensions(meta: Metadata): { width: number; height: number } {
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const orientation = meta.orientation ?? 1;
  if (orientation >= 5 && orientation <= 8) return { width: height, height: width };
  return { width, height };
}

interface DecodedBmp {
  width: number;
  height: number;
  data: Buffer;
}

/** 무압축 8·24·32비트 BMP를 RGBA로 푼다. (한글 문서에 들어오는 일반적인 BMP) */
function decodeBmp(bytes: Uint8Array): DecodedBmp {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 26 || buffer.toString("ascii", 0, 2) !== "BM") throw new Error("BMP 서명이 아니에요.");
  const pixelOffset = buffer.readUInt32LE(10);
  const headerSize = buffer.readUInt32LE(14);
  let width: number;
  let height: number;
  let bitCount: number;
  let compression = 0;
  let colorsUsed = 0;
  let paletteOffset = 14 + headerSize;

  if (headerSize === 12) {
    width = buffer.readUInt16LE(18);
    height = buffer.readUInt16LE(20);
    bitCount = buffer.readUInt16LE(24);
  } else if (headerSize >= 40) {
    width = buffer.readInt32LE(18);
    height = buffer.readInt32LE(22);
    bitCount = buffer.readUInt16LE(28);
    compression = buffer.readUInt32LE(30);
    colorsUsed = buffer.readUInt32LE(46);
  } else {
    throw new Error("알 수 없는 BMP 헤더예요.");
  }
  const topDown = height < 0;
  height = Math.abs(height);
  if (width <= 0 || height <= 0) throw new Error("BMP 크기가 올바르지 않아요.");
  // BI_RGB(0)만 지원한다. 32비트 BI_BITFIELDS(3)는 흔치 않아 지원하지 않는다.
  if (compression !== 0) throw new Error("압축된 BMP는 지원하지 않아요.");
  if (![8, 24, 32].includes(bitCount)) throw new Error("지원하지 않는 BMP 비트 수예요.");

  const rgba = Buffer.alloc(width * height * 4);
  let palette: number[][] = [];
  if (bitCount === 8) {
    const count = colorsUsed || 256;
    palette = [];
    for (let i = 0; i < count; i++) {
      const at = paletteOffset + i * 4;
      palette.push([buffer[at + 2], buffer[at + 1], buffer[at]]);
    }
  }

  const bytesPerPixel = bitCount / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  let sawAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const rowStart = pixelOffset + srcRow * rowStride;
    for (let x = 0; x < width; x++) {
      const at = rowStart + x * bytesPerPixel;
      const out = (y * width + x) * 4;
      if (bitCount === 8) {
        const color = palette[buffer[at]] ?? [0, 0, 0];
        rgba[out] = color[0];
        rgba[out + 1] = color[1];
        rgba[out + 2] = color[2];
        rgba[out + 3] = 255;
      } else {
        rgba[out] = buffer[at + 2];
        rgba[out + 1] = buffer[at + 1];
        rgba[out + 2] = buffer[at];
        if (bitCount === 32) {
          const alpha = buffer[at + 3];
          if (alpha !== 0) sawAlpha = true;
          rgba[out + 3] = alpha;
        } else {
          rgba[out + 3] = 255;
        }
      }
    }
  }
  // 32비트 BMP 가운데 알파 자리를 비워 둔(전부 0) 파일은 불투명으로 본다.
  if (bitCount === 32 && !sawAlpha) {
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  }
  return { width, height, data: rgba };
}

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

async function analyze(base: () => Sharp): Promise<{ category: ImageCategory; transparent: boolean }> {
  const { data, info } = await base()
    .resize({ width: 256, height: 256, fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const total = info.width * info.height;
  let transparent = false;
  const histogram = new Map<number, number>();
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] < 250) transparent = true;
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  if (transparent) return { category: "graphic", transparent: true };
  const counts = Array.from(histogram.values()).sort((a, b) => b - a);
  let top = 0;
  for (let i = 0; i < Math.min(8, counts.length); i++) top += counts[i];
  const topCoverage = top / total;
  const distinctRatio = histogram.size / total;
  return { category: topCoverage >= 0.88 || distinctRatio <= 0.035 ? "graphic" : "photo", transparent: false };
}

interface EncodedCandidate {
  data: Uint8Array;
  width: number;
  height: number;
}

async function encodeJpeg(base: () => Sharp, limitBytes: number, options: PhotoProcessOptions): Promise<EncodedCandidate | null> {
  const { profile, edgeCap, signal, sourceLongEdge } = options;
  const sides = sideCandidates(edgeCap, sourceLongEdge ?? edgeCap, 0.84, 72);
  for (const side of sides) {
    throwIfAborted(signal);
    const tryQuality = async (quality: number): Promise<EncodedCandidate | null> => {
      const { data, info } = await base()
        .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      return data.length <= limitBytes ? { data: new Uint8Array(data), width: info.width, height: info.height } : null;
    };
    const max = await tryQuality(profile.maxQuality);
    if (max) return max;
    const min = await tryQuality(profile.minQuality);
    if (!min) continue;
    let lo = profile.minQuality;
    let hi = profile.maxQuality - 1;
    let best = min;
    while (lo <= hi) {
      throwIfAborted(signal);
      const mid = Math.floor((lo + hi) / 2);
      const candidate = await tryQuality(mid);
      if (candidate) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }
  return null;
}

async function encodePalettePng(base: () => Sharp, limitBytes: number, options: PhotoProcessOptions): Promise<EncodedCandidate | null> {
  const sides = sideCandidates(options.edgeCap, options.sourceLongEdge ?? options.edgeCap, 0.84, 64);
  for (const side of sides) {
    throwIfAborted(options.signal);
    const { data, info } = await base()
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .png({ palette: true, colours: 255, quality: 90, effort: 8, compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= limitBytes) return { data: new Uint8Array(data), width: info.width, height: info.height };
  }
  return null;
}

export const sharpImageOps: ImageOperations = {
  isAnimatedImage,
  readImageDimensions,
  stripImageMetadata,

  async makePhotoPreview(): Promise<string | null> {
    return null;
  },

  async processPhoto(source, kind: ImageKind, options: PhotoProcessOptions): Promise<PhotoProcessResult> {
    const { limitBytes, signal } = options;
    throwIfAborted(signal);
    if (kind === "tiff" || limitBytes <= 512) return { status: "unchanged", category: "unknown", reason: "지원하지 않는 형식이에요." };
    if (isAnimatedImage(source, kind)) return { status: "unchanged", category: "unknown", reason: "움직이는 그림이에요." };

    let base: () => Sharp;
    let sourceDims: { width: number; height: number };
    try {
      if (kind === "bmp" || sniffImageKind(source) === "bmp") {
        const bmp = decodeBmp(source);
        sourceDims = { width: bmp.width, height: bmp.height };
        base = () => sharp(bmp.data, { raw: { width: bmp.width, height: bmp.height, channels: 4 } });
      } else {
        const input = Buffer.from(source);
        const meta = await sharp(input, { animated: false, failOn: "none" }).metadata();
        sourceDims = orientedDimensions(meta);
        base = () => sharp(input, { animated: false, failOn: "none" }).rotate();
      }
    } catch {
      const dims = readImageDimensions(source, kind) ?? { width: 0, height: 0 };
      return {
        status: "failed",
        category: "unknown",
        sourceWidth: dims.width || undefined,
        sourceHeight: dims.height || undefined,
        reason: "그림을 읽지 못했어요.",
      };
    }
    if (!sourceDims.width || !sourceDims.height) {
      return { status: "failed", category: "unknown", reason: "그림 크기를 읽지 못했어요." };
    }

    try {
      const analysis = await analyze(base);
      const withLongEdge: PhotoProcessOptions = { ...options, sourceLongEdge: Math.max(sourceDims.width, sourceDims.height) };
      let encoded: EncodedCandidate | null = null;
      let outputKind: "jpeg" | "png" = "jpeg";
      let method: "jpeg" | "png-graphic" | "png-transparent" = "jpeg";

      if (analysis.transparent) {
        encoded = await encodePalettePng(base, limitBytes, withLongEdge);
        outputKind = "png";
        method = "png-transparent";
      } else if (analysis.category === "graphic") {
        encoded = await encodePalettePng(base, limitBytes, withLongEdge);
        outputKind = "png";
        method = "png-graphic";
        if (!encoded) {
          encoded = await encodeJpeg(base, limitBytes, withLongEdge);
          outputKind = "jpeg";
          method = "jpeg";
        }
      } else {
        encoded = await encodeJpeg(base, limitBytes, withLongEdge);
      }
      if (!encoded) {
        return {
          status: "unchanged",
          category: analysis.category,
          sourceWidth: sourceDims.width,
          sourceHeight: sourceDims.height,
          reason: "목표 크기 안에서 화질을 유지하기 어려워요.",
        };
      }
      return {
        status: "optimized",
        data: encoded.data,
        outputKind,
        method,
        sourceWidth: sourceDims.width,
        sourceHeight: sourceDims.height,
        width: encoded.width,
        height: encoded.height,
        category: analysis.category,
      };
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {
        status: "failed",
        category: "unknown",
        sourceWidth: sourceDims.width,
        sourceHeight: sourceDims.height,
        reason: "그림을 다시 만드는 중 문제가 생겼어요.",
      };
    }
  },
};
