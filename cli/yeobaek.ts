#!/usr/bin/env node
/**
 * 여백 CLI — 브라우저 없이 터미널에서 HWP·HWPX 문서의 사진을 줄인다.
 * 컨테이너 처리(HWP CFB·HWPX ZIP)는 웹앱과 같은 엔진(src/core)을 쓰고,
 * 그림 인코딩만 sharp로 처리한다. 파일은 로컬에서만 읽고 로컬에만 저장한다.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { shrinkFile } from "../src/core/compress";
import { UserError } from "../src/core/errors";
import { GOAL_MAX_BYTES, GOAL_MIN_BYTES, isProfileId, PROFILES, type ProfileId } from "../src/core/profiles";
import {
  DEFAULT_TARGET_BYTES,
  formatMegabytes,
  parseGoalMegabytes,
  type CompressionSettings,
} from "../src/core/settings";
import { sharpImageOps } from "./sharp-image-ops";

const VERSION = "1.1.0";

interface CliOptions {
  files: string[];
  profile: ProfileId | null;
  targetBytes: number | null;
  outDir: string | null;
  json: boolean;
  details: boolean;
  help: boolean;
}

const USAGE = `여백 CLI v${VERSION} — HWP·HWPX 문서의 사진만 다시 압축합니다.

사용법
  npm run cli -- <파일...> [옵션]

옵션
  -t, --target <MB>                     문서 전체 목표 용량 (기본: 5MB)
  -p, --profile <light|balanced|sharp>  사진 한 장 기준 강도 (지정하면 목표 용량 대신 적용)
  -o, --out <폴더>                      결과 파일을 저장할 폴더 (기본: 원본과 같은 폴더)
      --details                         사진별 처리 결과를 함께 출력
      --json                            결과를 JSON으로 출력
  -h, --help                            이 도움말

예시
  npm run cli -- 보고서.hwp
  npm run cli -- 보고서.hwpx --profile sharp
  npm run cli -- 문서들/*.hwpx --target 5 --out ./slim
`;

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    files: [],
    profile: null,
    targetBytes: DEFAULT_TARGET_BYTES,
    outDir: null,
    json: false,
    details: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--details") {
      options.details = true;
    } else if (arg === "-p" || arg === "--profile") {
      const value = argv[++i];
      if (!isProfileId(value)) throw new UserError("--profile 값은 light, balanced, sharp 중 하나여야 해요.");
      options.profile = value;
      options.targetBytes = null;
    } else if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length);
      if (!isProfileId(value)) throw new UserError("--profile 값은 light, balanced, sharp 중 하나여야 해요.");
      options.profile = value;
      options.targetBytes = null;
    } else if (arg === "-t" || arg === "--target") {
      const value = argv[++i];
      const goal = value ? parseGoalMegabytes(value) : null;
      if (!goal) throw new UserError(`--target 값은 ${GOAL_MIN_BYTES / 1_000_000}MB에서 ${GOAL_MAX_BYTES / 1_000_000}MB 사이의 숫자여야 해요.`);
      options.targetBytes = goal.bytes;
      options.profile = null;
    } else if (arg.startsWith("--target=")) {
      const goal = parseGoalMegabytes(arg.slice("--target=".length));
      if (!goal) throw new UserError(`--target 값은 ${GOAL_MIN_BYTES / 1_000_000}MB에서 ${GOAL_MAX_BYTES / 1_000_000}MB 사이의 숫자여야 해요.`);
      options.targetBytes = goal.bytes;
      options.profile = null;
    } else if (arg === "-o" || arg === "--out") {
      const value = argv[++i];
      if (!value) throw new UserError("--out 뒤에 저장할 폴더를 적어 주세요.");
      options.outDir = value;
    } else if (arg.startsWith("--out=")) {
      options.outDir = arg.slice("--out=".length) || null;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UserError(`알 수 없는 옵션이에요: ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  return options;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function joinNames(items: string[], max = 4): string {
  if (items.length <= max) return items.join(", ");
  return `${items.slice(0, max).join(", ")} 외 ${items.length - max}개`;
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (options.help || options.files.length === 0) {
    console.log(USAGE);
    if (!options.help) process.exitCode = 2;
    return;
  }

  const settings: CompressionSettings =
    options.targetBytes !== null
      ? { mode: "target", targetBytes: options.targetBytes }
      : { mode: "profile", profileId: options.profile ?? "sharp" };
  const settingName =
    settings.mode === "target"
      ? `목표 ${formatMegabytes(settings.targetBytes)}MB 이하`
      : `${PROFILES[settings.profileId].name} · 사진당 ${PROFILES[settings.profileId].targetLabel}`;

  if (!options.json) console.log(`여백 CLI — ${settingName}\n`);
  const outDir = options.outDir ? resolve(options.outDir) : null;
  if (outDir) await mkdir(outDir, { recursive: true });

  const summaries: unknown[] = [];
  let failed = 0;
  let savedTotal = 0;

  for (const inputPath of options.files) {
    const label = basename(inputPath);
    try {
      const info = await stat(inputPath);
      if (!info.isFile()) throw new UserError("파일이 아니에요.");
      const bytes = await readFile(inputPath);
      const file = new File([bytes as unknown as BlobPart], label);
      const result = await shrinkFile(file, settings, {
        imageOps: sharpImageOps,
        previews: false,
      });

      let outputPath: string | null = null;
      if (result.changed && result.blob) {
        const targetDir = outDir ?? dirname(resolve(inputPath));
        outputPath = join(targetDir, result.name);
        await writeFile(outputPath, Buffer.from(await result.blob.arrayBuffer()));
        savedTotal += result.saved;
      }

      if (options.json) {
        summaries.push({
          input: resolve(inputPath),
          output: outputPath,
          changed: result.changed,
          name: result.name,
          before: result.before,
          after: result.after,
          saved: result.saved,
          percent: Math.round(result.percent * 10) / 10,
          goal: result.goal,
          note: result.note,
          warnings: result.warnings,
          stats: result.stats,
          records: result.records,
        });
      } else if (result.changed) {
        console.log(`✓ ${label}  ${formatBytes(result.before)} → ${formatBytes(result.after)}  (−${result.percent.toFixed(1)}%)`);
        console.log(`  저장: ${outputPath}`);
        if (result.goal) {
          console.log(`  목표 ${formatMegabytes(result.goal.targetBytes)}MB: ${result.goal.met ? "달성" : `미달 (+${formatBytes(result.goal.gap)})`}`);
        }
        for (const warning of result.warnings) console.log(`  주의: ${warning}`);
        if (options.details) {
          const touched = result.records.filter((record) => record.status === "optimized" || record.status === "lossless");
          if (touched.length > 0) {
            console.log("  사진별 결과:");
            for (const record of touched) {
              const method = record.status === "lossless" ? "메타데이터만" : record.kindAfter === "png" ? "PNG" : "JPEG";
              console.log(`    - ${basename(record.name)}: ${formatBytes(record.storedBefore)} → ${formatBytes(record.storedAfter)} · ${method} · ${record.category === "graphic" ? "그래픽" : "사진"}`);
            }
          }
          const skipped = result.records.filter((record) => record.status !== "optimized" && record.status !== "lossless");
          if (skipped.length > 0) console.log(`  원본 유지: ${joinNames(skipped.map((record) => basename(record.name)))}`);
        }
        console.log("");
      } else {
        console.log(`• ${label}  ${formatBytes(result.before)} · ${result.note}`);
        for (const warning of result.warnings) console.log(`  주의: ${warning}`);
        console.log("");
      }
    } catch (error) {
      failed++;
      const message = error instanceof UserError ? error.message : error instanceof Error ? error.message : String(error);
      if (options.json) {
        summaries.push({ input: resolve(inputPath), error: message });
      } else {
        console.error(`✗ ${label}  ${message}\n`);
      }
    }
  }

  if (options.json) {
    console.log(JSON.stringify({ version: VERSION, settings, results: summaries }, null, 2));
  } else if (options.files.length > 1) {
    console.log(`끝. ${options.files.length - failed}개 성공, ${failed}개 실패, 모두 ${formatBytes(savedTotal)} 절약.`);
  }
  if (failed > 0) process.exitCode = 1;
}

void main();
