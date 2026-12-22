/** 바이트 배열을 다루는 작은 도우미들. 브라우저와 Node 어디서나 동작한다. */

export function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function toBlob(bytes: Uint8Array, type = ""): Blob {
  // Uint8Array<ArrayBufferLike>를 BlobPart로 넘길 때 TS가 보수적으로 막는 것을 피한다.
  return new Blob([bytes as unknown as BlobPart], { type });
}

/** 파일 이름을 확장자와 나눈다. 경로 구분자가 아니라 마지막 점을 기준으로 한다. */
export function splitExtension(name: string): [stem: string, ext: string] {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return [name, ""];
  return [name.slice(0, dot), name.slice(dot)];
}

/** "BinData/" 같은 앞 경로를 떼고 사람이 읽기 좋은 이름만 남긴다. */
export function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

export function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}
