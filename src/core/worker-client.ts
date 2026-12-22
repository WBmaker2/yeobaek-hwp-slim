import { shrinkFile } from "./compress";
import { UserError } from "./errors";
import type { CompressionSettings } from "./settings";
import type { ProgressUpdate, ShrinkResult } from "./types";

interface WorkerResponse {
  type: "progress" | "done" | "error" | "cancelled";
  id: number;
  update?: ProgressUpdate;
  result?: ShrinkResult;
  message?: string;
  friendly?: boolean;
}

interface Pending {
  resolve: (result: ShrinkResult) => void;
  reject: (error: unknown) => void;
  onProgress?: (update: ProgressUpdate) => void;
  controller?: AbortController;
}

export interface ShrinkRun {
  promise: Promise<ShrinkResult>;
  cancel: () => void;
}

const pending = new Map<number, Pending>();
let worker: Worker | null = null;
let workerUnavailable = false;
let nextId = 1;

function abortError(): Error {
  const error = new Error("작업이 취소되었습니다.");
  error.name = "AbortError";
  return error;
}

function handleMessage(event: MessageEvent<WorkerResponse>): void {
  const message = event.data;
  if (!message || typeof message !== "object") return;
  const entry = pending.get(message.id);
  if (!entry) return;

  if (message.type === "progress") {
    if (message.update) entry.onProgress?.(message.update);
    return;
  }

  pending.delete(message.id);
  if (message.type === "done" && message.result) {
    entry.resolve(message.result);
  } else if (message.type === "cancelled") {
    entry.reject(abortError());
  } else {
    const text = message.message ?? "파일을 처리하지 못했어요.";
    entry.reject(message.friendly ? new UserError(text) : new Error(text));
  }
}

function failAll(error: unknown): void {
  const entries = Array.from(pending.values());
  pending.clear();
  for (const entry of entries) entry.reject(error);
  if (worker) {
    worker.terminate();
    worker = null;
  }
}

function ensureWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (worker) return worker;
  if (typeof Worker === "undefined") {
    workerUnavailable = true;
    return null;
  }
  try {
    const created = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "yeobaek-shrink" });
    created.onmessage = handleMessage;
    created.onerror = (event) => {
      event.preventDefault();
      console.warn("백그라운드 작업자를 쓸 수 없어 기본 실행으로 돌아갑니다.", event.message);
      workerUnavailable = true;
      failAll(new Error("백그라운드 작업자를 시작하지 못했어요. 다시 시도해 주세요."));
    };
    created.onmessageerror = () => {
      failAll(new Error("작업 결과를 전달받지 못했어요."));
    };
    worker = created;
    return worker;
  } catch (error) {
    console.warn("Worker를 만들지 못해 메인 스레드에서 처리합니다.", error);
    workerUnavailable = true;
    return null;
  }
}

/**
 * 작업을 백그라운드 Worker에서 시작한다. Worker를 쓸 수 없으면 같은 엔진을 메인 스레드에서 실행한다.
 * 반환된 cancel()은 아직 끝나지 않은 작업에 취소 신호를 보낸다.
 */
export function runShrink(
  file: File,
  settings: CompressionSettings,
  options: { onProgress?: (update: ProgressUpdate) => void } = {},
): ShrinkRun {
  const id = nextId++;
  const activeWorker = ensureWorker();

  const promise = new Promise<ShrinkResult>((resolve, reject) => {
    const entry: Pending = { resolve, reject, onProgress: options.onProgress };
    pending.set(id, entry);

    if (activeWorker) {
      activeWorker.postMessage({ type: "shrink", id, file, settings });
      return;
    }

    const controller = new AbortController();
    entry.controller = controller;
    shrinkFile(file, settings, { signal: controller.signal, onProgress: options.onProgress })
      .then((result) => {
        if (pending.delete(id)) resolve(result);
      })
      .catch((error) => {
        if (pending.delete(id)) reject(error);
      });
  });

  return {
    promise,
    cancel: () => {
      const entry = pending.get(id);
      if (!entry) return;
      if (worker) worker.postMessage({ type: "abort", id });
      else entry.controller?.abort();
    },
  };
}

/** 테스트나 페이지 정리용: 열린 Worker가 있으면 종료한다. */
export function disposeShrinkWorker(): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  pending.clear();
}
