export type ProfileId = "light" | "balanced" | "sharp";

export interface CompressionProfile {
  id: ProfileId;
  /** 화면에 보여 줄 이름 */
  name: string;
  /** 사진 한 장이 차지할 목표 용량(바이트). 파일 안에서 실제로 차지하는 크기 기준 */
  targetBytes: number;
  /** "60KB"처럼 짧게 보여 줄 목표 용량 */
  targetLabel: string;
  /** 긴 변의 최대 픽셀 수. 원본이 더 작으면 키우지 않는다. */
  maxEdge: number;
  /** 문서에 표시된 크기를 기준으로 계산하더라도 이보다 작게 만들지 않는다. */
  minEdge: number;
  /** 인쇄·표시 품질 기준 DPI. HWPX에서 그림 표시 크기를 알 수 있을 때만 쓴다. */
  targetDpi: number;
  /** JPEG 화질 탐색 범위(1~100) */
  minQuality: number;
  maxQuality: number;
  /** 선택지에 곁들이는 짧은 설명 */
  hint: string;
}

export const PROFILES: Record<ProfileId, CompressionProfile> = {
  light: {
    id: "light",
    name: "가볍게",
    targetBytes: 60_000,
    targetLabel: "60KB",
    maxEdge: 1280,
    minEdge: 640,
    targetDpi: 150,
    minQuality: 50,
    maxQuality: 84,
    hint: "업로드·메신저",
  },
  balanced: {
    id: "balanced",
    name: "균형",
    targetBytes: 100_000,
    targetLabel: "100KB",
    maxEdge: 1600,
    minEdge: 800,
    targetDpi: 220,
    minQuality: 55,
    maxQuality: 88,
    hint: "권장",
  },
  sharp: {
    id: "sharp",
    name: "선명하게",
    targetBytes: 180_000,
    targetLabel: "180KB",
    maxEdge: 2200,
    minEdge: 1000,
    targetDpi: 300,
    minQuality: 58,
    maxQuality: 92,
    hint: "인쇄·제출",
  },
};

export const PROFILE_ORDER: ProfileId[] = ["light", "balanced", "sharp"];
export const DEFAULT_PROFILE: ProfileId = "balanced";

/** 문서 전체 목표 용량을 맞출 때 쓰는 기본 화질·해상도 범위 */
export const GOAL_PROFILE: CompressionProfile = {
  id: "balanced",
  name: "목표 용량",
  targetBytes: 100_000,
  targetLabel: "자동",
  maxEdge: 2200,
  minEdge: 800,
  targetDpi: 200,
  minQuality: 50,
  maxQuality: 92,
  hint: "문서 전체 기준",
};

/** 목표 모드에서 사진 한 장에 허용하는 최소 상한 */
export const GOAL_MIN_CAP = 12_000;
export const GOAL_MIN_BYTES = 100_000;
export const GOAL_MAX_BYTES = 200_000_000;

export function isProfileId(value: unknown): value is ProfileId {
  return value === "light" || value === "balanced" || value === "sharp";
}
