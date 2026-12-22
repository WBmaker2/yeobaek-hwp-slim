import { describe, expect, it } from "vitest";
import { findJpegOrientation, isAnimatedImage } from "../src/core/image";

/** EXIF APP1에 방향 값을 하나 넣은 아주 작은 JPEG 조각 */
function jpegWithOrientation(value: number, littleEndian: boolean): Uint8Array {
  const tiff = new Uint8Array(26);
  const view = new DataView(tiff.buffer);
  tiff.set(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d], 0);
  view.setUint16(2, 42, littleEndian);
  view.setUint32(4, 8, littleEndian);
  view.setUint16(8, 1, littleEndian);
  view.setUint16(10, 0x0112, littleEndian);
  view.setUint16(12, 3, littleEndian);
  view.setUint32(14, 1, littleEndian);
  view.setUint16(18, value, littleEndian);
  view.setUint32(22, 0, littleEndian);

  const segment = new Uint8Array(4 + 6 + tiff.length);
  segment.set([0xff, 0xe1, 0x00, 0x22], 0);
  segment.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  segment.set(tiff, 10);
  return Uint8Array.from([0xff, 0xd8, ...segment, 0xff, 0xda, 0xff, 0xd9]);
}

describe("JPEG 방향(EXIF) 읽기", () => {
  it("리틀 엔디언과 빅 엔디언 EXIF에서 방향 값을 찾는다", () => {
    for (const little of [true, false]) {
      const bytes = jpegWithOrientation(6, little);
      const spot = findJpegOrientation(bytes);
      expect(spot).not.toBeNull();
      expect(spot!.value).toBe(6);
      expect(spot!.littleEndian).toBe(little);
      // 방향 값을 1로 바꾸면 다시 읽었을 때 1이 된다. (원본 픽셀을 회전하지 않고 다루기 위한 준비)
      new DataView(bytes.buffer).setUint16(spot!.offset, 1, little);
      expect(findJpegOrientation(bytes)!.value).toBe(1);
    }
  });

  it("EXIF가 없는 JPEG는 null이다", () => {
    expect(findJpegOrientation(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]))).toBeNull();
  });
});

describe("움직이는 그림 감지", () => {
  it("정지 GIF는 움직이지 않는 것으로 본다", () => {
    // GIF89a, 1x1, 전역 색상표 없음, 이미지 1개, 끝
    const gif = Uint8Array.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
      0x01, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00, 0x3b,
    ]);
    expect(isAnimatedImage(gif, "gif")).toBe(false);
  });
});
