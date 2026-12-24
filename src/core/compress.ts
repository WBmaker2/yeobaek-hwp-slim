import { waterFillCap } from "./budget";
import { baseName, splitExtension } from "./bytes";
import type { DocBin, HangulDoc } from "./doc";
import { UserError } from "./errors";
import { openHangul } from "./hangul";
import * as browserImage from "./image";
import { isAbortError, type PhotoProcessResult } from "./image";
import type { ImageOperations } from "./image-ops";
import {
  GOAL_MAX_BYTES,
  GOAL_MIN_BYTES,
  GOAL_MIN_CAP,
  GOAL_PROFILE,
  PROFILES,
  type CompressionProfile,
} from "./profiles";
import { formatMegabytes, type CompressionSettings } from "./settings";
import { PHOTO_EXTENSION, sniffImageKind } from "./sniff";
import type { GoalOutcome, ImageKind, ImageRecord, ProgressUpdate, ShrinkResult, ShrinkStats } from "./types";

const MAX_FILE_BYTES = 200 * 1000 * 1000;
const UPLOAD_HINT_BYTES = 5 * 1000 * 1000;
const TARGET_MARGIN = 512;
const GOAL_RESERVE = 2048;
const MAX_PREVIEW_IMAGES = 24;
const TINY_IMAGE_BYTES = 4096;

export interface ShrinkOptions {
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
  /** 앞쪽 사진들의 전/후 미리보기를 만들지 (기본 true) */
  previews?: boolean;
  /** 그림 연산 구현을 바꿔 끼운다. 기본은 브라우저 Canvas 구현. */
  imageOps?: ImageOperations;
}

const BROWSER_IMAGE_OPS: ImageOperations = {
  isAnimatedImage: browserImage.isAnimatedImage,
  readImageDimensions: browserImage.readImageDimensions,
  stripImageMetadata: browserImage.stripImageMetadata,
  processPhoto: browserImage.processPhoto,
  makePhotoPreview: browserImage.makePhotoPreview,
};

interface WorkItem {
  bin: DocBin;
  record: ImageRecord;
  /** 현재 사용 중인 그림 바이트(무손실 정리를 했으면 그 결과) */
  source: Uint8Array;
  kind: ImageKind;
  /** 무손실 정리 뒤, 손실 압축을 시작하기 전의 저장 크기 */
  storedBeforeLossy: number;
  losslessApplied: boolean;
  losslessSaved: number;
  writtenLossy: boolean;
  /** 목표 모드에서 손실 압축이 필요 없는 것으로 확정됐는지 */
  done: boolean;
  /** 화질 되돌리기에서 더 이상 커지지 않는 것으로 확인됐는지 */
  upgradeExhausted?: boolean;
}

function abortError(): Error {
  const error = new Error("작업이 취소되었습니다.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function emptyStats(): ShrinkStats {
  return { candidates: 0, optimized: 0, lossless: 0, unchanged: 0, animated: 0, unsupported: 0, otherAssets: 0 };
}

function mbLabel(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)}MB`;
}

function peakLabel(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(2)}MB`;
}

/** HWPX 표시 크기(인치)와 DPI로 최대 긴 변을 정한다. 표시 크기를 모르면 프로필 최대값. */
export function edgeCapFor(bin: DocBin, profile: CompressionProfile): number {
  if (bin.displayInches && bin.displayInches > 0) {
    const byDpi = Math.ceil(bin.displayInches * profile.targetDpi);
    return Math.min(profile.maxEdge, Math.max(profile.minEdge, byDpi));
  }
  return profile.maxEdge;
}

function baseWarnings(stats: ShrinkStats): string[] {
  const warnings: string[] = [];
  if (stats.animated > 0) warnings.push(`움직이는 그림 ${stats.animated}개는 원본 그대로 두었어요.`);
  if (stats.unsupported > 0) warnings.push(`TIFF 사진 ${stats.unsupported}개는 브라우저에서 다룰 수 없어 그대로 두었어요.`);
  if (stats.unchanged > 0) warnings.push(`더 작아지지 않거나 읽지 못한 사진 ${stats.unchanged}개는 원본 그대로 두었어요.`);
  if (stats.otherAssets > 0) warnings.push(`사진이 아닌 큰 개체 ${stats.otherAssets}개는 건드리지 않았어요.`);
  return warnings;
}

function goalWarning(goal: GoalOutcome | undefined): string[] {
  if (!goal || goal.met) return [];
  const base = `목표 ${formatMegabytes(goal.targetBytes)}MB 이하에 맞추지 못했어요.`;
  return [goal.reason ? `${base} ${goal.reason}` : base];
}

/**
 * 한글 파일 하나를 줄인다. 파일은 이 함수 밖으로 나가지 않으며, 원본 File 객체는 바뀌지 않는다.
 * - profile: 사진 한 장이 목표(300KB/500KB/1MB)를 넘지 않도록 한다.
 * - target: 문서 전체가 목표 바이트 이하가 되도록 사진 예산을 자동 배분한다.
 * 새 파일이 원본보다 작아졌을 때만 blob을 돌려주고, 아니면 changed=false와 이유를 돌려준다.
 */
export async function shrinkFile(
  file: File,
  settings: CompressionSettings,
  options: ShrinkOptions = {},
): Promise<ShrinkResult> {
  const { signal, onProgress = () => {} } = options;
  const wantPreviews = options.previews !== false;
  const ops = options.imageOps ?? BROWSER_IMAGE_OPS;

  if (!/\.hwpx?$/i.test(file.name)) {
    throw new UserError("HWP·HWPX 파일만 넣을 수 있어요.");
  }
  if (file.size === 0) throw new UserError("비어 있는 파일이에요.");
  if (file.size > MAX_FILE_BYTES) {
    throw new UserError("200MB가 넘는 파일은 이 브라우저 도구에서 처리하기 어려워요.");
  }
  if (settings.mode === "target" && (settings.targetBytes < GOAL_MIN_BYTES || settings.targetBytes > GOAL_MAX_BYTES)) {
    throw new UserError("목표 용량은 0.1MB에서 200MB 사이로 정해 주세요.");
  }

  const targetBytes = settings.mode === "target" ? settings.targetBytes : null;
  const profile = settings.mode === "target" ? GOAL_PROFILE : PROFILES[settings.profileId] ?? PROFILES.balanced;
  const profileIdOut = settings.mode === "target" ? "target" : profile.id;
  const before = file.size;
  const stats = emptyStats();
  const records: ImageRecord[] = [];
  let doc: HangulDoc;

  onProgress({ phase: "analyzing", message: "파일 구조를 읽는 중" });
  const bytes = new Uint8Array(await file.arrayBuffer());
  throwIfAborted(signal);
  doc = await openHangul(bytes);
  throwIfAborted(signal);

  const initialBinSum = doc.bins.reduce((sum, bin) => sum + bin.size, 0);
  const overhead = Math.max(0, before - initialBinSum);
  const nonPhotoBins = doc.bins.filter((bin) => !PHOTO_EXTENSION.test(bin.name));
  const otherAssetThreshold = targetBytes !== null ? 30_000 : profile.targetBytes;
  stats.otherAssets = nonPhotoBins.filter((bin) => bin.size > otherAssetThreshold).length;

  const snapshotRecords = (): ImageRecord[] => records.map((record) => ({ ...record }));

  const makeUnchanged = (
    note: string,
    extra: { goal?: GoalOutcome; warnings?: string[]; hadCandidates?: boolean } = {},
  ): ShrinkResult => ({
    format: doc.format,
    changed: false,
    blob: null,
    name: file.name,
    before,
    after: before,
    saved: 0,
    percent: 0,
    profileId: profileIdOut,
    settings,
    goal: extra.goal,
    stats: { ...stats },
    hadCandidates: extra.hadCandidates ?? false,
    warnings: extra.warnings ?? [],
    note,
    records: snapshotRecords(),
  });

  // 목표 모드인데 파일이 이미 목표 이하이면 아무것도 건드리지 않는다.
  if (targetBytes !== null && before <= targetBytes) {
    const goal: GoalOutcome = { targetBytes, met: true, gap: 0 };
    return makeUnchanged(`이미 목표 용량(${formatMegabytes(targetBytes)}MB) 이하예요.`, { goal });
  }

  onProgress({ phase: "analyzing", message: "사진 정보를 살펴보는 중" });

  const photoBins = doc.bins.filter((bin) => PHOTO_EXTENSION.test(bin.name));
  const candidates = photoBins.filter((bin) => (targetBytes !== null ? bin.size > TINY_IMAGE_BYTES : bin.size > profile.targetBytes));
  const workItems: WorkItem[] = [];
  let previewsUsed = 0;

  const attachLosslessPreview = async (item: WorkItem): Promise<void> => {
    if (!wantPreviews || previewsUsed >= MAX_PREVIEW_IMAGES) return;
    if (item.record.previewBefore) return;
    try {
      const preview = await ops.makePhotoPreview(item.source, item.kind, signal);
      if (preview) {
        item.record.previewBefore = preview;
        previewsUsed++;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
    }
  };

  const applyResultMeta = (item: WorkItem, outcome: PhotoProcessResult): void => {
    const { record } = item;
    record.category = outcome.category;
    if (outcome.sourceWidth) record.widthBefore = outcome.sourceWidth;
    if (outcome.sourceHeight) record.heightBefore = outcome.sourceHeight;
    if (outcome.previewBefore) record.previewBefore = outcome.previewBefore;
    if (outcome.previewAfter) record.previewAfter = outcome.previewAfter;
  };

  const finalizeAsKept = (item: WorkItem, reason: string, statusOverride?: "failed" | "unchanged"): void => {
    const { record, bin } = item;
    if (item.losslessApplied) {
      record.status = "lossless";
      record.lossyApplied = false;
      record.reason = reason && reason !== "메타데이터만 정리했어요." ? `메타데이터만 정리했어요. ${reason}` : "메타데이터만 정리했어요.";
      record.storedAfter = bin.size;
      stats.lossless++;
    } else {
      record.status = statusOverride ?? "unchanged";
      record.reason = reason;
      record.storedAfter = bin.size;
      stats.unchanged++;
    }
  };

  /** 손실 압축 1차 결과를 실제로 반영하고 통계를 갱신한다. */
  const finishFirstLossy = async (item: WorkItem, outcome: PhotoProcessResult | null, attemptedPreviews: boolean): Promise<void> => {
    const { bin, record } = item;
    const hadPreview = Boolean(record.previewBefore || record.previewAfter);
    if (outcome) applyResultMeta(item, outcome);
    if (attemptedPreviews && !hadPreview && (record.previewBefore || record.previewAfter)) previewsUsed++;

    let wrote = false;
    if (outcome?.status === "optimized" && outcome.data && outcome.outputKind) {
      try {
        wrote = await bin.write(outcome.data, outcome.outputKind);
      } catch (error) {
        if (isAbortError(error)) throw error;
        wrote = false;
      }
    }

    if (wrote && outcome?.data && outcome.outputKind) {
      item.writtenLossy = true;
      record.status = "optimized";
      record.reason = undefined;
      record.lossyApplied = true;
      record.storedAfter = bin.size;
      record.encodedAfter = outcome.data.length;
      record.widthAfter = outcome.width;
      record.heightAfter = outcome.height;
      record.kindBefore = item.kind;
      record.kindAfter = outcome.outputKind;
      record.transparent = outcome.method === "png-transparent";
      record.losslessSaved = item.losslessSaved || undefined;
      stats.optimized++;
      return;
    }

    const reason = outcome?.reason ?? "압축해도 파일 크기가 더 줄지 않아요.";
    if (outcome?.status === "failed") {
      finalizeAsKept(item, reason, "failed");
    } else {
      finalizeAsKept(item, reason);
    }
  };

  /* ───── 1단계: 사진을 살펴보고, 손실 없이 정리할 수 있는 메타데이터를 먼저 덜어낸다 ───── */
  for (let i = 0; i < candidates.length; i++) {
    const bin = candidates[i];
    throwIfAborted(signal);
    const storedBefore = bin.size;
    const record: ImageRecord = {
      name: bin.name,
      status: "unchanged",
      category: "unknown",
      storedBefore,
      storedAfter: storedBefore,
      displayInches: bin.displayInches,
    };
    records.push(record);

    onProgress({
      phase: "analyzing",
      current: i + 1,
      total: candidates.length,
      itemName: baseName(bin.name),
      message: `사진 정보를 살펴보는 중 (${i + 1}/${candidates.length})`,
    });

    let source: Uint8Array;
    try {
      source = await bin.read();
    } catch (error) {
      if (isAbortError(error)) throw error;
      record.status = "failed";
      record.reason = "그림 데이터를 읽지 못했어요.";
      stats.unchanged++;
      continue;
    }
    const kind = sniffImageKind(source);
    record.encodedBefore = source.length;
    record.encodedAfter = source.length;
    record.kindBefore = kind ?? undefined;
    if (kind) {
      const dims = ops.readImageDimensions(source, kind);
      if (dims) {
        record.widthBefore = dims.width;
        record.heightBefore = dims.height;
        record.widthAfter = dims.width;
        record.heightAfter = dims.height;
      }
    }
    if (!kind) {
      record.status = "failed";
      record.reason = "그림 형식을 알아보지 못했어요.";
      stats.unchanged++;
      continue;
    }
    if (kind === "tiff") {
      record.status = "unsupported";
      record.reason = "TIFF는 브라우저에서 다룰 수 없어 원본을 두었어요.";
      stats.unsupported++;
      continue;
    }
    if (ops.isAnimatedImage(source, kind)) {
      record.status = "animated";
      record.reason = "움직이는 그림이라 원본을 두었어요.";
      stats.animated++;
      continue;
    }

    let currentSource = source;
    let losslessApplied = false;
    let losslessSaved = 0;
    try {
      const stripped = ops.stripImageMetadata(source, kind);
      if (stripped) {
        const wrote = await bin.write(stripped, kind === "png" ? "png" : "jpeg");
        if (wrote) {
          losslessApplied = true;
          losslessSaved = storedBefore - bin.size;
          currentSource = stripped;
          record.storedAfter = bin.size;
          record.encodedAfter = stripped.length;
          record.losslessSaved = losslessSaved;
        }
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
    }
    throwIfAborted(signal);

    const item: WorkItem = {
      bin,
      record,
      source: currentSource,
      kind,
      storedBeforeLossy: bin.size,
      losslessApplied,
      losslessSaved,
      writtenLossy: false,
      done: false,
    };
    workItems.push(item);

    // 프로필 모드에서는 무손실 정리만으로 목표 아래로 내려오면 손실 압축을 하지 않는다.
    if (targetBytes === null && bin.size <= profile.targetBytes) {
      item.done = true;
      record.status = "lossless";
      record.lossyApplied = false;
      record.reason = "메타데이터만 정리했어요.";
      stats.lossless++;
    }
  }
  stats.candidates = records.length;
  throwIfAborted(signal);

  let goal: GoalOutcome | undefined;
  let fixedCostForGoal = overhead;
  let compressibleCountForGoal = workItems.length;

  /* ───── 2단계: 프로필 모드 ───── */
  if (targetBytes === null) {
    const lossyItems = workItems.filter((item) => !item.done);
    for (let i = 0; i < lossyItems.length; i++) {
      throwIfAborted(signal);
      const item = lossyItems[i];
      const { bin, record } = item;
      onProgress({
        phase: "optimizing",
        current: i + 1,
        total: lossyItems.length,
        itemName: baseName(bin.name),
        message: `사진 ${i + 1} / ${lossyItems.length} 다시 압축 중`,
      });
      const limit = Math.min(profile.targetBytes, bin.size - TARGET_MARGIN);
      if (limit < 4096) {
        finalizeAsKept(item, "이미 충분히 작아 원본을 두었어요.");
        continue;
      }
      const edgeCap = edgeCapFor(bin, profile);
      record.maxEdge = edgeCap;
      const attemptedPreviews = wantPreviews && previewsUsed < MAX_PREVIEW_IMAGES;
      let outcome: PhotoProcessResult | null = null;
      try {
        outcome = await ops.processPhoto(item.source, item.kind, {
          profile,
          limitBytes: limit,
          edgeCap,
          generatePreviews: attemptedPreviews,
          signal,
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        outcome = null;
      }
      await finishFirstLossy(item, outcome, attemptedPreviews);
    }
  } else {
    /* ───── 2단계: 목표 용량 모드 ───── */
    if (workItems.length === 0) {
      goal = {
        targetBytes,
        met: false,
        gap: before - targetBytes,
        reason: nonPhotoBins.some((bin) => bin.size > 0) ? "줄일 수 있는 사진이 없고, 사진이 아닌 개체가 용량을 차지해요." : "줄일 수 있는 사진이 없어요.",
      };
      return makeUnchanged("목표 용량에 맞출 수 있는 사진이 없어요.", {
        goal,
        warnings: [...goalWarning(goal), ...baseWarnings(stats)],
        hadCandidates: candidates.length > 0,
      });
    }

    const workSet = new Set(workItems.map((item) => item.bin));
    let fixedSizes = 0;
    for (const bin of doc.bins) {
      if (!workSet.has(bin)) fixedSizes += bin.size;
    }
    const fixedCost = overhead + fixedSizes;
    fixedCostForGoal = fixedCost;
    const compressibleSizes = workItems.map((item) => item.bin.size);
    const compressibleCount = workItems.length;
    compressibleCountForGoal = compressibleCount;
    const currentEstimate = fixedCost + compressibleSizes.reduce((sum, size) => sum + size, 0);

    if (currentEstimate <= targetBytes) {
      // 무손실 정리만으로 목표를 맞춘 경우
      for (const item of workItems) {
        if (item.losslessApplied) {
          item.done = true;
          item.record.status = "lossless";
          item.record.reason = "메타데이터만 정리했어요.";
          item.record.lossyApplied = false;
          stats.lossless++;
        } else {
          item.done = true;
          item.record.status = "unchanged";
          item.record.reason = "다른 사진의 메타데이터 정리만으로 목표를 맞춰 원본을 두었어요.";
        }
      }
    } else {
      const available = targetBytes - GOAL_RESERVE - fixedCost;
      const capWorst = waterFillCap(compressibleSizes, available);
      const largest = Math.max(...compressibleSizes);
      // 사진이 아닌 개체와 구조만으로 이미 목표를 넘으면, 사진을 최소 품질까지 망가뜨려도 소용없다.
      // 이때는 균형 잡힌 품질(균형 프로필 상한)로 줄이고 목표 미달 이유를 정확히 알린다.
      const fixedExceedsTarget = fixedCost > targetBytes;
      const cap = fixedExceedsTarget
        ? Math.min(PROFILES.balanced.targetBytes, largest)
        : Math.max(GOAL_MIN_CAP, Math.min(capWorst - TARGET_MARGIN, largest));
      goal = {
        targetBytes,
        met: false,
        gap: currentEstimate - targetBytes,
        reason: fixedExceedsTarget ? `사진이 아닌 개체와 문서 구조가 이미 ${peakLabel(fixedCost)}라 목표에 닿지 못했어요.` : undefined,
        capBytes: cap,
      };

      // 1차: 모든 압축 가능 사진을 cap 이하로 맞춘다.
      for (let i = 0; i < workItems.length; i++) {
        throwIfAborted(signal);
        const item = workItems[i];
        const { bin, record } = item;
        onProgress({
          phase: "optimizing",
          current: i + 1,
          total: workItems.length,
          itemName: baseName(bin.name),
          message: `목표에 맞춰 사진 ${i + 1} / ${workItems.length} 다시 압축 중`,
        });
        const limit = Math.min(cap, bin.size - TARGET_MARGIN);
        if (limit < 4096) {
          finalizeAsKept(item, "이미 충분히 작아 원본을 두었어요.");
          continue;
        }
        const edgeCap = edgeCapFor(bin, GOAL_PROFILE);
        record.maxEdge = edgeCap;
        const attemptedPreviews = wantPreviews && previewsUsed < MAX_PREVIEW_IMAGES;
        let outcome: PhotoProcessResult | null = null;
        try {
          outcome = await ops.processPhoto(item.source, item.kind, {
            profile: GOAL_PROFILE,
            limitBytes: limit,
            edgeCap,
            generatePreviews: attemptedPreviews,
            signal,
          });
        } catch (error) {
          if (isAbortError(error)) throw error;
          outcome = null;
        }
        await finishFirstLossy(item, outcome, attemptedPreviews);
      }

      // 2차: 남는 예산이 있으면 압축한 사진들의 화질을 조금씩 되돌려 목표 안에서 품질을 높인다.
      // 팔레트 PNG처럼 이미 최고 품질에 도달한 사진은 제외하고, 남은 사진끼리 예산을 다시 나눈다.
      for (let round = 0; round < 6; round++) {
        throwIfAborted(signal);
        const currentTotal = overhead + doc.bins.reduce((sum, bin) => sum + bin.size, 0);
        const leftover = targetBytes - currentTotal;
        const upgradable = workItems.filter(
          (item) =>
            item.writtenLossy &&
            !item.upgradeExhausted &&
            item.record.status === "optimized" &&
            item.storedBeforeLossy - TARGET_MARGIN > item.bin.size + 800,
        );
        if (upgradable.length === 0) break;
        const share = Math.floor(leftover / upgradable.length) - 1024;
        if (leftover < Math.max(16_000, targetBytes * 0.02) || share < 1500) break;

        let grewAny = false;
        for (let i = 0; i < upgradable.length; i++) {
          throwIfAborted(signal);
          const item = upgradable[i];
          const { bin, record } = item;
          const maxLimit = item.storedBeforeLossy - TARGET_MARGIN;
          const newLimit = Math.min(maxLimit, bin.size + share);
          if (newLimit <= bin.size + 600) {
            item.upgradeExhausted = true;
            continue;
          }

          onProgress({
            phase: "upgrading",
            current: i + 1,
            total: upgradable.length,
            itemName: baseName(bin.name),
            message: `남은 용량으로 화질을 높이는 중 (${i + 1}/${upgradable.length})`,
          });
          const edgeCap = edgeCapFor(bin, GOAL_PROFILE);
          let outcome: PhotoProcessResult | null = null;
          try {
            outcome = await ops.processPhoto(item.source, item.kind, {
              profile: GOAL_PROFILE,
              limitBytes: newLimit,
              edgeCap,
              generatePreviews: false,
              signal,
            });
          } catch (error) {
            if (isAbortError(error)) throw error;
            outcome = null;
          }
          if (outcome?.status !== "optimized" || !outcome.data || !outcome.outputKind) {
            item.upgradeExhausted = true;
            continue;
          }
          const sizeBefore = bin.size;
          let wrote = false;
          try {
            wrote = await bin.write(outcome.data, outcome.outputKind, true);
          } catch (error) {
            if (isAbortError(error)) throw error;
            wrote = false;
          }
          if (!wrote || bin.size <= sizeBefore + 100) {
            item.upgradeExhausted = true;
            continue;
          }
          grewAny = true;
          record.storedAfter = bin.size;
          record.encodedAfter = outcome.data.length;
          record.widthAfter = outcome.width;
          record.heightAfter = outcome.height;
          record.kindAfter = outcome.outputKind;
          record.transparent = outcome.method === "png-transparent";
          record.category = outcome.category;
          record.maxEdge = edgeCap;
        }
        if (!grewAny) break;
      }
    }
  }
  throwIfAborted(signal);

  // 무손실 정리만 한 사진에도 진단용 미리보기를 붙인다.
  for (const item of workItems) {
    if (item.record.status === "lossless" && !item.record.previewBefore) await attachLosslessPreview(item);
  }
  throwIfAborted(signal);

  // 목표 모드에서 목표를 이루지 못한 채 손실 압축도 하지 않은 경우
  const changedAny = stats.optimized > 0 || stats.lossless > 0;
  if (!changedAny) {
    if (targetBytes !== null) {
      if (!goal) {
        goal = {
          targetBytes,
          met: false,
          gap: before - targetBytes,
          reason: "사진을 더 줄이지 못했어요.",
        };
      }
      return makeUnchanged("줄일 수 있는 사진이 없었어요.", {
        goal,
        warnings: [...goalWarning(goal), ...baseWarnings(stats)],
        hadCandidates: records.length > 0,
      });
    }
    if (candidates.length === 0) {
      return makeUnchanged("목표 용량을 넘는 사진이 없어요.", {
        warnings: baseWarnings(stats),
        hadCandidates: false,
      });
    }
    return makeUnchanged("압축해서 더 작아지는 사진이 없었어요.", {
      warnings: baseWarnings(stats),
      hadCandidates: records.length > 0,
    });
  }

  onProgress({ phase: "saving", message: "새 파일을 만드는 중" });
  throwIfAborted(signal);
  const blob = await doc.save();
  throwIfAborted(signal);
  const after = blob.size;

  if (after >= before) {
    return makeUnchanged("결과가 원본보다 작아지지 않아 저장하지 않았어요.", {
      warnings: baseWarnings(stats),
      goal: targetBytes !== null ? { targetBytes, met: false, gap: after - targetBytes, reason: "결과가 원본보다 작아지지 않았어요." } : undefined,
      hadCandidates: records.length > 0,
    });
  }

  const warnings: string[] = [];

  if (targetBytes !== null) {
    const met = after <= targetBytes;
    let reason: string | undefined;
    if (!met) {
      if (compressibleCountForGoal === 0) {
        reason = "줄일 수 있는 사진이 없어요.";
      } else if (fixedCostForGoal > targetBytes) {
        reason = `사진이 아닌 개체와 문서 구조가 이미 ${peakLabel(fixedCostForGoal)}라 목표에 닿지 못했어요.`;
      } else {
        reason = `사진을 최소 품질까지 줄였지만 목표에 ${mbLabel(after - targetBytes)}가 부족해요.`;
      }
    }
    goal = {
      targetBytes,
      met,
      gap: met ? 0 : after - targetBytes,
      reason,
      capBytes: goal?.capBytes,
    };
    if (!met) warnings.push(...goalWarning(goal));
  }

  warnings.push(...baseWarnings(stats));
  if (targetBytes === null && after > UPLOAD_HINT_BYTES) {
    warnings.push("결과가 아직 5MB보다 커요. 사진이 많다면 ‘목표 용량에 맞추기’로 문서 전체 목표(예: 20MB)를 정해 더 줄여 보세요.");
  }

  const [stem] = splitExtension(file.name);
  const extension = doc.format === "hwpx" ? ".hwpx" : ".hwp";
  const percent = (1 - after / before) * 100;

  return {
    format: doc.format,
    changed: true,
    blob,
    name: `${stem}_가볍게${extension}`,
    before,
    after,
    saved: before - after,
    percent,
    profileId: profileIdOut,
    settings,
    goal,
    stats: { ...stats },
    hadCandidates: records.length > 0,
    warnings,
    note: "",
    records: snapshotRecords(),
  };
}
