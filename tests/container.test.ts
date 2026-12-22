import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { blobBytes } from "../src/core/bytes";
import { readCfb, writeCfbBytes } from "../src/core/cfb";
import { shrinkFile } from "../src/core/compress";
import { inflateRaw } from "../src/core/deflate";
import { UserError } from "../src/core/errors";
import { openHwp } from "../src/core/hwp";
import { openHwpx, rewritePackageReferences } from "../src/core/hwpx";
import { buildZipBytes, readZip, setZipEntryData, zipEntryData } from "../src/core/zip";

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(resolve(__dirname, "fixtures", name)));

/** deflate로 줄어들지 않는 결정적 난수 바이트 */
function noisyBytes(length: number, seed = 0x12345678): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** 형식 검사만 통과하는 가짜 JPEG 바이트 (컨테이너 테스트 전용) */
function fakeJpeg(length: number, seed?: number): Uint8Array {
  const out = noisyBytes(length, seed);
  out.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01], 0);
  return out;
}

async function docInfoExtensions(hwpBytes: Uint8Array): Promise<Map<number, string>> {
  const cfb = readCfb(hwpBytes);
  const top = cfb.kids(cfb.root);
  const header = top.find((entry) => entry.name === "FileHeader")!;
  const info = top.find((entry) => entry.name === "DocInfo")!;
  const packed = Boolean(new DataView(header.data!.buffer, header.data!.byteOffset + 36, 4).getUint32(0, true) & 1);
  const doc = packed ? await inflateRaw(info.data!, true) : info.data!;
  const view = new DataView(doc.buffer, doc.byteOffset, doc.byteLength);
  const map = new Map<number, string>();
  let p = 0;
  while (p + 4 <= doc.length) {
    const headerValue = view.getUint32(p, true);
    p += 4;
    let size = headerValue >>> 20;
    if (size === 0xfff) {
      size = view.getUint32(p, true);
      p += 4;
    }
    if ((headerValue & 0x3ff) === 18 && p + 6 <= doc.length) {
      const id = view.getUint16(p + 2, true);
      const length = view.getUint16(p + 4, true);
      let ext = "";
      for (let i = 0; i < length; i++) ext += String.fromCharCode(view.getUint16(p + 6 + i * 2, true));
      map.set(id, ext);
    }
    p += size;
  }
  return map;
}

describe("복합 문서(CFB) 다시 조립", () => {
  it("HWP 스트림과 디렉터리 순서를 그대로 보존한다", async () => {
    const original = fixture("pic2-four.hwp");
    const first = readCfb(original);
    const rebuilt = writeCfbBytes(first);
    const second = readCfb(rebuilt);

    const streamData = (cfb: ReturnType<typeof readCfb>) =>
      cfb.entries.filter((entry) => entry.type === 2).map((entry) => [entry.name, Array.from(entry.data ?? [])] as const);

    expect(second.entries.map((entry) => [entry.type, entry.name])).toEqual(first.entries.map((entry) => [entry.type, entry.name]));
    expect(streamData(second)).toEqual(streamData(first));
    expect(rebuilt.length).toBeLessThanOrEqual(original.length);
    expect(second.kids(second.root).map((entry) => entry.name)).toEqual(first.kids(first.root).map((entry) => entry.name));
  });

  it("큰 HWPX ZIP을 다시 조립해도 항목과 내용이 같다", async () => {
    const original = fixture("mois-plan.hwpx");
    const first = readZip(original);
    const rebuilt = buildZipBytes(first);
    const second = readZip(rebuilt);
    expect(second.map((entry) => entry.name)).toEqual(first.map((entry) => entry.name));
    for (let i = 0; i < first.length; i++) {
      expect(second[i].packed.length).toBe(first[i].packed.length);
      // 큰 바이트 배열은 Vitest의 깊은 비교가 느리므로 직접 비교한다.
      let same = true;
      for (let p = 0; p < first[i].packed.length; p++) {
        if (second[i].packed[p] !== first[i].packed[p]) {
          same = false;
          break;
        }
      }
      expect(same).toBe(true);
      expect(second[i].crc).toBe(first[i].crc);
    }
  }, 20_000);
});

describe("HWP 그림 교체", () => {
  it("저장 크기가 줄면 같은 확장자로 교체하고 다른 스트림은 유지한다", async () => {
    const originalBytes = fixture("pic2-four.hwp");
    const doc = await openHwp(originalBytes);
    const target = doc.bins.find((bin) => bin.name.endsWith("BIN0001.jpg"))!;
    const before = await target.read();
    const replacement = fakeJpeg(50_000);
    expect(await target.write(replacement, "jpeg")).toBe(true);

    const saved = await blobBytes(await doc.save());
    expect(saved.length).toBeLessThan(originalBytes.length);

    const reopened = await openHwp(saved);
    const changed = reopened.bins.find((bin) => bin.name.endsWith("BIN0001.jpg"))!;
    expect(await changed.read()).toEqual(replacement);
    for (const name of ["BIN0002.jpg", "BIN0003.jpg"]) {
      const bin = reopened.bins.find((item) => item.name.endsWith(name))!;
      const old = doc.bins.find((item) => item.name.endsWith(name))!;
      expect(await bin.read()).toEqual(await old.read());
    }
    expect(before.length).toBeGreaterThan(replacement.length);
  });

  it("원본보다 커지는 그림은 거절하고 이름도 바꾸지 않는다", async () => {
    const doc = await openHwp(fixture("pic2-four.hwp"));
    const target = doc.bins.find((bin) => bin.name.endsWith("BIN0001.jpg"))!;
    // 원본 스트림(281,053바이트)보다 큰 난수 데이터
    const bigger = noisyBytes(400_000);
    bigger.set([0xff, 0xd8], 0);
    expect(await target.write(bigger, "jpeg")).toBe(false);
    expect(target.name.endsWith("BIN0001.jpg")).toBe(true);
  });

  it("allowGrow를 켜면 품질을 되돌리기 위해 더 큰 그림으로 바꿀 수 있다", async () => {
    const doc = await openHwp(fixture("pic2-four.hwp"));
    const target = doc.bins.find((bin) => bin.name.endsWith("BIN0001.jpg"))!;
    const smaller = fakeJpeg(50_000, 0x1111);
    const larger = fakeJpeg(80_000, 0x2222);
    expect(await target.write(smaller, "jpeg")).toBe(true);
    expect(await target.write(larger, "jpeg")).toBe(false);
    expect(target.size).toBeLessThan(60_000);
    expect(await target.write(larger, "jpeg", true)).toBe(true);
    expect(target.size).toBeGreaterThan(70_000);
    expect(await target.read()).toEqual(larger);
  });

  it("BMP를 JPEG로 바꾸면 스트림 이름과 DocInfo 확장자를 함께 고친다", async () => {
    const originalBytes = fixture("hwp3-sample16.hwp");
    const doc = await openHwp(originalBytes);
    const bmp = doc.bins.find((bin) => bin.name.endsWith("BIN0004.bmp"))!;
    expect(bmp).toBeTruthy();
    const replacement = fakeJpeg(80_000);
    expect(await bmp.write(replacement, "jpeg")).toBe(true);
    expect(bmp.name).toBe("BinData/BIN0004.jpg");

    const saved = await blobBytes(await doc.save());
    expect(saved.length).toBeLessThan(originalBytes.length);

    const reopened = await openHwp(saved);
    expect(reopened.bins.some((bin) => bin.name.endsWith("BIN0004.bmp"))).toBe(false);
    expect(await reopened.bins.find((bin) => bin.name.endsWith("BIN0004.jpg"))!.read()).toEqual(replacement);

    const exts = await docInfoExtensions(saved);
    expect(exts.get(4)).toBe("jpg");
    expect(exts.get(6)).toBe("BMP"); // 손대지 않은 항목은 원래 표기 유지
  });

  it("암호가 걸린 HWP는 이유를 알려 주며 거절한다", async () => {
    await expect(openHwp(fixture("password-12345.hwp"))).rejects.toThrow(/암호/);
    await expect(openHwp(fixture("password-12345.hwp"))).rejects.toBeInstanceOf(UserError);
  });

  it("배포용·보안 표시가 있는 HWP는 줄이지 않는다", async () => {
    for (const [flag, message] of [
      [0x04, /배포용/],
      [0x10, /보안 또는 인증/],
      [0x100, /보안 또는 인증/],
    ] as const) {
      const cfb = readCfb(fixture("aligns.hwp"));
      const header = cfb.kids(cfb.root).find((entry) => entry.name === "FileHeader")!;
      const flagsView = new DataView(header.data!.buffer, header.data!.byteOffset + 36, 4);
      flagsView.setUint32(0, flagsView.getUint32(0, true) | flag, true);
      const bytes = writeCfbBytes(cfb);
      await expect(openHwp(bytes)).rejects.toThrow(message);
    }
  });
});

describe("HWPX 그림 교체와 패키지 연결", () => {
  it("BMP를 JPEG로 바꾸면 ZIP 항목 이름과 content.hpf의 href·media-type을 갱신한다", async () => {
    const originalBytes = fixture("rda-plan.hwpx");
    const doc = await openHwpx(originalBytes);
    const target = doc.bins.find((bin) => bin.name === "BinData/image1.bmp")!;
    const replacement = fakeJpeg(70_000, 0xabcdef01);
    expect(await target.write(replacement, "jpeg")).toBe(true);
    expect(target.name).toBe("BinData/image1.jpg");

    const saved = await blobBytes(await doc.save());
    expect(saved.length).toBeLessThan(originalBytes.length);

    const entries = readZip(saved);
    expect(entries.some((entry) => entry.name === "BinData/image1.bmp")).toBe(false);
    const image = entries.find((entry) => entry.name === "BinData/image1.jpg")!;
    expect(await zipEntryData(image)).toEqual(replacement);
    expect(entries[0].name).toBe("mimetype");
    expect(entries[0].method).toBe(0);
    expect(new TextDecoder().decode(await zipEntryData(entries[0]))).toBe("application/hwp+zip");

    const hpf = new TextDecoder().decode(await zipEntryData(entries.find((entry) => entry.name === "Contents/content.hpf")!));
    expect(hpf).toContain('id="image1" href="BinData/image1.jpg" media-type="image/jpg"');
    expect(hpf).not.toContain("BinData/image1.bmp");

    const reopened = await openHwpx(saved);
    expect(await reopened.bins.find((bin) => bin.name === "BinData/image1.jpg")!.read()).toEqual(replacement);
  });

  it("바뀐 그림 항목의 낡은 hashkey만 지우고 나머지는 남긴다", async () => {
    const doc = await openHwpx(fixture("sample16-hwpx.hwpx"));
    const target = doc.bins.find((bin) => bin.name === "BinData/image4.bmp")!;
    expect(await target.write(fakeJpeg(80_000, 0x5555aaaa), "jpeg")).toBe(true);

    const saved = await blobBytes(await doc.save());
    const entries = readZip(saved);
    const hpf = new TextDecoder().decode(await zipEntryData(entries.find((entry) => entry.name === "Contents/content.hpf")!));
    const image4Tag = /<opf:item[^>]*id="image4"[^>]*>/.exec(hpf)?.[0] ?? "";
    const image1Tag = /<opf:item[^>]*id="image1"[^>]*>/.exec(hpf)?.[0] ?? "";
    expect(image4Tag).toContain('href="BinData/image4.jpg"');
    expect(image4Tag).toContain('media-type="image/jpg"');
    expect(image4Tag).not.toContain("hashkey");
    expect(image1Tag).toContain("hashkey=");
    expect(entries.some((entry) => entry.name === "BinData/image4.bmp")).toBe(false);
    expect(entries.some((entry) => entry.name === "BinData/image4.jpg")).toBe(true);
  });

  it("이미 작게 압축된 항목은 교체를 거절하고, allowGrow는 허용한다", async () => {
    const doc = await openHwpx(fixture("test-image.hwpx"));
    const target = doc.bins.find((bin) => bin.name === "BinData/image1.bmp")!;
    expect(target.size).toBeLessThan(10_000);
    expect(await target.write(fakeJpeg(30_000), "jpeg")).toBe(false);
    expect(target.name).toBe("BinData/image1.bmp");
    expect(await target.write(fakeJpeg(30_000, 0x3333), "jpeg", true)).toBe(true);
    expect(target.size).toBeGreaterThan(20_000);
  });

  it("암호화 정보가 있는 HWPX는 암호 문서로 안내한다", async () => {
    const entries = readZip(fixture("test-image.hwpx"));
    const manifest = entries.find((entry) => entry.name === "META-INF/manifest.xml")!;
    await setZipEntryData(
      manifest,
      new TextEncoder().encode(
        '<?xml version="1.0"?><odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><odf:encryption-data/></odf:manifest>',
      ),
      "deflate",
    );
    await expect(openHwpx(buildZipBytes(entries))).rejects.toThrow(/암호/);
  });

  it("HWPX 패키지가 아닌 ZIP은 거절한다", async () => {
    const entries = readZip(fixture("test-image.hwpx")).filter((entry) => entry.name === "mimetype");
    await setZipEntryData(entries[0], new TextEncoder().encode("text/plain"), "deflate");
    await expect(openHwpx(buildZipBytes(entries))).rejects.toThrow(/HWPX 파일이 아니거나/);
  });

  it("태그 안의 인용된 경로와 media-type만 정확히 바꾼다", () => {
    const xml =
      '<opf:item id="image1" href="BinData/image1.png" media-type="image/png" isEmbeded="1" hashkey="abc"/>' +
      '<other href="BinData/image1.png.bak"/>' +
      "<x>BinData/image1.png</x>";
    const out = rewritePackageReferences(xml, new Map([["BinData/image1.png", "BinData/image1.jpg"]]));
    expect(out).toBe(
      '<opf:item id="image1" href="BinData/image1.jpg" media-type="image/jpg" isEmbeded="1"/>' +
        '<other href="BinData/image1.png.bak"/>' +
        "<x>BinData/image1.png</x>",
    );
  });
});

describe("줄일 사진이 없는 파일", () => {
  it("저장 크기가 이미 작은 HWPX는 그대로 두고 이유를 알려 준다", async () => {
    for (const name of ["test-image.hwpx", "embedded-images.hwpx"]) {
      const bytes = fixture(name);
      const file = new File([bytes as unknown as BlobPart], name);
      const result = await shrinkFile(file, { mode: "profile", profileId: "balanced" });
      expect(result.changed).toBe(false);
      expect(result.blob).toBeNull();
      expect(result.hadCandidates).toBe(false);
      expect(result.note).toContain("목표 용량을 넘는 사진이 없어요");
    }
  });

  it("사진이 없는 HWP도 그대로 둔다", async () => {
    const bytes = fixture("aligns.hwp");
    const result = await shrinkFile(new File([bytes as unknown as BlobPart], "aligns.hwp"), { mode: "profile", profileId: "balanced" });
    expect(result.changed).toBe(false);
    expect(result.after).toBe(bytes.length);
  });

  it("허용하지 않는 확장자는 거절한다", async () => {
    await expect(shrinkFile(new File(["hello"], "notes.txt"), { mode: "profile", profileId: "balanced" })).rejects.toThrow(/HWP·HWPX/);
  });
});
