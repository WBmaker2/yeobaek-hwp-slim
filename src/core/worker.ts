import { shrinkFile } from "./compress";
import { UserError } from "./errors";
import type { CompressionSettings } from "./settings";
import type { ProgressUpdate, ShrinkResult } from "./types";

type WorkerRequest =
  | { type: "shrink"; id: number; file: File; settings: CompressionSettings }
  | { type: "abort"; id: number };

type WorkerResponse =
  | { type: "progress"; id: number; update: ProgressUpdate }
  | { type: "done"; id: number; result: ShrinkResult }
  | { type: "error"; id: number; message: string; friendly: boolean }
  | { type: "cancelled"; id: number };

interface WorkerScope {
  postMessage(message: WorkerResponse): void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
}

const scope = self as unknown as WorkerScope;
const controllers = new Map<number, AbortController>();

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "abort") {
    controllers.get(data.id)?.abort();
    return;
  }
  if (data.type !== "shrink") return;

  const id = data.id;
  const controller = new AbortController();
  controllers.set(id, controller);

  void (async () => {
    try {
      const result: ShrinkResult = await shrinkFile(data.file, data.settings, {
        signal: controller.signal,
        onProgress: (update) => scope.postMessage({ type: "progress", id, update }),
      });
      if (controller.signal.aborted) {
        scope.postMessage({ type: "cancelled", id });
      } else {
        scope.postMessage({ type: "done", id, result });
      }
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        scope.postMessage({ type: "cancelled", id });
      } else if (error instanceof UserError) {
        scope.postMessage({ type: "error", id, message: error.message, friendly: true });
      } else {
        console.error("여백 작업자 오류", error);
        scope.postMessage({
          type: "error",
          id,
          message: "파일을 처리하는 중 문제가 생겼어요. 손상되었거나 지원하지 않는 형식일 수 있어요.",
          friendly: false,
        });
      }
    } finally {
      controllers.delete(id);
    }
  })();
};
