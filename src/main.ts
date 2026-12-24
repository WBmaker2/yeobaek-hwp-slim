import "./styles.css";
import { UserError } from "./core/errors";
import { isProfileId, PROFILES } from "./core/profiles";
import {
  DEFAULT_TARGET_BYTES,
  defaultSettings,
  formatMegabytes,
  parseGoalMegabytes,
  settingEqual,
  settingsFromSelectValue,
  settingSelectValue,
  type CompressionSettings,
} from "./core/settings";
import type { ImageCategory, ImageRecord, ProgressUpdate, ShrinkResult } from "./core/types";
import { runShrink, type ShrinkRun } from "./core/worker-client";
import { createStoredZip } from "./core/zip";

/* ───────────────────────── 작은 도우미들 ───────────────────────── */

const SVG_NS = "http://www.w3.org/2000/svg";
const koNumber = new Intl.NumberFormat("ko-KR");

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} 요소를 찾지 못했습니다.`);
  return node as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name: string, className = "icon"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) {
    const digits = bytes >= 100_000_000 ? 1 : 2;
    return `${(bytes / 1_000_000).toFixed(digits)} MB`;
  }
  if (bytes >= 1_000) return `${koNumber.format(Math.round(bytes / 1_000))} KB`;
  return `${koNumber.format(bytes)} B`;
}

/** 0.1% 단위로 반올림하되, 아주 작은 변화가 0.0%로 보이지 않게 최소 0.1%로 표시한다. */
function formatPercent(percent: number): string {
  const rounded = Math.round(percent * 10) / 10;
  return `${(rounded > 0 && rounded < 0.1 ? 0.1 : rounded).toFixed(1)}%`;
}

function safeBaseName(name: string): string {
  return name.trim() || "이름 없는 파일";
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function formatChipLabel(fileName: string): string {
  const ext = /\.([^.]+)$/.exec(fileName)?.[1]?.toUpperCase();
  if (ext === "HWP") return "HWP";
  if (ext === "HWPX") return "HWPX";
  return "확인 필요";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function dimensionsText(width?: number, height?: number): string {
  return width && height ? `${width}×${height}` : "—";
}

function categoryLabel(category: ImageCategory): string {
  if (category === "photo") return "사진";
  if (category === "graphic") return "그래픽";
  return "—";
}

function recordStatusInfo(record: ImageRecord): { label: string; tagClass: string; reason?: string } {
  switch (record.status) {
    case "optimized":
      return { label: record.losslessSaved ? "정리+압축" : "압축됨", tagClass: "ok" };
    case "lossless":
      return { label: "메타데이터 정리", tagClass: "ok", reason: record.reason };
    case "animated":
      return { label: "움직임 유지", tagClass: "", reason: record.reason };
    case "unsupported":
      return { label: "지원 안 함", tagClass: "", reason: record.reason };
    case "failed":
      return { label: "읽지 못함", tagClass: "warn", reason: record.reason };
    default:
      return { label: "원본 유지", tagClass: "", reason: record.reason };
  }
}

function methodText(record: ImageRecord): string {
  if (record.status === "lossless") return "메타데이터만 정리 (무손실)";
  if (record.status !== "optimized") return "";
  if (record.kindAfter === "png" && record.transparent) return "투명 PNG";
  if (record.kindAfter === "png" && record.category === "graphic") return "그래픽 → PNG";
  if (record.kindAfter === "jpeg") return "사진 → JPEG";
  return "";
}

function jobActionButton(className: string, iconName: string, label: string, ariaLabel: string): HTMLButtonElement {
  const button = el("button", `btn ${className}`);
  button.type = "button";
  button.setAttribute("aria-label", ariaLabel);
  button.append(icon(iconName), el("span", undefined, label));
  return button;
}

/* ───────────────────────── 화면 요소 ───────────────────────── */

const pickButton = byId<HTMLButtonElement>("pickButton");
const fileInput = byId<HTMLInputElement>("fileInput");
const workbench = byId<HTMLElement>("workbench");
const workTitle = byId<HTMLHeadingElement>("workTitle");
const jobList = byId<HTMLElement>("jobList");
const workbenchTools = byId<HTMLElement>("workbenchTools");
const ledgerStrip = byId<HTMLElement>("ledgerStrip");
const ledgerNumbers = byId<HTMLElement>("ledgerNumbers");
const ledgerDelta = byId<HTMLElement>("ledgerDelta");
const queueAnnouncer = byId<HTMLElement>("queueAnnouncer");
const goalSizeInput = byId<HTMLInputElement>("goalSize");
const targetRadio = byId<HTMLInputElement>("strengthTarget");
const targetBody = document.querySelector<HTMLElement>(".target-body");
const strengthInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="strength"]'));

const previewTitle = byId<HTMLHeadingElement>("previewTitle");
const previewMeta = byId<HTMLElement>("previewMeta");
const previewGrid = byId<HTMLElement>("previewGrid");
const previewBeforeFigure = byId<HTMLElement>("previewBeforeFigure");
const previewBeforeImg = byId<HTMLImageElement>("previewBeforeImg");
const previewBeforeInfo = byId<HTMLElement>("previewBeforeInfo");
const previewAfterFigure = byId<HTMLElement>("previewAfterFigure");
const previewAfterImg = byId<HTMLImageElement>("previewAfterImg");
const previewAfterInfo = byId<HTMLElement>("previewAfterInfo");
const previewDialog = byId<HTMLDialogElement>("previewDialog");

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

/* ───────────────────────── 압축 설정 ───────────────────────── */

function rawGoalBytes(): number {
  return parseGoalMegabytes(goalSizeInput.value)?.bytes ?? DEFAULT_TARGET_BYTES;
}

function readGlobalSettings(): CompressionSettings | null {
  const checked = document.querySelector<HTMLInputElement>('input[name="strength"]:checked');
  if (checked?.value === "target") {
    const goal = parseGoalMegabytes(goalSizeInput.value);
    if (!goal) {
      goalSizeInput.setCustomValidity("목표 용량은 0.1MB에서 200MB 사이로 입력해 주세요.");
      goalSizeInput.reportValidity();
      goalSizeInput.focus();
      return null;
    }
    goalSizeInput.setCustomValidity("");
    if (!goalSizeInput.reportValidity()) {
      goalSizeInput.focus();
      return null;
    }
    return { mode: "target", targetBytes: goal.bytes };
  }
  if (checked && isProfileId(checked.value)) return { mode: "profile", profileId: checked.value };
  return defaultSettings();
}

targetRadio.addEventListener("change", () => {
  goalSizeInput.setCustomValidity("");
});

goalSizeInput.addEventListener("focus", () => {
  targetRadio.checked = true;
  goalSizeInput.setCustomValidity("");
});

goalSizeInput.addEventListener("input", () => {
  targetRadio.checked = true;
  goalSizeInput.setCustomValidity("");
  refreshSettingSelectLabels();
});

targetBody?.addEventListener("click", () => {
  targetRadio.checked = true;
});

strengthInputs.forEach((input) => {
  input.addEventListener("change", () => {
    if (input.value !== "target") goalSizeInput.setCustomValidity("");
  });
});

/* ───────────────────────── 작업 목록 ───────────────────────── */

type JobState = "queued" | "working" | "done" | "nochange" | "error" | "cancelled";

interface JobProgress {
  wrap: HTMLElement;
  text: HTMLElement;
  percent: HTMLElement;
  fill: HTMLElement;
}

interface Job {
  id: number;
  order: number;
  file: File;
  settings: CompressionSettings;
  state: JobState;
  result?: ShrinkResult;
  errorMessage?: string;
  run?: ShrinkRun;
  progressValue: number;
  root: HTMLElement;
  body: HTMLElement;
  action: HTMLElement;
  removeButton: HTMLButtonElement;
  settingSelect: HTMLSelectElement;
  progress?: JobProgress;
}

let jobs: Job[] = [];
let nextJobId = 1;
let nextOrder = 1;
let zipBusy = false;
let queue: Promise<void> = Promise.resolve();

let toolProgressWrap: HTMLElement | null = null;
let toolProgressText: HTMLElement | null = null;
let toolProgressFill: HTMLElement | null = null;

function announce(message: string): void {
  queueAnnouncer.textContent = message;
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function buildWarnings(warnings: string[]): HTMLElement | null {
  if (warnings.length === 0) return null;
  const list = el("ul", "job-warnings");
  for (const warning of warnings) {
    const item = el("li");
    item.append(icon("alert"), el("span", undefined, warning));
    list.append(item);
  }
  return list;
}

function createBaseJob(file: File, settings: CompressionSettings): Job {
  const id = nextJobId++;
  const order = nextOrder++;
  const displayName = safeBaseName(file.name);

  const root = el("article", "job");
  root.dataset.state = "queued";
  root.setAttribute("aria-labelledby", `job-title-${id}`);
  root.setAttribute("aria-busy", "true");

  const main = el("div", "job-main");
  const head = el("div", "job-head");
  head.append(el("span", "job-no", String(order).padStart(2, "0")));

  const name = el("h3", "job-name", displayName);
  name.id = `job-title-${id}`;
  head.append(name);
  head.append(el("span", "chip chip-format", formatChipLabel(displayName)));

  const settingSelect = el("select", "job-setting");
  settingSelect.setAttribute("aria-label", `${displayName} 압축 설정`);
  head.append(settingSelect);

  const removeButton = el("button", "icon-btn job-remove");
  removeButton.type = "button";
  removeButton.hidden = true;
  removeButton.setAttribute("aria-label", `${displayName} 목록에서 지우기`);
  removeButton.append(icon("close"));
  head.append(removeButton);

  const body = el("div", "job-body");
  const action = el("div", "job-action");
  main.append(head, body);
  root.append(main, action);

  const job: Job = {
    id,
    order,
    file,
    settings,
    state: "queued",
    progressValue: 0,
    root,
    body,
    action,
    removeButton,
    settingSelect,
  };
  removeButton.addEventListener("click", () => removeJob(job));
  settingSelect.addEventListener("change", () => onSettingChange(job));
  populateSettingSelect(job);
  return job;
}

function populateSettingSelect(job: Job): void {
  const select = job.settingSelect;
  const currentValue = settingSelectValue(job.settings);
  const defaultTarget = rawGoalBytes();
  const targetBytes = job.settings.mode === "target" ? job.settings.targetBytes : defaultTarget;
  const options: Array<{ value: string; label: string }> = [
    { value: "light", label: `가볍게 · ${PROFILES.light.targetLabel}` },
    { value: "balanced", label: `균형 · ${PROFILES.balanced.targetLabel}` },
    { value: "sharp", label: `선명하게 · ${PROFILES.sharp.targetLabel}` },
    { value: "target", label: `목표 ${formatMegabytes(targetBytes)}MB 이하` },
  ];
  select.replaceChildren(
    ...options.map((option) => {
      const node = el("option", undefined, option.label);
      node.value = option.value;
      return node;
    }),
  );
  select.value = currentValue;
}

function refreshSettingSelectLabels(): void {
  for (const job of jobs) {
    if (job.state === "working" || job.state === "queued") continue;
    populateSettingSelect(job);
  }
}

function onSettingChange(job: Job): void {
  if (job.state === "working" || job.state === "queued") return;
  const next = settingsFromSelectValue(job.settingSelect.value, job.settings, rawGoalBytes());
  if (settingEqual(next, job.settings)) return;
  job.settings = next;
  populateSettingSelect(job);
  restartJob(job, `"${safeBaseName(job.file.name)}" 파일을 ‘${job.settings.mode === "target" ? `목표 ${formatMegabytes(job.settings.targetBytes)}MB 이하` : PROFILES[job.settings.profileId].name}’ 설정으로 다시 압축합니다.`);
}

function renderQueued(job: Job): void {
  job.state = "queued";
  job.root.dataset.state = "queued";
  job.root.setAttribute("aria-busy", "true");
  job.removeButton.hidden = true;
  job.settingSelect.disabled = true;
  job.body.replaceChildren(el("p", "job-meta", "차례를 기다리는 중"));
  const cancel = jobActionButton("btn-line", "close", "취소", `${safeBaseName(job.file.name)} 처리 취소`);
  cancel.addEventListener("click", () => cancelJob(job));
  job.action.replaceChildren(cancel);
}

function renderWorking(job: Job): void {
  job.state = "working";
  job.progressValue = 0;
  job.root.dataset.state = "working";
  job.root.setAttribute("aria-busy", "true");
  job.removeButton.hidden = true;
  job.settingSelect.disabled = true;

  const cancel = jobActionButton("btn-line", "close", "취소", `${safeBaseName(job.file.name)} 처리 취소`);
  cancel.addEventListener("click", () => cancelJob(job));
  job.action.replaceChildren(cancel);

  const wrap = el("div", "job-progress is-indeterminate");
  const meta = el("div", "job-progress-meta");
  const text = el("span", "job-progress-text", "파일 구조를 읽는 중");
  const percent = el("span", "job-progress-percent", "준비 중");
  meta.append(text, percent);
  const track = el("div", "progress-track");
  const fill = el("span", "progress-fill");
  track.append(fill);
  wrap.append(meta, track);
  wrap.setAttribute("role", "progressbar");
  wrap.setAttribute("aria-valuemin", "0");
  wrap.setAttribute("aria-valuemax", "100");
  wrap.setAttribute("aria-labelledby", `job-title-${job.id}`);
  wrap.setAttribute("aria-valuetext", "파일 구조를 읽는 중");

  job.body.replaceChildren(wrap);
  job.progress = { wrap, text, percent, fill };
}

function updateProgress(job: Job, update: ProgressUpdate): void {
  const progress = job.progress;
  if (!progress) return;
  const { wrap, text, percent, fill } = progress;

  let label = update.message;
  let percentLabel = "준비 중";
  let value: number | null = null;

  if (update.phase === "analyzing") {
    wrap.classList.add("is-indeterminate");
    fill.style.width = "";
    job.progressValue = 0;
  } else if ((update.phase === "optimizing" || update.phase === "upgrading") && update.total && update.total > 0) {
    wrap.classList.remove("is-indeterminate");
    const current = Math.min(update.total, Math.max(1, update.current ?? 1));
    value = Math.round((current / update.total) * 100);
    fill.style.width = `${value}%`;
    percentLabel = `${value}%`;
    label = update.message;
    job.progressValue = value;
  } else if (update.phase === "saving") {
    wrap.classList.remove("is-indeterminate");
    value = 100;
    fill.style.width = "100%";
    percentLabel = "100%";
    label = update.message;
    job.progressValue = 100;
  }

  text.textContent = label;
  percent.textContent = percentLabel;
  if (value === null) {
    wrap.removeAttribute("aria-valuenow");
    wrap.setAttribute("aria-valuetext", `${label}, 준비 중`);
  } else {
    wrap.setAttribute("aria-valuenow", String(value));
    wrap.setAttribute("aria-valuetext", `${label}, ${percentLabel}`);
  }
  updateQueueProgress();
}

function openPreviewDialog(record: ImageRecord, trigger: HTMLElement): void {
  const name = baseName(record.name);
  const hasBefore = Boolean(record.previewBefore);
  const hasAfter = Boolean(record.previewAfter);
  if (!hasBefore && !hasAfter) return;

  previewTitle.textContent = `전/후 미리보기 · ${name}`;

  const metaParts: HTMLElement[] = [];
  const category = categoryLabel(record.category);
  if (category !== "—") metaParts.push(el("span", "status-tag", category));
  const statusInfo = recordStatusInfo(record);
  metaParts.push(el("span", `status-tag ${statusInfo.tagClass}`.trim(), statusInfo.label));
  const method = methodText(record);
  if (method) metaParts.push(el("span", undefined, method));
  previewMeta.replaceChildren(...metaParts);

  if (hasBefore && record.previewBefore) {
    previewBeforeFigure.hidden = false;
    previewBeforeImg.src = record.previewBefore;
    previewBeforeImg.alt = `${name} 원본 미리보기`;
    previewBeforeInfo.textContent = `${formatBytes(record.storedBefore)} · ${dimensionsText(record.widthBefore, record.heightBefore)}`;
  } else {
    previewBeforeFigure.hidden = true;
    previewBeforeImg.removeAttribute("src");
  }

  if (hasAfter && record.previewAfter) {
    previewAfterFigure.hidden = false;
    previewAfterImg.src = record.previewAfter;
    previewAfterImg.alt = `${name} 처리 후 미리보기`;
    const afterDim = dimensionsText(record.widthAfter, record.heightAfter);
    previewAfterInfo.textContent = `${formatBytes(record.storedAfter)}${record.widthAfter ? ` · ${afterDim}` : ""}${method ? ` · ${method}` : ""}`;
  } else {
    previewAfterFigure.hidden = true;
    previewAfterImg.removeAttribute("src");
  }

  const visibleCount = Number(hasBefore) + Number(hasAfter);
  previewGrid.classList.toggle("is-single", visibleCount <= 1);
  openDialog(previewDialog, trigger);
}

function buildDetails(records: ImageRecord[]): HTMLElement | null {
  if (records.length === 0) return null;
  const details = el("details", "job-details");
  const summary = el("summary", undefined, `사진별 결과 보기 (${records.length}장)`);
  details.append(summary);

  const wrap = el("div", "detail-table-wrap");
  const table = el("table", "detail-table");
  const caption = el("caption", "sr-only", "사진별 압축 전후 결과");
  const thead = el("thead");
  const headRow = el("tr");
  for (const heading of ["사진", "종류", "처리", "파일 내 크기", "해상도", "비교"]) {
    const th = el("th");
    th.scope = "col";
    th.textContent = heading;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = el("tbody");

  for (const record of records) {
    const row = el("tr");
    const nameCell = el("td", "cell-name", baseName(record.name));
    nameCell.title = record.name;

    const categoryCell = el("td", undefined, categoryLabel(record.category));

    const statusCell = el("td");
    const status = recordStatusInfo(record);
    statusCell.append(el("span", `status-tag ${status.tagClass}`.trim(), status.label));
    if (status.reason && record.status !== "lossless") {
      statusCell.append(el("span", "cell-sub", status.reason));
    } else if (record.status === "lossless" && record.losslessSaved) {
      statusCell.append(el("span", "cell-sub", `−${formatBytes(record.losslessSaved)}`));
    }

    const sizeCell = el("td", "cell-num");
    if (record.storedAfter !== record.storedBefore) {
      const saved = record.storedBefore - record.storedAfter;
      sizeCell.append(
        el("span", undefined, `${formatBytes(record.storedBefore)} → ${formatBytes(record.storedAfter)}`),
        el("span", "cell-sub cell-delta", `−${formatBytes(saved)}`),
      );
    } else {
      sizeCell.textContent = formatBytes(record.storedBefore);
    }

    const dimsCell = el("td", "cell-num");
    const beforeDims = dimensionsText(record.widthBefore, record.heightBefore);
    const afterDims = dimensionsText(record.widthAfter, record.heightAfter);
    if (beforeDims === "—") dimsCell.textContent = "—";
    else if (afterDims !== "—" && afterDims !== beforeDims) dimsCell.textContent = `${beforeDims} → ${afterDims}`;
    else dimsCell.textContent = beforeDims;

    const previewCell = el("td");
    if (record.previewBefore || record.previewAfter) {
      const button = el("button", "preview-btn");
      button.type = "button";
      button.setAttribute("aria-label", `${baseName(record.name)} 전/후 비교`);
      button.append(icon("eye"), el("span", undefined, "전/후 비교"));
      button.addEventListener("click", () => openPreviewDialog(record, button));
      previewCell.append(button);
    } else {
      previewCell.textContent = "—";
    }

    row.append(nameCell, categoryCell, statusCell, sizeCell, dimsCell, previewCell);
    tbody.append(row);
  }

  table.append(caption, thead, tbody);
  wrap.append(table);
  details.append(wrap);
  return details;
}

function renderDone(job: Job, result: ShrinkResult): void {
  const blob = result.blob;
  if (!blob) return;
  job.state = "done";
  job.root.dataset.state = "done";
  job.root.setAttribute("aria-busy", "false");
  job.removeButton.hidden = false;
  job.settingSelect.disabled = false;

  const row = el("div", "result-row");
  row.append(el("span", "size-before", formatBytes(result.before)));
  row.append(el("span", "sr-only", "에서"));
  row.append(icon("arrow-right", "icon size-arrow"));
  row.append(el("span", "size-after", formatBytes(result.after)));
  row.append(el("span", "sr-only", "로"));
  const delta = el("span", "size-delta");
  const deltaVisible = el("span", undefined, `−${formatPercent(result.percent)}`);
  deltaVisible.setAttribute("aria-hidden", "true");
  delta.append(deltaVisible, el("span", "sr-only", `${formatPercent(result.percent)} 줄어듦`));
  row.append(delta);

  if (result.goal) {
    const met = result.goal.met;
    const pill = el("span", `goal-pill${met ? "" : " unmet"}`);
    pill.append(icon(met ? "check" : "alert"), el("span", undefined, `목표 ${formatMegabytes(result.goal.targetBytes)}MB ${met ? "달성" : "미달"}`));
    row.append(pill);
  }

  const parts: string[] = [];
  const touched = result.stats.optimized + result.stats.lossless;
  if (touched > 0) {
    if (result.stats.optimized > 0) parts.push(`사진 ${touched}장 다시 압축`);
    else parts.push(`사진 ${touched}장 정리`);
  }
  if (result.stats.optimized > 0 && result.stats.lossless > 0) {
    parts.push(`손실 압축 ${result.stats.optimized}장 · 메타데이터만 ${result.stats.lossless}장`);
  } else if (result.stats.optimized === 0 && result.stats.lossless > 0) {
    parts.push("메타데이터만 정리");
  }
  const kept = result.stats.unchanged + result.stats.animated + result.stats.unsupported;
  if (kept > 0) parts.push(`${kept}장은 원본 유지`);
  if (result.stats.otherAssets > 0) parts.push(`사진이 아닌 개체 ${result.stats.otherAssets}개 유지`);
  const meta = el("p", "job-meta", parts.join(" · "));
  const fileName = el("p", "job-filename", `저장 이름 · ${result.name}`);

  job.body.replaceChildren(row, meta, fileName);
  const warnings = buildWarnings(result.warnings);
  if (warnings) job.body.append(warnings);
  const details = buildDetails(result.records);
  if (details) job.body.append(details);

  const saveButton = jobActionButton("btn-primary", "download", "저장", `${result.name} 저장`);
  saveButton.addEventListener("click", () => {
    downloadBlob(blob, result.name);
    announce(`${result.name} 저장을 시작했습니다.`);
  });
  job.action.replaceChildren(saveButton);
}

function renderNoChange(job: Job, result: ShrinkResult): void {
  job.state = "nochange";
  job.root.dataset.state = "nochange";
  job.root.setAttribute("aria-busy", "false");
  job.removeButton.hidden = false;
  job.settingSelect.disabled = false;
  job.action.replaceChildren();

  const row = el("div", "job-note-row");
  row.append(icon("info"));
  const copy = el("div");
  copy.append(el("p", "job-note-title", result.note));
  let sub = `원본 ${formatBytes(result.before)} · 저장할 새 파일이 없어요`;
  if (result.goal && !result.goal.met) sub = `원본 ${formatBytes(result.before)} · 목표 ${formatMegabytes(result.goal.targetBytes)}MB보다 ${formatBytes(result.goal.gap)} 커요`;
  copy.append(el("p", "job-note-sub", sub));
  row.append(copy);
  job.body.replaceChildren(row);
  const warnings = buildWarnings(result.warnings);
  if (warnings) job.body.append(warnings);
  const details = buildDetails(result.records);
  if (details) job.body.append(details);
}

function renderCancelled(job: Job): void {
  job.state = "cancelled";
  job.root.dataset.state = "cancelled";
  job.root.setAttribute("aria-busy", "false");
  job.removeButton.hidden = false;
  job.settingSelect.disabled = false;

  const row = el("div", "job-note-row");
  row.append(icon("info"));
  const copy = el("div");
  copy.append(el("p", "job-note-title", "처리를 취소했어요."));
  copy.append(el("p", "job-note-sub", "같은 설정으로 다시 시도하거나 위에서 다른 강도·목표를 골라 보세요."));
  row.append(copy);
  job.body.replaceChildren(row);

  const retry = jobActionButton("btn-line", "retry", "다시 시도", `${safeBaseName(job.file.name)} 다시 시도`);
  retry.addEventListener("click", () => restartJob(job, `"${safeBaseName(job.file.name)}" 파일을 다시 처리합니다.`));
  job.action.replaceChildren(retry);
}

function renderError(job: Job, message: string, friendly: boolean): void {
  job.state = "error";
  job.root.dataset.state = "error";
  job.root.setAttribute("aria-busy", "false");
  job.removeButton.hidden = false;
  job.settingSelect.disabled = false;

  const wrap = el("div", "job-error");
  wrap.append(icon("alert"));
  const copy = el("div");
  copy.append(el("p", "job-error-title", friendly ? "줄이지 못했어요" : "예상하지 못한 문제가 생겼어요"));
  copy.append(el("p", "job-error-message", message));
  wrap.append(copy);
  job.body.replaceChildren(wrap);

  const retry = jobActionButton("btn-line", "retry", "다시 시도", `${safeBaseName(job.file.name)} 다시 시도`);
  retry.addEventListener("click", () => restartJob(job, `"${safeBaseName(job.file.name)}" 파일을 다시 처리합니다.`));
  job.action.replaceChildren(retry);
}

/** await 사이에 바뀐 상태까지 다시 확인하기 위한 도우미 (TS의 좁힘을 피한다) */
function isJobCancelled(job: Job): boolean {
  return job.state === "cancelled";
}

async function runJob(job: Job): Promise<void> {
  if (job.state === "cancelled") return;
  renderWorking(job);
  updateSummary();

  const run = runShrink(job.file, job.settings, {
    onProgress: (update) => {
      if (job.state === "working") updateProgress(job, update);
    },
  });
  job.run = run;

  try {
    const result = await run.promise;
    job.run = undefined;
    if (isJobCancelled(job)) {
      job.result = undefined;
      renderCancelled(job);
      announce(`${safeBaseName(job.file.name)}: 처리를 취소했습니다.`);
      return;
    }
    job.result = result;
    job.progressValue = 100;
    if (result.changed && result.blob) {
      renderDone(job, result);
      const goalText = result.goal ? (result.goal.met ? ` 목표 ${formatMegabytes(result.goal.targetBytes)}MB를 맞췄어요.` : ` 목표 ${formatMegabytes(result.goal.targetBytes)}MB에는 못 미쳤어요.`) : "";
      announce(
        `${safeBaseName(job.file.name)}: ${formatBytes(result.before)}에서 ${formatBytes(result.after)}로 ${formatPercent(result.percent)} 줄었습니다.${goalText} 저장 버튼에서 내려받으세요.`,
      );
    } else {
      renderNoChange(job, result);
      announce(`${safeBaseName(job.file.name)}: ${result.note}`);
    }
  } catch (error) {
    job.run = undefined;
    if (isJobCancelled(job) || isAbortError(error)) {
      renderCancelled(job);
      announce(`${safeBaseName(job.file.name)}: 처리를 취소했습니다.`);
    } else {
      const friendly = error instanceof UserError;
      if (!friendly) console.error(error);
      const message = friendly
        ? error.message
        : "파일을 처리하지 못했어요. 손상되었거나 지원하지 않는 형식일 수 있어요.";
      job.errorMessage = message;
      renderError(job, message, friendly);
      announce(`${safeBaseName(job.file.name)}: ${message}`);
    }
  } finally {
    job.progress = undefined;
    job.settingSelect.disabled = false;
    updateSummary();
  }
}

function enqueueJob(job: Job): void {
  job.result = undefined;
  job.errorMessage = undefined;
  job.progressValue = 0;
  populateSettingSelect(job);
  renderQueued(job);
  queue = queue
    .then(() => runJob(job))
    .catch((error) => {
      console.error("작업 처리 중 오류", error);
    });
}

function restartJob(job: Job, message: string): void {
  if (job.state === "working" || job.state === "queued") return;
  enqueueJob(job);
  announce(message);
  updateSummary();
}

function cancelJob(job: Job): void {
  if (job.state === "queued") {
    job.state = "cancelled";
    if (job.run) job.run.cancel();
    renderCancelled(job);
    announce(`${safeBaseName(job.file.name)}: 대기 중인 작업을 취소했습니다.`);
    updateSummary();
    return;
  }
  if (job.state === "working") {
    job.state = "cancelled";
    const cancelButton = job.action.querySelector<HTMLButtonElement>("button");
    if (cancelButton) {
      cancelButton.disabled = true;
      cancelButton.querySelector("span")!.textContent = "취소하는 중";
    }
    if (job.progress) {
      job.progress.text.textContent = "작업을 취소하는 중";
      job.progress.percent.textContent = "…";
    }
    job.run?.cancel();
  }
}

/* ───────────────────────── 합계와 도구 버튼 ───────────────────────── */

function doneJobs(): Job[] {
  return jobs.filter((job) => job.state === "done" && job.result?.blob);
}

function refreshLedger(): void {
  const finished = doneJobs();
  if (finished.length === 0) {
    ledgerStrip.hidden = true;
    ledgerNumbers.replaceChildren();
    ledgerDelta.replaceChildren();
    return;
  }

  let before = 0;
  let after = 0;
  for (const job of finished) {
    before += job.result!.before;
    after += job.result!.after;
  }
  const saved = before - after;
  const percent = (1 - after / before) * 100;

  const accessibleSummary = `원본 ${formatBytes(before)}에서 결과 ${formatBytes(after)}로 ${formatPercent(percent)} 줄어 ${formatBytes(saved)} 절약했습니다.`;
  const beforeEl = el("span", "ledger-before", formatBytes(before));
  const arrow = el("span", "ledger-arrow", "→");
  const afterEl = el("span", "ledger-now", formatBytes(after));
  for (const node of [beforeEl, arrow, afterEl]) node.setAttribute("aria-hidden", "true");
  ledgerNumbers.replaceChildren(beforeEl, arrow, afterEl, el("span", "sr-only", accessibleSummary));

  const percentEl = el("span", "ledger-percent", `−${formatPercent(percent)}`);
  const savedEl = el("span", "ledger-saved", `${formatBytes(saved)} 절약 · ${finished.length}개 파일`);
  ledgerDelta.replaceChildren(percentEl, savedEl);
  ledgerDelta.setAttribute("aria-hidden", "true");
  ledgerStrip.hidden = false;
}

function updateQueueProgress(): void {
  if (!toolProgressWrap || !toolProgressText || !toolProgressFill) return;
  const active = jobs.some((job) => job.state === "working" || job.state === "queued");
  if (!active || jobs.length === 0) {
    toolProgressWrap.hidden = true;
    return;
  }
  toolProgressWrap.hidden = false;
  const total = jobs.length;
  let units = 0;
  let settled = 0;
  for (const job of jobs) {
    if (job.state === "done" || job.state === "nochange" || job.state === "error" || job.state === "cancelled") {
      units += 1;
      settled += 1;
    } else if (job.state === "working") {
      units += Math.max(0.05, job.progressValue / 100);
    }
  }
  const percent = Math.max(0, Math.min(100, Math.round((units / total) * 100)));
  toolProgressText.textContent = `전체 진행 ${settled}/${total} · ${percent}%`;
  toolProgressFill.style.width = `${percent}%`;
}

function updateTools(): void {
  const finished = doneJobs().length;
  const active = jobs.some((job) => job.state === "working" || job.state === "queued");

  workbenchTools.replaceChildren();
  toolProgressWrap = null;
  toolProgressText = null;
  toolProgressFill = null;

  if (jobs.length > 0) {
    const wrap = el("div", "tool-progress");
    const text = el("span", undefined, "");
    const bar = el("span", "tool-progress-bar");
    bar.setAttribute("aria-hidden", "true");
    const fill = el("i");
    bar.append(fill);
    wrap.append(text, bar);
    toolProgressWrap = wrap;
    toolProgressText = text;
    toolProgressFill = fill;
    workbenchTools.append(wrap);
  }

  if (finished >= 2) {
    const zipButton = el("button", "btn btn-ink");
    zipButton.type = "button";
    zipButton.disabled = zipBusy;
    zipButton.setAttribute("aria-busy", zipBusy ? "true" : "false");
    zipButton.append(icon("archive"), el("span", undefined, zipBusy ? "ZIP 만드는 중…" : `모두 ZIP으로 저장 (${finished})`));
    zipButton.addEventListener("click", () => {
      void saveZip();
    });
    workbenchTools.append(zipButton);
  }

  if (!active && jobs.length > 0) {
    const clearButton = el("button", "btn btn-line", "목록 비우기");
    clearButton.type = "button";
    clearButton.addEventListener("click", clearAll);
    workbenchTools.append(clearButton);
  }
  updateQueueProgress();
}

function updateSummary(): void {
  refreshLedger();
  updateTools();
}

function uniqueZipName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

async function saveZip(): Promise<void> {
  if (zipBusy) return;
  const finished = doneJobs();
  if (finished.length < 2) return;

  zipBusy = true;
  updateTools();
  try {
    const used = new Set<string>();
    const files: Array<{ name: string; data: Uint8Array }> = [];
    for (const job of finished) {
      const result = job.result;
      if (!result?.blob) continue;
      files.push({
        name: uniqueZipName(result.name, used),
        data: new Uint8Array(await result.blob.arrayBuffer()),
      });
    }
    const zipBytes = createStoredZip(files);
    const zipBlob = new Blob([zipBytes as unknown as BlobPart], { type: "application/zip" });
    downloadBlob(zipBlob, "여백_가볍게_문서.zip");
    announce(`${files.length}개 파일을 ZIP 하나로 저장했습니다.`);
  } catch (error) {
    console.error("ZIP 저장 실패", error);
    announce("ZIP 파일을 만들지 못했어요. 각 파일을 따로 저장해 주세요.");
  } finally {
    zipBusy = false;
    updateTools();
  }
}

function removeJob(job: Job): void {
  if (job.state === "working" || job.state === "queued") return;
  const index = jobs.indexOf(job);
  if (index < 0) return;
  jobs.splice(index, 1);
  job.root.remove();

  if (jobs.length === 0) {
    nextOrder = 1;
    workbench.hidden = true;
    refreshLedger();
    updateTools();
    announce("목록을 비웠습니다.");
    pickButton.focus();
    return;
  }

  updateSummary();
  announce(`"${safeBaseName(job.file.name)}" 파일을 목록에서 지웠습니다.`);
  const nextRemove = jobList.querySelector<HTMLButtonElement>(".job-remove:not([hidden])");
  if (nextRemove) nextRemove.focus();
  else workTitle.focus();
}

function clearAll(): void {
  if (jobs.some((job) => job.state === "working" || job.state === "queued")) return;
  jobs = [];
  nextOrder = 1;
  jobList.replaceChildren();
  workbench.hidden = true;
  refreshLedger();
  updateTools();
  announce("목록을 비웠습니다.");
  pickButton.focus();
}

/* ───────────────────────── 파일 받기 ───────────────────────── */

function addFiles(fileList: FileList | File[]): void {
  const files = Array.from(fileList);
  if (files.length === 0) return;

  const settings = readGlobalSettings();
  if (!settings) return;

  const wasHidden = workbench.hidden;
  for (const file of files) {
    const job = createBaseJob(file, settings);
    jobs.push(job);
    jobList.append(job.root);
    enqueueJob(job);
  }

  workbench.hidden = false;
  updateSummary();
  announce(`파일 ${files.length}개를 작업대에 추가했습니다. 차례대로 처리합니다.`);

  window.requestAnimationFrame(() => {
    const rect = workbench.getBoundingClientRect();
    const outOfView = rect.top > window.innerHeight * 0.6 || rect.bottom < 0;
    if (wasHidden || outOfView) {
      workbench.scrollIntoView({ behavior: reducedMotion.matches ? "auto" : "smooth", block: "start" });
    }
  });
}

pickButton.addEventListener("click", () => {
  fileInput.click();
});

fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = "";
  addFiles(files);
});

// 페이지 어디에든 파일을 끌어다 놓을 수 있게 한다. (버튼으로 고르는 방법도 함께 제공)
let dragDepth = 0;

function draggingFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return types ? Array.from(types).includes("Files") : false;
}

function endDrag(): void {
  dragDepth = 0;
  document.body.classList.remove("is-dragging");
}

window.addEventListener("dragenter", (event) => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  document.body.classList.add("is-dragging");
});

window.addEventListener("dragover", (event) => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (event) => {
  if (!draggingFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 || !event.relatedTarget) endDrag();
});

window.addEventListener("drop", (event) => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  endDrag();
  const files = event.dataTransfer?.files;
  if (files && files.length > 0) addFiles(files);
});

window.addEventListener("dragend", endDrag);
window.addEventListener("blur", endDrag);

/* ───────────────────────── 대화 상자 ───────────────────────── */

const dialogs = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog.dialog"));
let lastDialogTrigger: HTMLElement | null = null;

function openDialog(dialog: HTMLDialogElement, trigger: HTMLElement): void {
  if (dialog.open) return;
  lastDialogTrigger = trigger;
  dialog.showModal();
}

document.querySelectorAll<HTMLElement>("[data-dialog]").forEach((trigger) => {
  trigger.addEventListener("click", () => {
    const dialog = document.getElementById(trigger.dataset.dialog ?? "");
    if (dialog instanceof HTMLDialogElement) openDialog(dialog, trigger);
  });
});

dialogs.forEach((dialog) => {
  dialog.querySelectorAll<HTMLElement>("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => dialog.close());
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    const trigger = lastDialogTrigger;
    lastDialogTrigger = null;
    if (trigger && document.contains(trigger)) trigger.focus({ preventScroll: true });
  });
});

/* ───────────────────────── 오프라인 준비·설치·업데이트 ───────────────────────── */

type OfflineState = "preparing" | "ready" | "installed" | "unsupported" | "dev" | "failed";

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface LaunchQueueLike {
  setConsumer: (consumer: (params: { files: Array<{ getFile: () => Promise<File> }> }) => void) => void;
}

const offlineButton = byId<HTMLButtonElement>("offlineButton");
const offlineStatusText = byId<HTMLElement>("offlineStatusText");
const offlineStatusDot = byId<HTMLElement>("offlineStatusDot");
const installAppButton = byId<HTMLButtonElement>("installAppButton");
const connectionStatus = byId<HTMLElement>("connectionStatus");
const updateToast = byId<HTMLElement>("updateToast");
const updateReloadButton = byId<HTMLButtonElement>("updateReloadButton");
const updateDismissButton = byId<HTMLButtonElement>("updateDismissButton");

let offlineState: OfflineState = "preparing";
let installPrompt: InstallPromptEvent | null = null;

const OFFLINE_MESSAGES: Record<OfflineState, string> = {
  preparing: "오프라인 캐시를 준비하는 중이에요. 잠시만 기다려 주세요.",
  ready: "오프라인 준비 완료. 인터넷이 끊겨도 이 앱을 열 수 있어요.",
  installed: "앱으로 설치되었어요. 이제 홈 화면이나 앱 목록에서 ‘여백’을 열 수 있어요.",
  unsupported: "이 브라우저는 오프라인 앱 설치를 지원하지 않아요. 크롬이나 엣지에서 다시 열어 주세요.",
  dev: "개발 모드에서는 오프라인 캐시를 켜지 않습니다. 배포된 사이트에서 자동으로 준비됩니다.",
  failed: "오프라인 캐시를 준비하지 못했어요. 페이지를 새로 고침한 뒤 다시 확인해 주세요.",
};

function setOfflineState(state: OfflineState): void {
  offlineState = state;
  const ready = state === "ready" || state === "installed";
  offlineButton.classList.toggle("is-ready", ready);
  offlineStatusDot.classList.toggle("is-ready", ready);
  const message = OFFLINE_MESSAGES[offlineState];
  offlineStatusText.textContent = message;
  offlineButton.title = ready ? "오프라인 준비됨" : "오프라인 사용 안내";
}

function showUpdateToast(): void {
  updateToast.hidden = false;
}

function initConnectionStatus(): void {
  const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? "";
  const blocked = /connect-src\s+'none'/.test(csp);
  const text = connectionStatus.querySelector("p") ?? connectionStatus;
  const strong = el("strong", undefined, blocked ? "외부 연결 차단됨" : "외부 연결 차단 준비됨");
  const detail = blocked
    ? " — 이 페이지는 CSP connect-src 'none'으로 외부 연결과 fetch·XHR·WebSocket을 모두 막습니다. 압축 과정에서 어떤 서버로도 요청을 보내지 않습니다."
    : " — 배포본에서는 CSP connect-src 'none'으로 외부 연결을 모두 막습니다. 개발 모드에서도 압축 과정은 서버를 쓰지 않습니다.";
  text.replaceChildren(strong, document.createTextNode(detail));
}

function initFileHandling(): void {
  const launchQueue = (window as unknown as { launchQueue?: LaunchQueueLike }).launchQueue;
  if (!launchQueue) return;
  launchQueue.setConsumer((params) => {
    void (async () => {
      const files: File[] = [];
      for (const handle of params.files ?? []) {
        try {
          files.push(await handle.getFile());
        } catch {
          // 접근할 수 없는 파일은 건너뛴다.
        }
      }
      if (files.length > 0) addFiles(files);
    })();
  });
}

function initOffline(): void {
  if (import.meta.env.DEV) {
    setOfflineState("dev");
  } else if (!("serviceWorker" in navigator)) {
    setOfflineState("unsupported");
  } else {
    setOfflineState("preparing");
    let hadController = Boolean(navigator.serviceWorker.controller);
    window.addEventListener(
      "load",
      () => {
        navigator.serviceWorker
          .register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: "none" })
          .then((registration) => {
            const trackInstalling = (installing: ServiceWorker | null) => {
              if (!installing) return;
              installing.addEventListener("statechange", () => {
                if (installing.state === "installed" && navigator.serviceWorker.controller) showUpdateToast();
              });
            };
            registration.addEventListener("updatefound", () => trackInstalling(registration.installing));
            if (registration.waiting && navigator.serviceWorker.controller) showUpdateToast();
            return navigator.serviceWorker.ready.then(() => registration);
          })
          .then(() => setOfflineState("ready"))
          .catch((error) => {
            console.warn("서비스 워커를 등록하지 못했습니다.", error);
            setOfflineState("failed");
          });

        navigator.serviceWorker.addEventListener("controllerchange", () => {
          if (!hadController) {
            hadController = true;
            return;
          }
          if (navigator.serviceWorker.controller) showUpdateToast();
        });
      },
      { once: true },
    );
  }

  updateReloadButton.addEventListener("click", () => window.location.reload());
  updateDismissButton.addEventListener("click", () => {
    updateToast.hidden = true;
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
    installAppButton.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    installAppButton.hidden = true;
    setOfflineState("installed");
  });

  installAppButton.addEventListener("click", async () => {
    const promptEvent = installPrompt;
    if (!promptEvent) return;
    installPrompt = null;
    installAppButton.hidden = true;
    try {
      await promptEvent.prompt();
      await promptEvent.userChoice;
    } catch (error) {
      console.warn("설치 안내를 표시하지 못했습니다.", error);
    }
  });

  setOfflineState(offlineState);
}

initConnectionStatus();
initFileHandling();
initOffline();
