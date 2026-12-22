import { ascii, concatBytes, dataView, toBlob } from "./bytes";
import { readCfb, renameCfbEntry, writeCfbBytes, type CfbFile } from "./cfb";
import { deflateRaw, inflateRaw } from "./deflate";
import type { DocBin, HangulDoc } from "./doc";
import { UserError } from "./errors";
import { outputExtensionFor, sniffImageKind } from "./sniff";
import type { OutputImageKind } from "./types";

const HWP_SIGNATURE = "HWP Document File";
const TAG_BIN_DATA = 18;

export interface BinDataRef {
  /** DocInfo 레코드 목록에서 이 그림 항목의 위치 */
  recordIndex: number;
  binId: number;
}

export interface DocInfoRecord {
  /** 레코드 헤더의 아래 20비트(tagID + level) */
  tagLevel: number;
  payload: Uint8Array;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

function utf16Ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = (code >>> 8) & 0xff;
  }
  return out;
}

/** DocInfo 레코드들을 다시 이어 붙인다. 레코드 크기가 0xFFF 이상이면 확장 크기 필드를 쓴다. */
export function buildDocInfo(records: DocInfoRecord[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const record of records) {
    const size = record.payload.length;
    const headerLength = size >= 0xfff ? 8 : 4;
    const header = new Uint8Array(headerLength);
    const view = dataView(header);
    if (size >= 0xfff) {
      view.setUint32(0, ((0xfff << 20) | record.tagLevel) >>> 0, true);
      view.setUint32(4, size, true);
    } else {
      view.setUint32(0, ((size << 20) | record.tagLevel) >>> 0, true);
    }
    parts.push(header, record.payload);
  }
  return concatBytes(parts);
}

/** DocInfo를 레코드 단위로 나누고, 내장 그림(BIN_DATA) 항목의 위치를 찾아 둔다. */
export function parseDocInfo(doc: Uint8Array): { records: DocInfoRecord[]; binData: Map<number, BinDataRef> } {
  const records: DocInfoRecord[] = [];
  const binData = new Map<number, BinDataRef>();
  const view = dataView(doc);
  let cursor = 0;

  while (cursor + 4 <= doc.length) {
    const header = view.getUint32(cursor, true);
    cursor += 4;
    let payloadSize = header >>> 20;
    if (payloadSize === 0xfff) {
      if (cursor + 4 > doc.length) throw new UserError("한글 파일 구조가 손상되었어요.");
      payloadSize = view.getUint32(cursor, true);
      cursor += 4;
    }
    if (cursor + payloadSize > doc.length) throw new UserError("한글 파일 구조가 손상되었어요.");
    const payload = doc.slice(cursor, cursor + payloadSize);
    const tagId = header & 0x3ff;
    const recordIndex = records.length;
    records.push({ tagLevel: header & 0xfffff, payload });

    if (tagId === TAG_BIN_DATA && payloadSize >= 6) {
      const pv = dataView(payload);
      const property = pv.getUint16(0, true);
      const binId = pv.getUint16(2, true);
      const extLength = pv.getUint16(4, true);
      const embedded = (property & 0x000f) === 1;
      if (embedded && 6 + extLength * 2 <= payloadSize) {
        binData.set(binId, { recordIndex, binId });
      }
    }
    cursor += payloadSize;
  }
  return { records, binData };
}

/** BIN_DATA 레코드의 확장자 문자열을 새 확장자로 바꾼 새 payload를 만든다. 길이가 달라도 된다. */
export function replaceRecordExtension(payload: Uint8Array, nextExtNoDot: string): Uint8Array {
  const nextSize = 6 + nextExtNoDot.length * 2;
  const out = new Uint8Array(nextSize);
  out.set(payload.subarray(0, 6), 0);
  dataView(out).setUint16(4, nextExtNoDot.length, true);
  out.set(utf16Ascii(nextExtNoDot), 6);
  return out;
}

export async function openHwp(data: Uint8Array): Promise<HangulDoc> {
  const cfb: CfbFile = readCfb(data);
  const top = cfb.kids(cfb.root);
  const header = top.find((entry) => entry.name === "FileHeader");
  const info = top.find((entry) => entry.name === "DocInfo");

  if (!header || !info || header.type !== 2 || info.type !== 2) {
    throw new UserError("한글 5.0 이상에서 만든 HWP 파일만 줄일 수 있어요.");
  }
  const headerData = header.data ?? new Uint8Array();
  if (headerData.length < 40 || ascii(headerData, 0, HWP_SIGNATURE.length) !== HWP_SIGNATURE) {
    throw new UserError("한글 5.0 이상에서 만든 HWP 파일만 줄일 수 있어요.");
  }

  const flags = dataView(headerData).getUint32(36, true);
  if (flags & 0x02) {
    throw new UserError("암호가 걸린 문서예요. 한글에서 암호를 푼 뒤 다시 시도해 주세요.");
  }
  if (flags & 0x04) {
    throw new UserError("배포용 문서라서 줄일 수 없어요. 한글에서 일반 문서로 다시 저장해 주세요.");
  }
  if (flags & 0x10 || flags & 0x100) {
    throw new UserError("보안 또는 인증이 걸린 문서라서 줄일 수 없어요.");
  }

  const packed = Boolean(flags & 0x01);
  const storedInfo = info.data ?? new Uint8Array();
  let doc: Uint8Array;
  if (packed) {
    try {
      doc = await inflateRaw(storedInfo, true);
    } catch {
      throw new UserError("문서 정보를 읽지 못했어요. 파일이 손상되었거나 지원하지 않는 형식이에요.");
    }
  } else {
    doc = storedInfo.slice();
  }

  const { records, binData } = parseDocInfo(doc);
  let docInfoTouched = false;

  const binFolder = top.find((entry) => entry.type === 1 && entry.name.toLowerCase() === "bindata");
  const bins: DocBin[] = [];

  for (const entry of binFolder ? cfb.kids(binFolder) : []) {
    if (entry.type !== 2 || !entry.data || entry.data.length === 0) continue;
    const originalStored = entry.data;
    // 압축 문서에서도 그림을 압축하지 않고 그대로 넣어 둔 경우가 있다.
    const storedRaw = sniffImageKind(originalStored) !== null;
    const storedDeflated = packed && !storedRaw;

    const bin: DocBin = {
      name: `BinData/${entry.name}`,
      size: originalStored.length,
      async read(): Promise<Uint8Array> {
        // 중간에 바뀐 내용(entry.data)이 있으면 그것을 읽는다. (무손실 정리·화질 되돌리기 뒤에도 최신)
        const current = entry.data ?? originalStored;
        if (storedDeflated) return inflateRaw(current, true);
        return current.slice();
      },
      async write(newBytes: Uint8Array, target: OutputImageKind, allowGrow = false): Promise<boolean> {
        // 1) 새 그림이 문서 안에서 차지할 크기를 먼저 계산한다.
        const nextStored = storedDeflated ? await deflateRaw(newBytes) : newBytes;
        const currentStored = entry.data ?? originalStored;
        if (allowGrow ? nextStored.length <= currentStored.length : nextStored.length >= currentStored.length) return false;

        // 2) 확장자가 바뀌면 디렉터리 이름과 DocInfo의 확장자 기록을 함께 고친다.
        const oldExt = extensionOf(entry.name);
        const nextExt = outputExtensionFor(target, oldExt, false);
        if (!nextExt) return false;

        if (oldExt !== nextExt) {
          const match = /^BIN([0-9a-f]{4})\./i.exec(entry.name);
          if (!match) return false;
          const binId = Number.parseInt(match[1], 16);
          const ref = binData.get(binId);
          if (!ref) return false;

          const record = records[ref.recordIndex];
          record.payload = replaceRecordExtension(record.payload, nextExt.slice(1));
          docInfoTouched = true;

          const newName = entry.name.slice(0, entry.name.length - oldExt.length) + nextExt;
          renameCfbEntry(entry, newName);
          bin.name = `BinData/${newName}`;
        }

        // 3) 이름 바꾸기가 끝난 뒤에만 스트림 내용을 바꾼다.
        entry.data = nextStored;
        bin.size = nextStored.length;
        return true;
      },
    };
    bins.push(bin);
  }

  return {
    format: "hwp",
    bins,
    async save(): Promise<Blob> {
      if (docInfoTouched) {
        const rebuilt = buildDocInfo(records);
        info.data = packed ? await deflateRaw(rebuilt) : rebuilt;
      }
      return toBlob(writeCfbBytes(cfb), "application/x-hwp");
    },
  };
}
