import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { cappedTotal, waterFillCap } from "../src/core/budget";
import { concatBytes } from "../src/core/bytes";
import { shrinkFile, edgeCapFor } from "../src/core/compress";
import { GOAL_PROFILE, PROFILES } from "../src/core/profiles";
import { buildDocInfo, parseDocInfo, replaceRecordExtension } from "../src/core/hwp";
import { findJpegOrientation, readImageDimensions, stripImageMetadata } from "../src/core/image";
import {
  formatMegabytes,
  parseGoalMegabytes,
  settingLabel,
  settingsFromSelectValue,
  defaultSettings,
} from "../src/core/settings";

function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function utf16Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), true);
  return out;
}

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  new DataView(out.buffer).setUint16(2, payload.length + 2, false);
  out.set(payload, 4);
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(asciiBytes(type), 4);
  out.set(data, 8);
  return out;
}

describe("목표 용량 예산 배분 (물 채우기)", () => {
  it("작은 사진은 그대로 두고 큰 사진에 상한을 적용해 예산을 꽉 채운다", () => {
    expect(waterFillCap([10, 20, 100], 60)).toBe(30);
    expect(cappedTotal([10, 20, 100], 30)).toBe(60);
    expect(waterFillCap([100, 100, 100], 150)).toBe(50);
  });

  it("예산이 이미 충분하면 가장 큰 사진 크기를 돌려주고, 예산이 없으면 0이다", () => {
    expect(waterFillCap([10, 20], 100)).toBe(20);
    expect(waterFillCap([10, 20], 0)).toBe(0);
    expect(waterFillCap([], 100)).toBe(0);
    expect(waterFillCap([50, 60], 100)).toBe(50);
  });
});

describe("압축 설정", () => {
  it("목표 용량 입력을 바이트로 바꾸고 범위를 검사한다", () => {
    expect(parseGoalMegabytes("5")).toEqual({ bytes: 5_000_000, megabytes: 5 });
    expect(parseGoalMegabytes("2.5")).toEqual({ bytes: 2_500_000, megabytes: 2.5 });
    expect(parseGoalMegabytes("0.05")).toBeNull();
    expect(parseGoalMegabytes("201")).toBeNull();
    expect(parseGoalMegabytes("abc")).toBeNull();
    expect(formatMegabytes(5_000_000)).toBe("5");
    expect(formatMegabytes(2_500_000)).toBe("2.5");
  });

  it("설정 이름과 작업 행 선택값 변환", () => {
    expect(settingLabel({ mode: "profile", profileId: "light" })).toBe("가볍게 · 300KB");
    expect(settingLabel({ mode: "profile", profileId: "balanced" })).toBe("균형 · 500KB");
    expect(settingLabel({ mode: "profile", profileId: "sharp" })).toBe("선명하게 · 1MB");
    expect(settingLabel({ mode: "target", targetBytes: 5_000_000 })).toBe("목표 5MB 이하");
    expect(defaultSettings()).toEqual({ mode: "target", targetBytes: 5_000_000 });
    expect(settingLabel(defaultSettings())).toBe("목표 5MB 이하");
    expect(settingsFromSelectValue("light", defaultSettings())).toEqual({ mode: "profile", profileId: "light" });
    expect(settingsFromSelectValue("target", defaultSettings())).toEqual({ mode: "target", targetBytes: 5_000_000 });
    expect(settingsFromSelectValue("target", { mode: "profile", profileId: "sharp" }, 20_000_000)).toEqual({
      mode: "target",
      targetBytes: 20_000_000,
    });
    expect(settingsFromSelectValue("sharp", { mode: "target", targetBytes: 10_000_000 })).toEqual({ mode: "profile", profileId: "sharp" });
    expect(settingsFromSelectValue("target", { mode: "target", targetBytes: 10_000_000 })).toEqual({ mode: "target", targetBytes: 10_000_000 });
  });
});

describe("HWPX 표시 크기(DPI) 힌트", () => {
  const bin = (displayInches?: number) => ({
    name: "BinData/image1.jpg",
    size: 1000,
    displayInches,
    read: async () => new Uint8Array(),
    write: async () => false,
  });

  it("표시 크기×DPI를 최소·최대 범위 안에서 적용하고, 표시 크기가 없으면 프로필 최대값을 쓴다", () => {
    const balanced = PROFILES.balanced;
    expect(edgeCapFor(bin(undefined), balanced)).toBe(1600);
    expect(edgeCapFor(bin(0.5), balanced)).toBe(balanced.minEdge); // 0.5×220=110 → 최소 800
    expect(edgeCapFor(bin(4), balanced)).toBe(880); // 4×220
    expect(edgeCapFor(bin(20), balanced)).toBe(1600); // 최대 1600
    expect(edgeCapFor(bin(4), GOAL_PROFILE)).toBe(800); // 목표 모드는 200DPI
    expect(edgeCapFor(bin(9.5), GOAL_PROFILE)).toBe(1900);
  });
});

describe("DocInfo 그림 확장자 길이 변경", () => {
  it("webp(4글자)를 png(3글자)로 바꿔도 레코드 크기와 다른 레코드를 유지한다", () => {
    const ext = utf16Bytes("webp");
    const payload = new Uint8Array(6 + ext.length);
    const pv = new DataView(payload.buffer);
    pv.setUint16(0, 0x21, true);
    pv.setUint16(2, 7, true);
    pv.setUint16(4, 4, true);
    payload.set(ext, 6);
    const other = Uint8Array.from([9, 8, 7, 6, 5]);
    const doc = buildDocInfo([
      { tagLevel: 18 | (1 << 10), payload },
      { tagLevel: 19, payload: other },
    ]);

    const parsed = parseDocInfo(doc);
    expect(parsed.records).toHaveLength(2);
    const ref = parsed.binData.get(7)!;
    expect(ref).toBeTruthy();

    const nextPayload = replaceRecordExtension(parsed.records[ref.recordIndex].payload, "png");
    expect(nextPayload.length).toBe(6 + 3 * 2);
    parsed.records[ref.recordIndex].payload = nextPayload;
    const rebuilt = buildDocInfo(parsed.records);
    const reparsed = parseDocInfo(rebuilt);
    expect(reparsed.records[1].payload).toEqual(other);
    const binPayload = reparsed.records[0].payload;
    const view = new DataView(binPayload.buffer, binPayload.byteOffset, binPayload.byteLength);
    expect(view.getUint16(2, true)).toBe(7);
    expect(view.getUint16(4, true)).toBe(3);
    const chars = Array.from({ length: 3 }, (_, i) => String.fromCharCode(view.getUint16(6 + i * 2, true))).join("");
    expect(chars).toBe("png");
    expect(rebuilt.length).toBeLessThan(doc.length);
  });

  it("0xFFF 이상으로 긴 레코드는 확장 크기 필드로 다시 기록한다", () => {
    const big = new Uint8Array(5000);
    big.fill(0x5a);
    const doc = buildDocInfo([{ tagLevel: 99 | (2 << 10), payload: big }]);
    expect(new DataView(doc.buffer).getUint32(0, true) >>> 20).toBe(0xfff);
    const parsed = parseDocInfo(doc);
    expect(parsed.records[0].payload.length).toBe(5000);
    expect(parsed.records[0].tagLevel).toBe(99 | (2 << 10));
  });
});

describe("무손실 메타데이터 정리", () => {
  it("JPEG에서 EXIF·코멘트를 덜어내되 방향 값은 최소 EXIF로 남긴다", () => {
    const app0 = segment(0xe0, asciiBytes("JFIF\0" + "\x01\x01\x00\x00\x01\x00\x01\x00\x00"));
    const tiff = new Uint8Array(26);
    const tv = new DataView(tiff.buffer);
    tiff.set([0x4d, 0x4d], 0);
    tv.setUint16(2, 42, false);
    tv.setUint32(4, 8, false);
    tv.setUint16(8, 1, false);
    tv.setUint16(10, 0x0112, false);
    tv.setUint16(12, 3, false);
    tv.setUint32(14, 1, false);
    tv.setUint16(18, 6, false);
    const exif = segment(0xe1, concatBytes([asciiBytes("Exif\0\0"), tiff]));
    const comment = segment(0xfe, asciiBytes("이 글자는 메타데이터라서 지워져야 합니다"));
    const dqt = segment(0xdb, Uint8Array.from([1, 2, 3, 4]));
    const sos = segment(0xda, Uint8Array.from([1, 2]));
    const scan = Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]);
    const jpeg = concatBytes([Uint8Array.from([0xff, 0xd8]), app0, exif, comment, dqt, sos, scan, Uint8Array.from([0xff, 0xd9])]);
    expect(findJpegOrientation(jpeg)?.value).toBe(6);

    const stripped = stripImageMetadata(jpeg, "jpeg")!;
    expect(stripped).toBeTruthy();
    expect(stripped.length).toBeLessThan(jpeg.length);
    expect(findJpegOrientation(stripped)?.value).toBe(6);
    // 픽셀 데이터 구간(SOS 이후)은 그대로다.
    const suffix = concatBytes([sos, scan, Uint8Array.from([0xff, 0xd9])]);
    expect(Array.from(stripped.subarray(stripped.length - suffix.length))).toEqual(Array.from(suffix));
    expect(stripImageMetadata(stripped, "jpeg")).toBeNull();
  });

  it("PNG에서 텍스트 청크를 지우고 IHDR·IDAT·IEND는 유지한다", () => {
    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, 7, false);
    iv.setUint32(4, 5, false);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = concatBytes([
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("tEXt", asciiBytes("Comment\0hello")),
      pngChunk("IDAT", Uint8Array.from([1, 2, 3, 4, 5])),
      pngChunk("IEND", new Uint8Array()),
    ]);
    const stripped = stripImageMetadata(png, "png")!;
    expect(stripped.length).toBeLessThan(png.length);
    expect(readImageDimensions(stripped, "png")).toEqual({ width: 7, height: 5 });
    expect(stripImageMetadata(stripped, "png")).toBeNull();
  });
});

describe("목표 용량 모드의 초기 판단", () => {
  const smallHwpx = new Uint8Array(readFileSync(resolve(__dirname, "fixtures", "test-image.hwpx")));

  it("이미 목표 이하인 파일은 건드리지 않고 달성 사실을 알려 준다", async () => {
    const result = await shrinkFile(new File([smallHwpx as unknown as BlobPart], "test-image.hwpx"), {
      mode: "target",
      targetBytes: 5_000_000,
    });
    expect(result.changed).toBe(false);
    expect(result.goal?.met).toBe(true);
    expect(result.note).toContain("이미 목표 용량");
    expect(result.settings).toEqual({ mode: "target", targetBytes: 5_000_000 });
  });

  it("목표 용량 범위를 벗어나면 거절한다", async () => {
    await expect(
      shrinkFile(new File([smallHwpx as unknown as BlobPart], "test-image.hwpx"), { mode: "target", targetBytes: 1000 }),
    ).rejects.toThrow(/목표 용량/);
  });
});
