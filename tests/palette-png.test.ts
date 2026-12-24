import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { quantizeToPng } from "../src/core/image";

function solidImage(width: number, height: number, pixels: number[][]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const pixel = pixels[i % pixels.length];
    data.set(pixel, i * 4);
  }
  return { width, height, data } as ImageData;
}

describe("팔레트 PNG 색 보존", () => {
  it("팔레트로 줄여도 빨강·파랑·초록·흰색 같은 밝고 선명한 색이 그대로 남는다", async () => {
    const colors = [
      [229, 57, 53, 255],
      [30, 136, 229, 255],
      [67, 160, 71, 255],
      [255, 255, 255, 255],
    ];
    const png = await quantizeToPng(solidImage(4, 1, colors));
    const { data, info } = await sharp(Buffer.from(png)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(4);
    expect(info.height).toBe(1);
    for (let i = 0; i < colors.length; i++) {
      expect(Array.from(data.subarray(i * 4, i * 4 + 4))).toEqual(colors[i]);
    }
  });

  it("투명한 픽셀은 투명하게, 불투명한 색은 원래 색 그대로 저장한다", async () => {
    const colors = [
      [0, 0, 0, 0],
      [244, 67, 54, 255],
      [3, 169, 244, 128],
      [255, 235, 59, 255],
    ];
    const png = await quantizeToPng(solidImage(4, 1, colors));
    const { data } = await sharp(Buffer.from(png)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(Array.from(data.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(data.subarray(4, 8))).toEqual([244, 67, 54, 255]);
    expect(Array.from(data.subarray(12, 16))).toEqual([255, 235, 59, 255]);
    expect(data[11]).toBeGreaterThan(120);
    expect(data[11]).toBeLessThan(136);
  });
});
