import { GOAL_MAX_BYTES, GOAL_MIN_BYTES, isProfileId, PROFILES, type ProfileId } from "./profiles";

export type CompressionSettings =
  | { mode: "profile"; profileId: ProfileId }
  | { mode: "target"; targetBytes: number };

/** 기본 압축 설정: 문서 전체 목표 용량 5MB 이하 */
export const DEFAULT_TARGET_BYTES = 5_000_000;

export function defaultSettings(): CompressionSettings {
  return { mode: "target", targetBytes: DEFAULT_TARGET_BYTES };
}

export function isTargetSettings(settings: CompressionSettings): settings is { mode: "target"; targetBytes: number } {
  return settings.mode === "target";
}

/** 목표 용량을 0.1MB 단위의 숫자로 나타낸다. (5,000,000 → 5) */
export function bytesToMegabytes(bytes: number): number {
  return Math.round((bytes / 1_000_000) * 10) / 10;
}

/** "5" 또는 "2.5" 같은 MB 입력을 바이트로 바꾼다. 범위를 벗어나면 null. */
export function parseGoalMegabytes(value: string | number): { bytes: number; megabytes: number } | null {
  const raw = typeof value === "number" ? String(value) : value.replace(",", ".").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const mb = Number(raw);
  if (!Number.isFinite(mb)) return null;
  const bytes = Math.round(mb * 1_000_000);
  if (bytes < GOAL_MIN_BYTES || bytes > GOAL_MAX_BYTES) return null;
  return { bytes, megabytes: Math.round(mb * 10) / 10 };
}

export function formatMegabytes(bytes: number): string {
  const mb = bytesToMegabytes(bytes);
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

export function settingLabel(settings: CompressionSettings): string {
  if (settings.mode === "target") return `목표 ${formatMegabytes(settings.targetBytes)}MB 이하`;
  return `${PROFILES[settings.profileId].name} · ${PROFILES[settings.profileId].targetLabel}`;
}

export function settingEqual(a: CompressionSettings, b: CompressionSettings): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "profile" && b.mode === "profile") return a.profileId === b.profileId;
  if (a.mode === "target" && b.mode === "target") return a.targetBytes === b.targetBytes;
  return false;
}

/**
 * 작업 행의 설정 선택 상자에서 고른 값을 새 설정으로 바꾼다.
 * "target"을 고르면 현재 작업의 목표 용량을 유지하고, 없으면 fallback 목표(기본 5MB)를 쓴다.
 */
export function settingsFromSelectValue(
  value: string,
  previous: CompressionSettings,
  fallbackTargetBytes = DEFAULT_TARGET_BYTES,
): CompressionSettings {
  if (value === "target") {
    return { mode: "target", targetBytes: previous.mode === "target" ? previous.targetBytes : fallbackTargetBytes };
  }
  if (isProfileId(value)) return { mode: "profile", profileId: value };
  return previous;
}

export function settingSelectValue(settings: CompressionSettings): string {
  return settings.mode === "target" ? "target" : settings.profileId;
}
