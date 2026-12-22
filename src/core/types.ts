import type { CompressionSettings } from "./settings";

export type ImageKind = "jpeg" | "png" | "bmp" | "gif" | "webp" | "tiff";
export type OutputImageKind = "jpeg" | "png";
export type ContainerFormat = "hwp" | "hwpx";
export type ImageCategory = "photo" | "graphic" | "unknown";

export interface ProgressUpdate {
  phase: "analyzing" | "optimizing" | "upgrading" | "saving";
  message: string;
  current?: number;
  total?: number;
  itemName?: string;
}

export type ImageRecordStatus = "optimized" | "lossless" | "unchanged" | "animated" | "unsupported" | "failed";

/** 사진 한 장에 대해 실제로 무슨 일이 있었는지 남기는 진단 기록 */
export interface ImageRecord {
  /** 문서 안 경로 (예: BinData/image5.jpg) */
  name: string;
  status: ImageRecordStatus;
  reason?: string;
  category: ImageCategory;
  /** 파일 안에서 실제로 차지한 크기(전/후) */
  storedBefore: number;
  storedAfter: number;
  /** 그림 자체의 인코딩 크기(전/후). 알 수 없으면 생략 */
  encodedBefore?: number;
  encodedAfter?: number;
  widthBefore?: number;
  heightBefore?: number;
  widthAfter?: number;
  heightAfter?: number;
  kindBefore?: ImageKind;
  kindAfter?: OutputImageKind;
  /** 무손실 메타데이터 정리만으로 줄인 바이트 */
  losslessSaved?: number;
  /** HWPX에 표시된 긴 변 크기(인치). 있으면 DPI 기준으로 해상도를 정했다. */
  displayInches?: number;
  /** 이 사진에 적용한 최대 긴 변(px) */
  maxEdge?: number;
  /** 무손실 정리 뒤에도 손실 압축을 했는지 */
  lossyApplied?: boolean;
  /** 알파 채널을 살려 PNG로 저장한 그림인지 */
  transparent?: boolean;
  previewBefore?: string;
  previewAfter?: string;
}

export interface GoalOutcome {
  targetBytes: number;
  met: boolean;
  /** 목표까지 남은 바이트. 달성했으면 0 */
  gap: number;
  reason?: string;
  capBytes?: number;
}

export interface ShrinkStats {
  /** 목표 용량을 넘어 다시 압축을 시도한 사진 수 (목표 모드에서는 검토한 사진 수) */
  candidates: number;
  /** 손실 압축으로 파일 안에서 더 작아진 사진 수 (무손실 정리 후 손실 압축까지 한 경우 포함) */
  optimized: number;
  /** 메타데이터 정리만으로 끝난 사진 수 (손실 압축 없음) */
  lossless: number;
  /** 압축해도 더 작아지지 않거나 읽지 못해 원본을 남긴 사진 수 */
  unchanged: number;
  /** 움직이는 그림이라 건드리지 않은 수 */
  animated: number;
  /** TIFF처럼 브라우저가 다루지 못하는 형식 */
  unsupported: number;
  /** 사진이 아닌 큰 개체(도형·OLE 등) */
  otherAssets: number;
}

export interface ShrinkResult {
  format: ContainerFormat;
  changed: boolean;
  blob: Blob | null;
  name: string;
  before: number;
  after: number;
  saved: number;
  percent: number;
  profileId: string;
  settings: CompressionSettings;
  goal?: GoalOutcome;
  stats: ShrinkStats;
  /** 후보 사진이 아예 없었는지 구분하기 위한 값 */
  hadCandidates: boolean;
  warnings: string[];
  /** 저장할 수 없을 때 이유를 설명하는 짧은 문구 */
  note: string;
  /** 사진별 진단 기록 */
  records: ImageRecord[];
}
