# 여백. — 한글 문서(HWP·HWPX) 용량 줄이기

HWP 5.0(`.hwp`)과 HWPX(`.hwpx`) 문서 속 **사진만 다시 압축**해 파일 크기를 줄이는 브라우저 웹앱과 CLI입니다. 글·표·수식·도형과 문서 구조는 그대로 두고, 새 파일 이름 뒤에 `_가볍게`를 붙여 저장합니다. 파일은 서버로 전송되지 않고 지금 쓰는 기기 안에서만 처리됩니다.

- 배포 주소: **https://wbmaker2.github.io/yeobaek-hwp-slim/**
- 사이트 이름·디자인·UI·UX·문구는 참고 사이트와 겹치지 않게 새로 만들었습니다. (국제 타이포그래픽 양식 기반의 **여백** 브랜드)
- 설치·서버·계정·분석 도구가 없는 정적 사이트이며, PWA로 오프라인 동작과 파일 연결(`.hwp`/`.hwpx`로 열기)을 지원합니다.
- 디자인과 접근성 기록: [docs/DESIGN.md](docs/DESIGN.md)
- 구현 계획: [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md)
- 호환성 검증: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- 변경 기록: [docs/UPDATELOG.md](docs/UPDATELOG.md) · [CHANGELOG.md](CHANGELOG.md)

## 주요 기능

### 압축 방식 두 가지

- **강도 선택**
  - 가볍게: 사진 한 장당 300KB 이하, 긴 변 1280px 이내, 150DPI (업로드·메신저)
  - 균형: 500KB 이하, 1600px 이내, 220DPI (권장)
  - 선명하게: 1MB 이하, 2200px 이내, 300DPI (인쇄·제출, 기본)
- **목표 용량에 맞추기(기본 5MB 이하)**: 예를 들어 `5MB 이하`를 입력하면 문서 전체가 목표 이하가 되도록 사진 예산을 자동 배분합니다. 사진이 많은 큰 문서(예: 200MB·200장 이상)는 강도별 사진당 목표만으로는 결과가 커질 수 있으므로, 문서 전체 목표를 정하는 이 모드를 쓰면 사진 한 장당 예산을 자동으로 낮춰 더 줄입니다.
  - 물 채우기(water-filling)로 가장 큰 상한을 먼저 구하고, 남는 예산이 있으면 화질을 되돌립니다.
  - 사진이 아닌 개체(예: WMF)가 이미 목표보다 크면 사진을 망가뜨리지 않고 균형 잡힌 품질로 줄인 뒤, 미달 이유와 부족한 용량을 알려줍니다.

### 그림 처리

- **무손실 우선**: 썸네일·촬영 정보·주석 같은 메타데이터를 픽셀 변화 없이 먼저 정리합니다. (JPEG 방향 값과 ICC/JFIF/Adobe 색상 정보는 유지)
- **그림 종류 판별**: 표본 픽셀의 색 다양성과 상위 색상 점유율로 `사진`과 `그래픽`을 나눕니다.
  - 사진 → JPEG (흰 바탕 합성)
  - 도장·직인·QR·문서 캡처·로고 같은 그래픽 → 또렷한 255색 팔레트 PNG
  - 투명한 그림 → 알파 채널을 살린 팔레트 PNG
- **DPI 기반 해상도**: HWPX 본문의 `<hp:pic>` 안 `<hp:sz>`와 `binaryItemIDRef`를 읽어 그림 표시 크기(인치)를 구하고, `표시 크기 × DPI`를 최소·최대 범위 안에서 적용합니다.
- **회전 정보 유지**: JPEG EXIF 방향 값을 읽어 픽셀을 회전하지 않고 다룬 뒤 결과에 다시 붙입니다.
- **건드리지 않는 것**: 움직이는 GIF·PNG·WebP, TIFF, WMF/EMF, 사진이 아닌 개체, 이미 목표보다 작은 사진(프로필 모드)
- **안전한 판단**: 그림이 파일 안에서 실제로 차지하는 크기(압축된 저장 크기)를 기준으로 후보를 고르고, 기본적으로 원본보다 작아질 때만 바꿉니다. 최종 결과가 원본보다 작지 않으면 저장 버튼을 보여주지 않습니다.

### 작업대

- 여러 파일을 차례로 백그라운드 Worker에서 처리하며 파일별 진행률과 전체 진행률을 보여줍니다. Worker를 쓸 수 없으면 메인 스레드로 자동 전환합니다.
- **취소**(대기 중·처리 중), **다시 시도**, 파일별 **설정 변경 후 재압축**(가볍게·균형·선명하게·목표 용량)
- 결과 2개 이상은 **모두 ZIP으로 저장**
- **사진별 결과 보기**: 종류·처리 방식·파일 내 전/후 크기·해상도·비교 버튼이 있는 표
- **전/후 미리보기 창**: 앞쪽 최대 24장의 축소 이미지를 나란히 비교
- 목표 달성/미달 배지, 미달 이유, 원본 유지 사유, 메타데이터만 정리한 정도를 표시

### 오프라인·설치·개인정보

- PWA: 한 번 열면 화면·기능·Worker가 캐시되어 인터넷 없이도 동작합니다.
- `file_handlers`: 설치한 앱에 `.hwp`/`.hwpx`를 연결해 ‘여백으로 열기’로 받을 수 있습니다. (지원 브라우저)
- 새 서비스 워커가 준비되면 “새 버전이 준비됐어요” 토스트를 띄웁니다.
- 처리 원칙 창에서 외부 연결 차단 상태를 확인할 수 있습니다.
- 배포본 CSP: `connect-src 'none'`으로 페이지의 외부 연결과 fetch·XHR·WebSocket을 모두 막습니다. 외부 폰트·CDN·분석 스크립트를 쓰지 않습니다.

### Node CLI

브라우저 없이 터미널에서 같은 컨테이너 엔진으로 여러 문서를 처리할 수 있습니다. 그림 인코딩만 `sharp`(libvips)를 씁니다.

```bash
npm install
npm run cli -- 보고서.hwp
npm run cli -- 문서들/*.hwpx --profile sharp --out ./slim
npm run cli -- 시험지.hwpx --target 5 --details
npm run cli -- 큰문서.hwpx --target 2.5 --json
```

- `-t, --target <MB>` (0.1~200, 기본 5MB)
- `-p, --profile <light|balanced|sharp>` (지정하면 목표 용량 대신 사진당 강도 기준 적용)
- `-o, --out <폴더>`
- `--details` 사진별 결과 출력, `--json` JSON 출력, `-h, --help`
- CLI의 BMP 디코더는 무압축 8·24·32비트 BMP를 지원합니다.

## 실행 방법

Node.js 20.19 이상(또는 22.12 이상)이 필요합니다.

```bash
npm install
npm run dev      # http://127.0.0.1:5173/yeobaek-hwp-slim/ 개발 서버
npm run build    # dist/ 정적 배포본 + sw.js 생성
npm run preview  # http://127.0.0.1:4173/yeobaek-hwp-slim/ 배포본 미리보기
npm test         # 단위 테스트
npm run cli -- --help
```

`npm run build`는 `tsc --noEmit` 뒤 Vite 빌드를 하고, 마지막에 `dist/sw.js`(오프라인 서비스 워커)를 생성합니다. Worker 코드는 `dist/assets/worker-*.js`로 함께 빌드되어 오프라인 캐시에 포함됩니다.

### 배포

GitHub Pages 프로젝트 사이트(`https://wbmaker2.github.io/yeobaek-hwp-slim/`)를 기준으로 `vite.config.ts`의 `base`가 `/yeobaek-hwp-slim/`로 설정되어 있습니다. 다른 곳(루트 도메인 등)에 올리려면 `base`를 바꾸고 다시 빌드하세요.

- `main` 브랜치에 푸시하면 `.github/workflows/deploy.yml`이 테스트·빌드 후 GitHub Pages에 배포합니다.
- `.github/workflows/ci.yml`은 같은 저장소에서 단위 테스트·타입 검사·빌드·CLI 스모크 테스트를 실행합니다.
- `public/manifest.webmanifest`의 `start_url`·`scope`·`icons`·`file_handlers.action`은 상대 경로라서 어떤 `base`에서도 동작합니다.
- 서비스 워커와 PWA 설치는 HTTPS(또는 `localhost`)에서 동작합니다.

## 사용 방법 (웹)

1. 첫 화면 작업대에서 압축 강도를 고르거나 **목표 용량에 맞추기**를 골라 숫자(기본 5MB)를 입력합니다.
2. `.hwp`/`.hwpx` 파일을 끌어다 놓거나 **파일 선택**을 누릅니다. 페이지 어디에든 끌어다 놓아도 됩니다.
3. 작업대에 파일별 진행 상황이 나타납니다. 끝나면 바뀐 용량과 비율, 목표 달성 여부를 확인하고 **저장**을 누릅니다.
4. 필요하면 **사진별 결과 보기**를 펼쳐 사진별 처리 내용과 전/후 미리보기를 확인합니다.
5. 결과가 2개 이상이면 **모두 ZIP으로 저장**으로 한 번에 받을 수 있습니다.

원본 파일은 수정되지 않으며, 결과는 페이지를 닫거나 **목록 비우기**를 누르면 메모리에서 사라집니다.

## 저장소 구조

```
index.html                  화면 골격, 아이콘 스프라이트, 안내·미리보기 대화 상자, 새 버전 토스트
src/
  main.ts                   작업 목록, 진행률, 취소·재시도, 결과 표, 미리보기, ZIP, 오프라인·파일 연결·업데이트
  styles.css                디자인 토큰과 반응형 스타일
  assets/fonts/             Pretendard Variable(woff2)와 OFL 라이선스
  core/
    compress.ts             압축 전체 흐름, 무손실 우선, 목표 용량 배분, 진단 기록
    budget.ts               물 채우기(water-fill) 예산 함수
    worker.ts               Web Worker 진입점 (shrink/abort 프로토콜)
    worker-client.ts        Worker 실행·취소·메인 스레드 폴백
    image.ts                캔버스(창/Offscreen) 추상화, 분류, 메타데이터 정리, JPEG/팔레트 PNG, 미리보기
    image-ops.ts            그림 연산 인터페이스 (브라우저/CLI 교체 지점)
    settings.ts             강도·목표 설정 모델과 검증
    hwpx.ts                 ZIP 항목·content.hpf 갱신, 표시 크기(DPI 힌트) 읽기
    hwp.ts                  CFB·DocInfo 레코드 재조립·BinData 스트림 처리
    zip.ts / cfb.ts         컨테이너 읽기·쓰기
    deflate.ts / crc32.ts   압축 유틸리티(해제 상한 포함)
    hangul.ts / profiles.ts / sniff.ts / types.ts / doc.ts / errors.ts / bytes.ts
    index.ts                코어 공개 API
cli/
  yeobaek.ts                Node CLI 진입점 (tsx로 실행)
  sharp-image-ops.ts        sharp 기반 그림 연산 + 무압축 BMP 디코더
public/                     favicon, PWA 매니페스트(file_handlers 포함), 아이콘
vite.config.ts              빌드, CSP 주입, 서비스 워커 생성 플러그인
tests/                      Vitest 단위 테스트와 공개 문서 표본
scripts/generate-icons.py   PNG 아이콘 생성 스크립트
docs/                       설계·접근성, 구현 계획, 호환성, 업데이트 내역
.github/workflows/ci.yml    CI (테스트·빌드·CLI 스모크)
.github/workflows/deploy.yml GitHub Pages 배포
```

## 엔진 동작 요약

### 무손실 우선

1. 후보 사진을 읽고 `sniffImageKind`로 실제 형식을 확인합니다.
2. JPEG는 EXIF(방향 최소 정보만 유지)·XMP·코멘트를, PNG는 `tEXt`·`zTXt`·`iTXt`·`tIME`·`eXIf` 청크를 제거합니다.
3. 저장 크기가 줄면 먼저 반영합니다. 프로필 모드에서 이미 목표 아래가 되면 손실 압축을 하지 않고 `메타데이터만 정리`로 끝냅니다.
4. 목표 모드에서 무손실 정리만으로 목표를 맞추면 나머지 사진은 손대지 않습니다.

### 목표 용량 배분

```
고정 비용 = 컨테이너 오버헤드 + 사진이 아닌 항목 + 너무 작아 건너뛴 사진
예산 = 목표 − 예약(2KB) − 고정 비용
cap = waterFillCap(압축 가능한 사진 크기들, 예산)   // Σmin(크기, cap) ≤ 예산
1차: 각 사진을 min(cap, 현재 크기 − 512) 이하로 최적화
2차: 남는 예산이 목표의 2% 이상이면 압축한 사진들의 상한을 올려 최대 6회 재최적화
     (팔레트 PNG처럼 더 커지지 않는 사진은 제외)
```

- 고정 비용이 이미 목표를 넘으면 사진을 최소 품질까지 낮춰도 소용없으므로, 균형 프로필 상한으로 줄이고 정확한 미달 이유를 표시합니다.

### 그림 분류

- 표본 256px에서 5비트 RGB 히스토그램을 만듭니다.
- 알파 < 250인 픽셀이 있으면 투명 그림 → 팔레트 PNG
- 상위 8색 점유율 ≥ 88% 또는 서로 다른 색 비율 ≤ 3.5% → 그래픽 → 팔레트 PNG
- 그 외 → 사진 → JPEG (긴 변 후보를 줄여 가며 화질 범위에서 목표를 넘지 않는 최고 화질을 이진 탐색)

### HWPX

1. ZIP 중앙 디렉터리를 읽고 ZIP64·다중 디스크·암호 표시·해제 256MB 초과를 방어합니다.
2. `META-INF/manifest.xml`의 암호화 정보(`encryption-data`)를 확인합니다.
3. `BinData/` 항목의 **압축된 저장 크기**를 기준으로 후보를 고릅니다.
4. 확장자가 바뀌면 항목 이름을 바꾸고 `Contents/content.hpf`·`META-INF` 참조의 인용된 경로만 치환합니다. `media-type`은 한컴 관례(`image/jpg`, `image/png`)에 맞추고, 바뀐 항목의 낡은 `hashkey`는 지웁니다.
5. `mimetype`은 첫 항목 그대로 둡니다.

### HWP

1. CFB의 FAT·미니 FAT·디렉터리 트리를 읽고 `FileHeader` 서명과 압축·암호·배포·보안 플래그를 확인합니다.
2. `DocInfo`를 레코드 목록으로 파싱합니다. 그림 확장자 길이가 달라지면 `BIN_DATA` payload와 레코드 헤더 크기를 다시 계산해 DocInfo 전체를 재조립합니다.
3. 그림이 작아질 때만 교체합니다. 목표 모드의 화질 되돌리기에서만 `allowGrow`로 더 큰 그림을 허용합니다.
4. 모든 스트림을 512바이트 섹터 버전 3 복합 문서로 다시 조립합니다. 디렉터리 항목 순서와 트리, CLSID·시각·속성은 보존합니다.

## 테스트

```bash
npm test
```

- `tests/container.test.ts`
  - CFB 재조립 전후 스트림·디렉터리 순서 보존, HWPX ZIP 재조립 보존
  - HWP 그림 교체, 더 큰 데이터 거절, `allowGrow` 화질 되돌리기, `.bmp`→`.jpg` 이름·DocInfo 확장자 동시 변경, 암호·배포·보안 문서 거절
  - HWPX `.bmp`→`.jpg` 이름·`content.hpf`의 `href`·`media-type` 갱신, `hashkey` 정리, 이미 작은 항목 거절과 `allowGrow`, 암호화 HWPX 거절
  - 줄일 사진이 없는 문서, 잘못된 확장자 처리
- `tests/engine.test.ts`
  - 물 채우기 예산 배분, 목표 설정 파싱·검증
  - DocInfo 레코드 재조립(확장자 길이 변경, 0xFFF 이상 확장 크기)
  - JPEG·PNG 무손실 메타데이터 정리
  - 목표 모드에서 이미 목표 이하인 파일 처리
- `tests/image-meta.test.ts`
  - 리틀·빅 엔디언 EXIF 방향 읽기, EXIF 없는 JPEG, 정지 GIF
- 브라우저(ego-browser) 수동 검증
  - 실제 표본 업로드 → 다운로드 → `olefile`/`zipfile`/Pillow 검증
  - 목표 0.5MB·1.5MB 달성, 목표 미달 안내, 무손실 정리, 그래픽 PNG·사진 JPEG·투명 PNG, DPI 해상도
  - Worker 처리·취소·대기 취소·재시도·설정 변경 재압축·메인 스레드 폴백
  - 전/후 미리보기, 사진별 결과 표, 새 버전 토스트, 파일 연결 매니페스트(`Page.getAppManifest` 오류 0)
  - 오프라인 새로 고침 뒤 Worker까지 동작
  - axe-core(WCAG 2.0/2.1/2.2 A·AA + best-practice) 결과 목록·미리보기 창 위반 0건
  - 모바일 320×640·375×667·390×844에서 파일 선택 버튼이 첫 화면에 노출되고 가로 넘침 없음
- **HOP(Open HWP) 0.4.5(rhwp 엔진) 실사용 검증**
  - `pic2-four_가볍게.hwp` 열기·이미지 3장 렌더링, `edit-test.hwp`에 본문 ` [HOP-TEST]` 입력 → `File > Save` → “저장 완료” 확인, `olefile`로 BodyText·BinData 재검증
  - `File > Print...` → macOS 인쇄 시트에 “Page 1 of 3” 미리보기 표시(실제 출력 없이 Cancel)
  - `hwp3-sample16_가볍게.hwp`(BMP→JPEG, 65쪽) HOP PDF 내보내기 성공, 18쪽·40쪽 그림 정상
  - `rda-plan_가볍게.hwpx`(21쪽), 브라우저 생성 `mois-plan_가볍게.hwpx`(16쪽) HOP PDF 내보내기 성공, 로고·그래픽 아이콘 정상
  - 증거 이미지: `docs/evidence/`
- 실제 한컴오피스 한글 자체의 검증은 이 기기에 설치되어 있지 않아 수동 체크리스트로 남겼습니다. [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)

## 알려진 한계

- HWP 3.x 이하, 암호가 걸린 문서, 배포용 문서, 보안·인증 문서는 지원하지 않습니다.
- TIFF, WMF/EMF, 움직이는 그림은 건드리지 않습니다. HWPX에 상대 단위로 표시 크기가 적힌 그림은 DPI 힌트를 쓰지 않습니다.
- 사진이 아닌 큰 개체(OLE, 도형)는 줄이지 않으므로 파일이 여전히 클 수 있습니다.
- 200MB가 넘는 파일은 처리하지 않습니다. 브라우저 메모리 한도에 따라 그보다 작은 파일도 실패할 수 있습니다.
- 목표 모드에서도 화질 상한(최대 긴 변 2200px, JPEG 화질 92)에 먼저 도달하면 목표보다 훨씬 작게 끝날 수 있습니다.
- 사진을 JPEG로 바꾸거나 해상도를 낮추면 크게 인쇄할 때 원본보다 흐릿할 수 있습니다. 원본을 함께 보관하세요.
- CLI는 sharp를 쓰므로 브라우저 Canvas와 팔레트 PNG 결과 크기가 조금 다를 수 있고, 압축 BMP(RLE 등)는 원본 유지로 넘어갑니다.
- 한컴오피스 한글 자체에서의 열기·편집·저장·인쇄는 아직 확인하지 못했습니다. HOP 0.4.5에서는 열기·편집·저장·인쇄 대화상자·PDF 내보내기를 확인했습니다.

## 글꼴과 표본

- **Pretendard Variable** — © 2021 Kil Hyung-jin, SIL Open Font License 1.1. 라이선스 전문은 `src/assets/fonts/OFL.txt`.
- `tests/fixtures/`의 문서 표본은 형식 호환성 확인용이며 출처는 `tests/fixtures/README.md`에 적었습니다.
