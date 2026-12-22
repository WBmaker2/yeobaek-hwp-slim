import type { ContainerFormat, OutputImageKind } from "./types";

/** HWP/HWPX 문서 안의 그림 하나. read로 실제 그림 바이트를 꺼내고 write로 바꿔 넣는다. */
export interface DocBin {
  /** 사람이 읽기 위한 경로 (예: BinData/image5.bmp) */
  name: string;
  /** 파일 안에서 이 그림이 현재 실제로 차지하는 바이트 수(압축된 저장 크기) */
  size: number;
  /**
   * HWPX 본문에 표시된 그림의 긴 변 크기(인치). 문서에 표시 크기가 있으면
   * DPI 기준으로 필요한 해상도를 계산하는 데 쓴다. 알 수 없으면 undefined.
   */
  displayInches?: number;
  read(): Promise<Uint8Array>;
  /**
   * 그림을 바꿔 넣는다. 기본값(allowGrow=false)에서는 저장 크기가 원본보다 작아질 때만 반영한다.
   * allowGrow=true는 목표 용량 안에서 남는 예산으로 화질을 되돌릴 때만 쓴다.
   * 성공하면 size가 새 저장 크기로 바뀐다. 형식이 바뀌면 확장자와 패키지 연결 정보도 함께 고친다.
   */
  write(data: Uint8Array, target: OutputImageKind, allowGrow?: boolean): Promise<boolean>;
}

export interface HangulDoc {
  format: ContainerFormat;
  bins: DocBin[];
  save(): Promise<Blob>;
}
