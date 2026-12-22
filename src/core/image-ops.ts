import type { PhotoProcessOptions, PhotoProcessResult } from "./image";
import type { ImageKind } from "./types";

/**
 * 압축 엔진이 그림을 다룰 때 쓰는 최소한의 그림 연산 묶음.
 * 브라우저에서는 Canvas 기반(image.ts), Node CLI에서는 sharp 기반 구현을 끼워 넣는다.
 */
export interface ImageOperations {
  isAnimatedImage(source: Uint8Array, kind: ImageKind): boolean;
  readImageDimensions(source: Uint8Array, kind: ImageKind): { width: number; height: number } | null;
  stripImageMetadata(source: Uint8Array, kind: ImageKind): Uint8Array | null;
  processPhoto(source: Uint8Array, kind: ImageKind, options: PhotoProcessOptions): Promise<PhotoProcessResult>;
  makePhotoPreview(source: Uint8Array, kind: ImageKind, signal?: AbortSignal): Promise<string | null>;
}
