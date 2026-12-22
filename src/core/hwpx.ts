import { splitExtension, toBlob } from "./bytes";
import { crc32 } from "./crc32";
import { deflateRaw } from "./deflate";
import type { DocBin, HangulDoc } from "./doc";
import { UserError } from "./errors";
import { outputExtensionFor } from "./sniff";
import type { OutputImageKind } from "./types";
import { buildZipBytes, readZip, setZipEntryData, zipEntryData, type ZipEntry } from "./zip";

const PASSWORD_MESSAGE = "암호가 걸린 문서예요. 한글에서 암호를 푼 뒤 다시 시도해 주세요.";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 그림 파일 이름이 바뀌면 패키지 목록(content.hpf)과 META-INF의 참조도 함께 고친다.
 * 태그 안의 인용된 경로만 정확히 바꾸고, 바뀐 항목의 media-type을 새 형식에 맞춘다.
 */
export function rewritePackageReferences(xml: string, renames: Map<string, string>): string {
  if (renames.size === 0) return xml;
  const rules = Array.from(renames, ([oldPath, newPath]) => ({
    oldPath,
    newPath,
    pattern: new RegExp(`(["'])${escapeRegExp(oldPath)}\\1`, "g"),
    mime: /\.png$/i.test(newPath) ? "image/png" : /\.jpe?g$/i.test(newPath) ? "image/jpg" : null,
  }));

  return xml.replace(/<[^<>]*>/g, (tag) => {
    let nextTag = tag;
    for (const rule of rules) {
      const replaced = nextTag.replace(rule.pattern, (_match, quote: string) => `${quote}${rule.newPath}${quote}`);
      if (replaced === nextTag) continue;
      nextTag = replaced;
      // 한컴 한글은 JPEG의 media-type으로 image/jpg를 쓴다. 새 형식에 맞춰 같은 관례를 따른다.
      if (rule.mime) {
        nextTag = nextTag.replace(
          /(\bmedia-type\s*=\s*)(["'])[^"']*\2/,
          (_match, prefix: string, quote: string) => `${prefix}${quote}${rule.mime}${quote}`,
        );
      }
      // 예전 한컴 문서에 붙어 있는 선택 속성 hashkey는 그림이 바뀌면 맞지 않으므로 지운다.
      nextTag = nextTag.replace(/\s+hashkey\s*=\s*(["'])[^"']*\1/gi, "");
    }
    return nextTag;
  });
}

/**
 * 본문(section*.xml)의 <hp:pic>에서 그림이 문서에 표시되는 긴 변 크기(인치)를 읽는다.
 * HWPUNIT은 1인치의 1/7200이고, DPI 기준으로 필요한 해상도를 계산하는 데 쓴다.
 * 표시 크기를 안전하게 읽을 수 없는 그림은 이 목록에서 빠지고, 그러면 기존 최대 해상도를 쓴다.
 */
async function readDisplayInches(zip: ZipEntry[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const hpf = zip.find((entry) => entry.name === "Contents/content.hpf");
  if (!hpf) return result;

  let hpfXml = "";
  try {
    hpfXml = new TextDecoder("utf-8").decode(await zipEntryData(hpf));
  } catch {
    return result;
  }
  const idToHref = new Map<string, string>();
  for (const match of hpfXml.matchAll(/<opf:item\b[^>]*>/g)) {
    const tag = match[0];
    const id = /\bid="([^"]+)"/.exec(tag)?.[1];
    const href = /\bhref="(BinData\/[^"]+)"/.exec(tag)?.[1];
    if (id && href) idToHref.set(id, href);
  }
  if (idToHref.size === 0) return result;

  const sections = zip.filter((entry) => /^Contents\/section\d+\.xml$/i.test(entry.name));
  for (const section of sections) {
    let text = "";
    try {
      text = new TextDecoder("utf-8").decode(await zipEntryData(section));
    } catch {
      continue;
    }
    if (!text.includes("binaryItemIDRef")) continue;
    const picPattern = /<hp:pic\b[\s\S]*?<\/hp:pic>/g;
    let pic: RegExpExecArray | null;
    while ((pic = picPattern.exec(text)) !== null) {
      const block = pic[0];
      const ref = /\bbinaryItemIDRef="([^"]+)"/.exec(block)?.[1];
      if (!ref) continue;
      const sizeTag = /<hp:sz\b[^>]*>/.exec(block)?.[0];
      if (!sizeTag) continue;
      // 페이지·단·문단 기준의 상대 크기는 실제 인쇄 크기가 달라질 수 있으므로 건너뛴다.
      if (/\bwidthRelTo="(?!ABSOLUTE")/.test(sizeTag)) continue;
      const width = Number(/\bwidth="(\d+)"/.exec(sizeTag)?.[1]);
      const height = Number(/\bheight="(\d+)"/.exec(sizeTag)?.[1]);
      if (!(width > 0) || !(height > 0)) continue;
      const href = idToHref.get(ref);
      if (!href) continue;
      const inches = Math.max(width, height) / 7200;
      if (inches > 0 && inches < 1000) {
        result.set(href, Math.max(result.get(href) ?? 0, inches));
      }
    }
  }
  return result;
}

export async function openHwpx(data: Uint8Array): Promise<HangulDoc> {
  let zip: ZipEntry[];
  try {
    zip = readZip(data);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("HWPX 압축 구조를 읽지 못했어요. 파일이 손상되었을 수 있어요.");
  }
  if (zip.length === 0) throw new UserError("비어 있는 HWPX 파일이에요.");

  // ZIP 자체에 암호 표시가 있는 경우
  if (zip.some((entry) => Boolean(entry.flag & 0x0001))) throw new UserError(PASSWORD_MESSAGE);

  // 한글의 암호 문서는 META-INF/manifest.xml에 암호화 정보를 남긴다.
  const manifestEntry = zip.find((entry) => entry.name === "META-INF/manifest.xml");
  if (manifestEntry) {
    let manifestText = "";
    try {
      manifestText = new TextDecoder("utf-8").decode(await zipEntryData(manifestEntry));
    } catch (error) {
      if (error instanceof UserError && /암호/.test(error.message)) throw error;
    }
    if (/encryption-data|encrypted-key/i.test(manifestText)) throw new UserError(PASSWORD_MESSAGE);
  }

  // 한글이 만든 HWPX인지 확인한다. (mimetype 파일 또는 content.hpf 패키지 목록)
  const mimeEntry = zip.find((entry) => entry.name === "mimetype");
  let mime = "";
  if (mimeEntry) {
    try {
      mime = new TextDecoder("utf-8").decode(await zipEntryData(mimeEntry)).trim();
    } catch {
      // mimetype이 깨져 있어도 패키지 목록이 있으면 계속 진행한다.
    }
  }
  const hasPackage = zip.some((entry) => entry.name === "Contents/content.hpf");
  if (!hasPackage && !mime.includes("hwp+zip")) {
    throw new UserError("HWPX 파일이 아니거나 구조를 읽지 못했어요.");
  }

  const displayHints = await readDisplayInches(zip);
  const renamed = new Map<string, string>();
  const bins: DocBin[] = [];

  for (const entry of zip) {
    if (!entry.name.startsWith("BinData/")) continue;
    const originalPackedLength = entry.packed.length;
    if (originalPackedLength === 0) continue;

    const bin: DocBin = {
      name: entry.name,
      // 파일 안에서 실제로 차지하는 크기(압축된 ZIP 항목 크기)를 기준으로 삼는다.
      size: originalPackedLength,
      displayInches: displayHints.get(entry.name),
      async read(): Promise<Uint8Array> {
        return zipEntryData(entry);
      },
      async write(newBytes: Uint8Array, target: OutputImageKind, allowGrow = false): Promise<boolean> {
        const [stem, oldExt] = splitExtension(entry.name);
        const nextExt = outputExtensionFor(target, oldExt, false);
        if (!nextExt) return false;

        // 먼저 새 항목이 차지할 크기를 계산한다. 기본은 원본보다 작아질 때만, allowGrow는 다를 때만 바꾼다.
        const deflated = await deflateRaw(newBytes);
        const storeRaw = newBytes.length <= deflated.length;
        const nextPacked = storeRaw ? newBytes.slice() : deflated;
        const nextMethod = storeRaw ? 0 : 8;
        if (allowGrow ? nextPacked.length <= entry.packed.length : nextPacked.length >= entry.packed.length) return false;

        if (oldExt !== nextExt) {
          let candidate = `${stem}${nextExt}`;
          for (let n = 1; zip.some((other) => other !== entry && other.name.toLowerCase() === candidate.toLowerCase()); n++) {
            candidate = `${stem}_${n}${nextExt}`;
          }
          renamed.set(entry.name, candidate);
          entry.name = candidate;
          bin.name = candidate;
        }

        entry.crc = crc32(newBytes);
        entry.size = newBytes.length;
        entry.method = nextMethod;
        entry.packed = nextPacked;
        entry.flag &= ~0x0008;
        bin.size = nextPacked.length;
        return true;
      },
    };
    bins.push(bin);
  }

  return {
    format: "hwpx",
    bins,
    async save(): Promise<Blob> {
      if (renamed.size > 0) {
        for (const entry of zip) {
          const lower = entry.name.toLowerCase();
          const isReferenceFile =
            lower.endsWith(".hpf") ||
            (lower.startsWith("meta-inf/") && (lower.endsWith(".xml") || lower.endsWith(".rdf")));
          if (!isReferenceFile) continue;

          let xml: string;
          try {
            xml = new TextDecoder("utf-8").decode(await zipEntryData(entry));
          } catch {
            continue;
          }
          const updated = rewritePackageReferences(xml, renamed);
          if (updated !== xml) {
            await setZipEntryData(entry, new TextEncoder().encode(updated), "deflate");
          }
        }
      }
      return toBlob(buildZipBytes(zip), "application/hwp+zip");
    },
  };
}
