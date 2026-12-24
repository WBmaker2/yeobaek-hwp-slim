/**
 * 여백 코어 엔진 공개 API.
 * 브라우저 앱은 물론, Node CLI나 다른 도구에서 같은 HWP/HWPX 컨테이너 엔진을 재사용할 수 있다.
 * 브라우저 밖에서 쓰려면 ShrinkOptions.imageOps에 sharp 등으로 만든 ImageOperations를 넘긴다.
 */
export { shrinkFile } from "./compress";
export type { ShrinkOptions } from "./compress";
export { openHangul } from "./hangul";
export { openHwp } from "./hwp";
export { openHwpx } from "./hwpx";
export { UserError } from "./errors";
export type { ImageOperations } from "./image-ops";
export {
  PROFILES,
  PROFILE_ORDER,
  DEFAULT_PROFILE,
  GOAL_PROFILE,
  GOAL_MIN_CAP,
  GOAL_MIN_BYTES,
  GOAL_MAX_BYTES,
  isProfileId,
} from "./profiles";
export type { ProfileId, CompressionProfile } from "./profiles";
export {
  DEFAULT_TARGET_BYTES,
  defaultSettings,
  formatMegabytes,
  bytesToMegabytes,
  parseGoalMegabytes,
  settingLabel,
  settingSelectValue,
  settingsFromSelectValue,
  settingEqual,
} from "./settings";
export type { CompressionSettings } from "./settings";
export type {
  ShrinkResult,
  ShrinkStats,
  GoalOutcome,
  ImageRecord,
  ImageRecordStatus,
  ImageCategory,
  ImageKind,
  OutputImageKind,
  ContainerFormat,
  ProgressUpdate,
} from "./types";
export { waterFillCap, cappedTotal } from "./budget";
