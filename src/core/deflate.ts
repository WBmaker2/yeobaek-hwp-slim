import { concatBytes, toBlob } from "./bytes";
import { UserError } from "./errors";

/** 한 번에 풀어 내는 데이터의 최대 크기. 손상되거나 악의적인 압축 폭탄을 막는다. */
export const MAX_INFLATED_BYTES = 256_000_000;

async function pump(stream: CompressionStream | DecompressionStream, data: Uint8Array): Promise<Uint8Array> {
  const source = toBlob(data);
  const output = source.stream().pipeThrough(stream as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(output).arrayBuffer());
}

async function pumpDecompress(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const source = toBlob(data);
  const output = source.stream().pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const reader = output.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UserError("압축을 풀면 너무 커지는 데이터가 있어요.");
      }
      chunks.push(value);
    }
  }
  return concatBytes(chunks);
}

/**
 * HWP 스트림은 raw deflate 데이터 끝에 크기·검사값 8바이트를 덧붙이기도 한다.
 * 브라우저의 DecompressionStream은 그 꼬리를 오류로 보므로, 실패하면 꼬리를 떼고 다시 푼다.
 */
export async function inflateRaw(
  data: Uint8Array,
  allowTrailing = true,
  maxBytes = MAX_INFLATED_BYTES,
): Promise<Uint8Array> {
  const tails = allowTrailing ? [0, 8, 4] : [0];
  let firstError: unknown;
  for (const tail of tails) {
    const body = tail === 0 ? data : data.subarray(0, Math.max(0, data.length - tail));
    try {
      return await pumpDecompress(body, maxBytes);
    } catch (error) {
      if (error instanceof UserError) throw error;
      firstError ??= error;
    }
  }
  throw firstError instanceof Error ? firstError : new Error("deflate 데이터를 풀지 못했습니다.");
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  return pump(new CompressionStream("deflate-raw"), data);
}

/** PNG의 IDAT 청크는 zlib 형식(deflate + 헤더/검사값)을 쓴다. */
export async function deflateZlib(data: Uint8Array): Promise<Uint8Array> {
  return pump(new CompressionStream("deflate"), data);
}
