import type { HangulDoc } from "./doc";
import { UserError } from "./errors";
import { openHwp } from "./hwp";
import { openHwpx } from "./hwpx";

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** 파일 앞부분의 매직 바이트로 HWP(복합 문서)와 HWPX(ZIP)를 구분해 연다. */
export async function openHangul(bytes: Uint8Array): Promise<HangulDoc> {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) {
    return openHwpx(bytes);
  }
  if (bytes.length >= 512 && CFB_MAGIC.every((value, index) => bytes[index] === value)) {
    return openHwp(bytes);
  }
  throw new UserError("한글 파일을 읽지 못했어요. 파일이 손상되었거나 지원하지 않는 형식이에요.");
}
