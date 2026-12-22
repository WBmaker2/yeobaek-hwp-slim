# 호환성 검증 기록

기준일: 2026-12-22 (v1.1.0)

## 1. 이 기기에서 확인한 범위

이 개발 기기에는 한컴오피스 한글 대신 **HOP(Open HWP) 0.4.5**가 설치되어 있어, HOP으로 결과 파일의 열기·렌더링·편집·저장·인쇄 대화상자·PDF 내보내기를 검증했습니다. HOP은 rhwp 엔진을 사용하는 HWP/HWPX 뷰어·편집기입니다.

실제 **한컴오피스 한글** 자체의 열기·편집·저장·인쇄는 별도로 확인이 필요하며, 아래 4장에 수동 체크리스트를 남겼습니다.

추가로 다음 독립 도구로 컨테이너 구조와 그림을 검증했습니다.

- Python `zipfile`: ZIP 무결성(`testzip`), 중앙 디렉터리, 항목 이름
- Python `olefile`: HWP 복합 문서 스트림 목록·내용
- Pillow: 결과 그림 디코딩, 형식·해상도·모드·알파 채널 확인
- XML 정규식 검사: `Contents/content.hpf`의 `href`와 `BinData/` 항목 일치, 누락·고아 항목 없음
- Vitest 단위 테스트: CFB/ZIP 재조립, DocInfo 확장자 길이 변경, 메타데이터 제거, 예산 배분, 암호 문서 거절 등
- ego-browser(Chromium 기반): 실제 업로드·다운로드·오프라인·Worker·취소·미리보기·접근성 검사

## 2. HOP 0.4.5 검증 결과 (2026-12-22)

HOP은 `/Applications/HOP.app`(bundle `net.golbin.hop`, 버전 0.4.5)이며, cua-driver로 실제 창을 조작해 확인했습니다.

| 문서 | HOP 동작 | 결과 |
| --- | --- | --- |
| `pic2-four_가볍게.hwp` (CLI·균형) | 열기 | 2쪽, 압축된 유화 3장이 원래 배치대로 표시됨 |
| `edit-test.hwp` (위 파일의 복사본) | 편집 → 저장 | 본문에 ` [HOP-TEST]` 입력, 수정 표시 확인 후 `File > Save` → “저장 완료”. `olefile`로 다시 읽어 BodyText에 `HOP-TEST`가 UTF-16LE로 들어 있고 BinData 3장이 그대로 디코딩됨을 확인 |
| `edit-test.hwp` | 인쇄 | `File > Print...` → macOS 인쇄 시트가 “Page 1 of 3” 미리보기와 프린터 목록을 표시. 실제 출력은 하지 않고 Cancel |
| `hwp3-sample16_가볍게.hwp` (CLI·가볍게) | 열기 → PDF 내보내기 | 65쪽 문서로 열림. HOP PDF 내보내기 완료, 65쪽 PDF 생성. BMP에서 JPEG로 바뀐 그림이 들어간 18쪽(시스템 구성도)·40쪽(조직도) 등이 정상 렌더링됨 |
| `rda-plan_가볍게.hwpx` (CLI·균형) | 열기 → PDF 내보내기 | 21쪽 문서로 열림. HOP PDF 21쪽 정상 생성. 1쪽 로고(BMP→PNG) 정상 표시 |
| `mois-plan_가볍게.hwpx` (브라우저 v1.0 생성, 팔레트 PNG 포함) | 열기 → PDF 내보내기 | 16쪽 문서로 열림. HOP PDF 16쪽 정상 생성. 2쪽 그래픽 아이콘과 14쪽 도표가 정상 표시 |

- HOP 제품 UI는 이 버전에서 HWPX 저장을 지원하지 않으므로, HWPX는 열기·렌더링·PDF 내보내기로 검증했습니다. HWP는 편집·저장까지 확인했습니다.
- HOP은 인쇄·PDF 내보내기 과정에서 rhwp 레이아웃 엔진을 사용합니다. 따라서 “HOP에서 열리고 PDF로 정상 출력됨”은 rhwp 계열 뷰어와 인쇄 파이프라인에서 레이아웃과 그림이 유지된다는 증거입니다.
- 증거 이미지는 `docs/evidence/`에 있습니다. (HOP이 내보낸 PDF에서 해당 쪽을 렌더링한 것)

## 3. 독립 도구 검증 결과

| 문서 | 형식 | 조건 | 결과 |
| --- | --- | --- | --- |
| `pic2-four.hwp` | HWP | 균형 | 1.16MB → 873KB, 사진 3장 JPEG 재압축, `olefile`로 스트림 확인 |
| `exam_eng.hwp` | HWP | 균형 (v1.0) | 3.49MB → 555KB, BMP→JPEG 확장자·DocInfo 일치 확인 |
| `hwp3-sample16.hwp` | HWP | 가볍게 | `.BMP`→`.jpg` 이름·DocInfo 변경, WMF 2개 유지, 스트림 무결성 확인 |
| `rda-plan.hwpx` | HWPX | 균형 | `image1.bmp`→`image1.jpg`, `content.hpf`의 `href`·`media-type` 갱신 확인 |
| `mois-plan.hwpx` | HWPX | 목표 0.5MB | 6.80MB → 475KB, 목표 달성, 투명 PNG 팔레트 변환(알파 0 유지), 그래픽 PNG·사진 JPEG 분류 확인 |
| `mois-plan.hwpx` | HWPX | 목표 1.5MB | 6.80MB → 660KB, 목표 달성, 남는 예산으로 JPEG 화질 상향 확인 |
| `sample16-hwpx.hwpx` | HWPX | 목표 0.5MB | 고정 WMF 2개 때문에 목표 미달 안내(2.97MB), 미달 이유·경고 확인 |
| `test-image.hwpx`, `embedded-images.hwpx`, `aligns.hwp` | HWPX/HWP | 균형 | 목표를 넘는 사진 없음 → 변경 없음 안내 |
| `password-12345.hwp` | HWP | 암호 | “암호가 걸린 문서” 안내 후 거절 |
| 합성 `edge.hwpx` | HWPX | EXIF 방향 6 JPEG + 애니메이션 GIF + TIFF | 방향 6 유지, 비율 유지, GIF·TIFF 바이트 동일 유지 |
| CLI `mois-plan.hwpx` | HWPX | 목표 0.5MB (sharp) | 6.80MB → 476KB, ZIP·이미지 디코딩 확인 |
| CLI `rda-plan.hwpx` | HWPX | 균형 (sharp) | 500KB → 307KB, 매니페스트 누락·고아 없음 |

## 4. 실제 한컴오피스 수동 체크리스트

결과 파일을 받은 뒤 한컴오피스 한글에서 아래를 확인해 주세요.

### 모든 결과 파일 공통

- [ ] 문서가 오류 없이 열린다.
- [ ] 그림이 원래 자리와 크기로 보인다. (회전된 사진은 올바른 방향)
- [ ] 글자·표·수식·도형이 원본과 같다.
- [ ] 그림을 선택해 크기·자르기·테두리·효과를 편집할 수 있다.
- [ ] 문서를 다시 저장했을 때 오류가 없다.
- [ ] 인쇄 미리보기와 PDF로 저장하기가 정상이다.

### HWPX

- [ ] `그림 속성`에서 그림이 정상 표시되고, 다른 이름으로 저장 후 다시 열어도 유지된다.
- [ ] 투명한 로고·도장의 배경이 살아 있다.
- [ ] 문서 캡처·QR·직인이 또렷하다.

### HWP

- [ ] BMP에서 JPEG/PNG로 바뀐 그림이 정상 표시된다. (예: `BIN0004.bmp`→`BIN0004.jpg`)
- [ ] 그림 교체·삭제 후 저장이 정상이다.
- [ ] 문서 정보·미리보기(탐색기 썸네일)가 유지된다.

### 문제가 생겼을 때

1. 원본 파일을 열어 문제가 결과 파일에서만 생기는지 확인합니다.
2. 어떤 문서·강도·설정(목표 모드 여부)에서 생겼는지 적습니다.
3. 가능하면 한글에서 다시 저장한 파일과 함께 제보합니다. 이 저장소의 `tests/fixtures/`에 공개 가능한 표본으로 추가해 회귀 테스트로 고정합니다.

## 5. 알려진 형식 한계

- 암호·배포용·보안·인증 문서는 열지 않고 거절합니다.
- HWP 3.x 이하, HWPX가 아닌 ZIP, ZIP64·다중 디스크 ZIP은 지원하지 않습니다.
- TIFF, WMF/EMF, 움직이는 GIF·PNG·WebP, 사진이 아닌 OLE 개체는 원본을 유지합니다.
- HWPX에 표시 크기가 상대 단위(`widthRelTo`가 `ABSOLUTE`가 아님)로 적힌 그림은 DPI 힌트를 쓰지 않습니다.
- CLI의 BMP 디코더는 무압축 8·24·32비트 BMP만 지원합니다. 압축 BMP(RLE 등)는 원본 유지로 넘어갑니다.
- CLI는 sharp를 쓰므로 브라우저 Canvas와 팔레트 PNG 결과 크기가 조금 다를 수 있습니다.
