import type { ScanResult } from "./facts"

/** One worker per build: ending it frees the parsers' memory. */
export function scanInWorker(
  files: Array<[string, Uint8Array]>,
): Promise<ScanResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    })
    const finish = (result: ScanResult | null) => {
      worker.terminate()
      if (result) {
        resolve(result)
      } else {
        reject(new Error("code_map_failed"))
      }
    }
    worker.onmessage = (event: MessageEvent<{ result: ScanResult | null }>) =>
      finish(event.data.result)
    worker.onerror = () => finish(null)
    worker.postMessage({ files })
  })
}
