import { concatBytes, dataView } from "./bytes";
import { UserError } from "./errors";

/**
 * HWP 5.0 문서가 담긴 OLE 복합 문서(Compound File Binary)를 읽고 다시 조립한다.
 * 문서 안의 스트림과 디렉터리 트리 순서는 그대로 두고, 바꾼 스트림의 내용과 크기만 새로 배치한다.
 */

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;
const MAXREGSECT = 0xfffffffa;
const MINI_SECTOR = 64;
const MINI_CUTOFF = 4096;

export interface CfbEntry {
  /** 디렉터리 항목 원본 128바이트. 이름·CLSID·시각 등을 그대로 보존한다. */
  raw: Uint8Array;
  type: number;
  name: string;
  left: number;
  right: number;
  child: number;
  start: number;
  size: number;
  /** type=2(스트림)일 때만 내용이 들어 있다. */
  data?: Uint8Array;
}

export interface CfbFile {
  header: Uint8Array;
  entries: CfbEntry[];
  root: CfbEntry;
  /** 저장소(storage) 바로 아래의 항목들을 트리 순서대로 돌려준다. */
  kids(entry: CfbEntry): CfbEntry[];
}

function isRegularSector(value: number): boolean {
  return value < MAXREGSECT;
}

export function readCfb(data: Uint8Array): CfbFile {
  const broken = () => new UserError("한글 파일 구조를 읽지 못했어요. 파일이 손상되었을 수 있어요.");
  if (data.length < 512) throw broken();
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  for (let i = 0; i < signature.length; i++) if (data[i] !== signature[i]) throw broken();

  const header = data.slice(0, 512);
  const hv = dataView(header);
  const sectorShift = hv.getUint16(30, true);
  const miniShift = hv.getUint16(32, true);
  if (sectorShift !== 9 && sectorShift !== 12) throw broken();
  if (miniShift !== 6) throw broken();
  const sectorSize = 1 << sectorShift;
  const majorVersion = hv.getUint16(26, true);

  const sector = (index: number): Uint8Array => {
    if (!isRegularSector(index)) throw broken();
    const start = (index + 1) * sectorSize;
    const end = start + sectorSize;
    if (end > data.length) throw broken();
    return data.subarray(start, end);
  };

  // 1) FAT 섹터 목록: 헤더의 DIFAT 109개 + DIFAT 체인
  const fatSectors: number[] = [];
  const fatSeen = new Set<number>();
  const addFatSector = (index: number) => {
    if (!isRegularSector(index)) return;
    if (fatSeen.has(index)) throw broken();
    fatSeen.add(index);
    fatSectors.push(index);
  };
  for (let i = 0; i < 109; i++) addFatSector(hv.getUint32(76 + i * 4, true));
  let difatSector = hv.getUint32(68, true);
  const difatCount = hv.getUint32(72, true);
  const difatSeen = new Set<number>();
  for (let n = 0; n < difatCount && isRegularSector(difatSector); n++) {
    if (difatSeen.has(difatSector)) throw broken();
    difatSeen.add(difatSector);
    const block = dataView(sector(difatSector));
    const perSector = sectorSize / 4 - 1;
    for (let i = 0; i < perSector; i++) addFatSector(block.getUint32(i * 4, true));
    difatSector = block.getUint32(sectorSize - 4, true);
  }
  if (fatSectors.length === 0) throw broken();

  const entriesPerSector = sectorSize / 4;
  const fat = new Uint32Array(fatSectors.length * entriesPerSector);
  fatSectors.forEach((sectorIndex, k) => {
    const block = dataView(sector(sectorIndex));
    for (let i = 0; i < entriesPerSector; i++) fat[k * entriesPerSector + i] = block.getUint32(i * 4, true);
  });

  const chain = (table: Uint32Array, start: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    let current = start;
    while (isRegularSector(current)) {
      if (current >= table.length || seen.has(current)) throw broken();
      seen.add(current);
      out.push(current);
      current = table[current];
    }
    return out;
  };

  const join = (sectors: number[], size: number, getter: (sectorIndex: number) => Uint8Array): Uint8Array => {
    const out = new Uint8Array(sectors.length * size);
    sectors.forEach((sectorIndex, i) => out.set(getter(sectorIndex), i * size));
    return out;
  };

  // 2) 미니 FAT와 디렉터리
  const firstMiniFat = hv.getUint32(60, true);
  const miniFatSectors = isRegularSector(firstMiniFat) ? chain(fat, firstMiniFat) : [];
  const miniFat = new Uint32Array(miniFatSectors.length * entriesPerSector);
  miniFatSectors.forEach((sectorIndex, k) => {
    const block = dataView(sector(sectorIndex));
    for (let i = 0; i < entriesPerSector; i++) miniFat[k * entriesPerSector + i] = block.getUint32(i * 4, true);
  });

  const firstDir = hv.getUint32(48, true);
  const dirBytes = join(chain(fat, firstDir), sectorSize, sector);
  if (dirBytes.length < 128) throw broken();

  const entries: CfbEntry[] = [];
  for (let p = 0; p + 128 <= dirBytes.length; p += 128) {
    const raw = dirBytes.slice(p, p + 128);
    const rv = dataView(raw);
    const nameLength = rv.getUint16(64, true);
    const safeNameLength = Math.min(64, Math.max(0, nameLength));
    let name = "";
    if (safeNameLength >= 2) {
      const nameBytes = raw.subarray(0, safeNameLength - 2);
      name = new TextDecoder("utf-16le").decode(nameBytes);
    }
    const low = rv.getUint32(120, true);
    const high = majorVersion >= 4 ? rv.getUint32(124, true) : 0;
    entries.push({
      raw,
      type: raw[66],
      name,
      left: rv.getUint32(68, true),
      right: rv.getUint32(72, true),
      child: rv.getUint32(76, true),
      start: rv.getUint32(116, true),
      size: low + high * 2 ** 32,
    });
  }

  const root = entries[0];
  if (!root || root.type !== 5) throw broken();

  // 3) 루트의 미니 스트림
  const miniStream =
    root.size > 0
      ? join(chain(fat, root.start), sectorSize, sector)
      : new Uint8Array();

  const miniGetter = (miniIndex: number): Uint8Array => {
    if (!isRegularSector(miniIndex)) throw broken();
    const start = miniIndex * MINI_SECTOR;
    const end = start + MINI_SECTOR;
    if (end > miniStream.length) throw broken();
    return miniStream.subarray(start, end);
  };

  for (const entry of entries) {
    if (entry.type !== 2) continue;
    if (entry.size === 0) {
      entry.data = new Uint8Array();
    } else if (entry.size < MINI_CUTOFF) {
      const miniSectors = chain(miniFat, entry.start);
      const bytes = join(miniSectors, MINI_SECTOR, miniGetter);
      if (bytes.length < entry.size) throw broken();
      entry.data = bytes.slice(0, entry.size);
    } else {
      const sectors = chain(fat, entry.start);
      const bytes = join(sectors, sectorSize, sector);
      if (bytes.length < entry.size) throw broken();
      entry.data = bytes.slice(0, entry.size);
    }
  }

  const seenKids = new Set<number>();
  const kids = (parent: CfbEntry): CfbEntry[] => {
    const result: CfbEntry[] = [];
    seenKids.clear();
    const walk = (index: number, depth: number) => {
      if (index >= entries.length || index === FREESECT || seenKids.has(index) || depth > 4096) return;
      seenKids.add(index);
      const entry = entries[index];
      walk(entry.left, depth + 1);
      if (entry.type !== 0) result.push(entry);
      walk(entry.right, depth + 1);
    };
    walk(parent.child, 0);
    return result;
  };

  return { header, entries, root, kids };
}

/** 디렉터리 항목의 이름을 바꾼다. HWP는 확장자 글자 수를 그대로 두기 때문에 이름 길이는 보통 변하지 않는다. */
export function renameCfbEntry(entry: CfbEntry, newName: string): void {
  if (newName.length > 31) throw new UserError("스트림 이름이 너무 길어 바꿀 수 없어요.");
  entry.raw.fill(0, 0, 64);
  for (let i = 0; i < newName.length; i++) {
    const code = newName.charCodeAt(i);
    entry.raw[i * 2] = code & 0xff;
    entry.raw[i * 2 + 1] = code >>> 8;
  }
  dataView(entry.raw).setUint16(64, (newName.length + 1) * 2, true);
  entry.name = newName;
}

function tableBytes(values: number[], entryCount: number, fill: number): Uint8Array {
  const out = new Uint8Array(entryCount * 4);
  const view = dataView(out);
  for (let i = 0; i < entryCount; i++) view.setUint32(i * 4, i < values.length ? values[i] >>> 0 : fill, true);
  return out;
}

/**
 * 복합 문서를 512바이트 섹터의 버전 3 형식으로 다시 조립한다.
 * 모든 스트림을 빈틈없이 새로 배치하므로 원본에 있던 여유 공간도 함께 줄어든다.
 */
export function writeCfbBytes(cfb: CfbFile): Uint8Array {
  const S = 512;
  const fat: number[] = [];
  const body: Uint8Array[] = [];

  const put = (data: Uint8Array): number => {
    if (data.length === 0) return ENDOFCHAIN;
    const count = Math.ceil(data.length / S);
    const start = fat.length;
    for (let i = 0; i < count; i++) fat.push(i === count - 1 ? ENDOFCHAIN : start + i + 1);
    body.push(data);
    if (data.length % S) body.push(new Uint8Array(S - (data.length % S)));
    return start;
  };

  const miniFat: number[] = [];
  const smallParts: Uint8Array[] = [];

  for (const entry of cfb.entries) {
    if (entry.type !== 2) continue;
    const data = entry.data ?? new Uint8Array();
    if (data.length > 0xffffffff) throw new UserError("스트림 하나가 너무 커서 다시 저장할 수 없어요.");
    entry.size = data.length;
    if (data.length === 0) {
      entry.start = ENDOFCHAIN;
    } else if (data.length < MINI_CUTOFF) {
      const count = Math.ceil(data.length / MINI_SECTOR);
      entry.start = miniFat.length;
      for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? ENDOFCHAIN : miniFat.length + 1);
      const padded = new Uint8Array(count * MINI_SECTOR);
      padded.set(data);
      smallParts.push(padded);
    } else {
      entry.start = put(data);
    }
  }

  const miniStream = concatBytes(smallParts);
  cfb.root.start = put(miniStream);
  cfb.root.size = miniStream.length;

  const miniFatSectorCount = Math.ceil(miniFat.length / (S / 4));
  const firstMiniFatSector =
    miniFatSectorCount > 0 ? put(tableBytes(miniFat, miniFatSectorCount * (S / 4), FREESECT)) : ENDOFCHAIN;

  // 디렉터리 섹터: 항목 순서를 유지해야 내부 트리(왼쪽·오른쪽·자식)가 그대로 유효하다.
  const dirSectorCount = Math.max(1, Math.ceil(cfb.entries.length / 4));
  const dir = new Uint8Array(dirSectorCount * S);
  const dv = dataView(dir);
  for (let i = 0; i < dirSectorCount * 4; i++) {
    const offset = i * 128;
    const entry = cfb.entries[i];
    if (!entry || entry.type === 0) {
      dv.setUint32(offset + 68, FREESECT, true);
      dv.setUint32(offset + 72, FREESECT, true);
      dv.setUint32(offset + 76, FREESECT, true);
      continue;
    }
    dir.set(entry.raw, offset);
    if (entry.type === 2 || entry.type === 5) {
      dv.setUint32(offset + 116, entry.start >>> 0, true);
      dv.setUint32(offset + 120, entry.size >>> 0, true);
      dv.setUint32(offset + 124, 0, true);
    }
  }
  const dirStart = put(dir);

  // FAT 섹터 수와 DIFAT 섹터 수가 서로 맞아떨어질 때까지 계산한다.
  let fatSectorCount = 0;
  let difatSectorCount = 0;
  for (;;) {
    const nextFat = Math.ceil((fat.length + fatSectorCount + difatSectorCount) / (S / 4));
    const nextDifat = Math.max(0, Math.ceil((nextFat - 109) / (S / 4 - 1)));
    if (nextFat === fatSectorCount && nextDifat === difatSectorCount) break;
    fatSectorCount = nextFat;
    difatSectorCount = nextDifat;
  }

  const fatStart = fat.length;
  const difatStart = fatStart + fatSectorCount;
  while (fat.length < difatStart + difatSectorCount) fat.push(FREESECT);
  for (let i = 0; i < fatSectorCount; i++) fat[fatStart + i] = FATSECT;
  for (let i = 0; i < difatSectorCount; i++) fat[difatStart + i] = DIFSECT;
  if (fat.length > fatSectorCount * (S / 4)) throw new UserError("파일이 너무 커서 복합 문서로 저장하지 못했어요.");

  const fatBytes = tableBytes(fat, fatSectorCount * (S / 4), FREESECT);
  const difatBytes = new Uint8Array(difatSectorCount * S);
  const ddv = dataView(difatBytes);
  for (let k = 0; k < difatSectorCount; k++) {
    for (let i = 0; i < S / 4 - 1; i++) {
      const n = 109 + k * (S / 4 - 1) + i;
      ddv.setUint32(k * S + i * 4, n < fatSectorCount ? fatStart + n : FREESECT, true);
    }
    ddv.setUint32(k * S + S - 4, k < difatSectorCount - 1 ? difatStart + k + 1 : ENDOFCHAIN, true);
  }

  const header = new Uint8Array(512);
  header.set(cfb.header.subarray(0, Math.min(512, cfb.header.length)));
  const hv = dataView(header);
  hv.setUint16(24, 0x003e, true);
  hv.setUint16(26, 3, true);
  hv.setUint16(28, 0xfffe, true);
  hv.setUint16(30, 9, true);
  hv.setUint16(32, 6, true);
  for (let i = 34; i < 40; i++) header[i] = 0;
  hv.setUint32(40, 0, true);
  hv.setUint32(44, fatSectorCount, true);
  hv.setUint32(48, dirStart, true);
  hv.setUint32(52, 0, true);
  hv.setUint32(56, MINI_CUTOFF, true);
  hv.setUint32(60, firstMiniFatSector, true);
  hv.setUint32(64, miniFatSectorCount, true);
  hv.setUint32(68, difatSectorCount > 0 ? difatStart : ENDOFCHAIN, true);
  hv.setUint32(72, difatSectorCount, true);
  for (let i = 0; i < 109; i++) hv.setUint32(76 + i * 4, i < fatSectorCount ? fatStart + i : FREESECT, true);

  return concatBytes([header, ...body, fatBytes, difatBytes]);
}
