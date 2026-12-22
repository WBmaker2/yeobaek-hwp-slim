import { concatBytes, dataView } from "./bytes";
import { crc32 } from "./crc32";
import { MAX_INFLATED_BYTES, deflateRaw, inflateRaw } from "./deflate";
import { UserError } from "./errors";

/** HWPX(ZIP) 안의 파일 하나. packed는 ZIP에 실제로 들어 있는(압축된) 바이트다. */
export interface ZipEntry {
  name: string;
  flag: number;
  method: number;
  /** MS-DOS 날짜·시각을 합친 32비트 값 */
  time: number;
  crc: number;
  /** 압축을 풀었을 때의 크기 */
  size: number;
  /** 파일 안에서 실제로 차지하는 바이트 */
  packed: Uint8Array;
  attr: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const ZIP64_LIMIT = 0xffffffff;

function decodeZipName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return new TextDecoder("utf-8").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("euc-kr").decode(bytes);
    } catch {
      return Array.from(bytes, (b) => String.fromCharCode(b)).join("");
    }
  }
}

/** ZIP 중앙 디렉터리를 읽어 항목 목록을 만든다. 데이터는 풀지 않고 그대로 들고 있는다. */
export function readZip(data: Uint8Array): ZipEntry[] {
  const view = dataView(data);
  const broken = () => new UserError("압축 파일 구조를 읽지 못했어요. 파일이 손상되었을 수 있어요.");
  if (data.length < 22) throw broken();

  let end = -1;
  const lowest = Math.max(0, data.length - 22 - 0xffff);
  for (let p = data.length - 22; p >= lowest; p--) {
    if (view.getUint32(p, true) === SIG_END) {
      end = p;
      break;
    }
  }
  if (end < 0) throw broken();

  const disk = view.getUint16(end + 4, true);
  const cdDisk = view.getUint16(end + 6, true);
  const diskEntries = view.getUint16(end + 8, true);
  const totalEntries = view.getUint16(end + 10, true);
  const cdSize = view.getUint32(end + 12, true);
  const cdOffset = view.getUint32(end + 16, true);

  if (disk !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new UserError("여러 조각으로 나뉜 ZIP 파일은 줄일 수 없어요.");
  }
  if (totalEntries === 0xffff || cdSize === ZIP64_LIMIT || cdOffset === ZIP64_LIMIT) {
    throw new UserError("4GB가 넘는 ZIP64 형식은 이 도구에서 줄일 수 없어요.");
  }
  if (cdOffset + cdSize > data.length) throw broken();

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > data.length || view.getUint32(p, true) !== SIG_CENTRAL) throw broken();

    const flag = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const time = view.getUint32(p + 12, true);
    const crc = view.getUint32(p + 16, true);
    const packedSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const attr = view.getUint32(p + 38, true);
    const localOffset = view.getUint32(p + 42, true);

    if (packedSize === ZIP64_LIMIT || size === ZIP64_LIMIT || localOffset === ZIP64_LIMIT) {
      throw new UserError("4GB가 넘는 ZIP64 형식은 이 도구에서 줄일 수 없어요.");
    }
    const nameStart = p + 46;
    if (nameStart + nameLength > data.length) throw broken();
    const name = decodeZipName(data.subarray(nameStart, nameStart + nameLength), Boolean(flag & 0x800));

    if (localOffset + 30 > data.length || view.getUint32(localOffset, true) !== SIG_LOCAL) throw broken();
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + packedSize;
    if (dataEnd > data.length) throw broken();

    entries.push({
      name,
      flag,
      method,
      time,
      crc,
      size,
      packed: data.subarray(dataStart, dataEnd),
      attr,
    });
    p = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}

export async function zipEntryData(entry: ZipEntry): Promise<Uint8Array> {
  if (entry.method === 0) return entry.packed.slice();
  if (entry.method === 8) {
    if (entry.size > MAX_INFLATED_BYTES) throw new UserError("압축을 풀면 너무 커지는 항목이 있어요.");
    return inflateRaw(entry.packed, false, MAX_INFLATED_BYTES);
  }
  throw new UserError(`지원하지 않는 ZIP 압축 방식이에요. (방식 ${entry.method})`);
}

/** 항목의 내용을 바꾼다. auto는 저장과 압축 중 더 작은 쪽을 고른다. */
export async function setZipEntryData(
  entry: ZipEntry,
  raw: Uint8Array,
  strategy: "auto" | "deflate" | "store" = "deflate",
): Promise<void> {
  let packed: Uint8Array;
  let method: number;
  if (strategy === "store") {
    packed = raw.slice();
    method = 0;
  } else {
    const compressed = await deflateRaw(raw);
    if (strategy === "auto" && compressed.length >= raw.length) {
      packed = raw.slice();
      method = 0;
    } else {
      packed = compressed;
      method = 8;
    }
  }
  entry.crc = crc32(raw);
  entry.size = raw.length;
  entry.packed = packed;
  entry.method = method;
  // 데이터 디스크립터 플래그(비트 3)는 새로 쓸 때 쓰지 않는다.
  entry.flag &= ~0x0008;
}

function isAscii(text: string): boolean {
  return /^[\x00-\x7f]*$/.test(text);
}

/** 중앙 디렉터리와 로컬 헤더를 새로 만들어 ZIP 바이트를 조립한다. */
export function buildZipBytes(entries: ZipEntry[]): Uint8Array {
  if (entries.length > 0xffff) throw new UserError("파일 개수가 너무 많아 ZIP으로 묶지 못했어요.");
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    if (name.length > 0xffff) throw new UserError("파일 이름이 너무 길어 ZIP에 넣지 못했어요.");
    const hasNonAscii = !isAscii(entry.name);
    const flag = ((entry.flag & ~0x0008) | (hasNonAscii ? 0x800 : entry.flag & 0x800)) & 0xffff;
    const crc = entry.crc >>> 0;
    const packedSize = entry.packed.length;
    const size = entry.size;
    if (packedSize > ZIP64_LIMIT || size > ZIP64_LIMIT || offset > ZIP64_LIMIT) {
      throw new UserError("4GB가 넘는 ZIP 파일은 만들 수 없어요.");
    }

    const local = new Uint8Array(30 + name.length);
    const lv = dataView(local);
    lv.setUint32(0, SIG_LOCAL, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flag, true);
    lv.setUint16(8, entry.method, true);
    lv.setUint32(10, entry.time, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packedSize, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = dataView(central);
    cv.setUint32(0, SIG_CENTRAL, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, flag, true);
    cv.setUint16(10, entry.method, true);
    cv.setUint32(12, entry.time, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packedSize, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true); // extra
    cv.setUint16(32, 0, true); // comment
    cv.setUint16(34, 0, true); // disk
    cv.setUint16(36, 0, true); // internal attr
    cv.setUint32(38, entry.attr >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    localParts.push(local, entry.packed);
    centralParts.push(central);
    offset += local.length + packedSize;
  }

  const centralBytes = concatBytes(centralParts);
  if (centralBytes.length > ZIP64_LIMIT || offset > ZIP64_LIMIT) {
    throw new UserError("4GB가 넘는 ZIP 파일은 만들 수 없어요.");
  }
  const end = new Uint8Array(22);
  const ev = dataView(end);
  ev.setUint32(0, SIG_END, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralBytes.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return concatBytes([...localParts, centralBytes, end]);
}

export function dosDateTime(date: Date): number {
  const year = Math.max(1980, date.getFullYear());
  const time = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | ((date.getSeconds() >> 1) & 31);
  const day = (((year - 1980) & 127) << 9) | (((date.getMonth() + 1) & 15) << 5) | (date.getDate() & 31);
  return ((day << 16) | time) >>> 0;
}

/** 이미 압축된 파일들을 그대로 담는 ZIP(묶음 저장용). */
export function createStoredZip(files: Array<{ name: string; data: Uint8Array }>, date = new Date()): Uint8Array {
  const time = dosDateTime(date);
  const entries: ZipEntry[] = files.map(({ name, data }) => ({
    name,
    flag: 0x800,
    method: 0,
    time,
    crc: crc32(data),
    size: data.length,
    packed: data,
    attr: 0,
  }));
  return buildZipBytes(entries);
}
