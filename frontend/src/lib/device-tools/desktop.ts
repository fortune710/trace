/**
 * The desktop app's one set of local-review pieces, joined to the real commands,
 * database and API. Only used inside Tauri.
 */
import { invoke } from "@tauri-apps/api/core"

import { logAnalytics } from "@/lib/analytics/client"
import { ApiError, authApi, reviewsApi } from "@/lib/api"
import { createCodeMaps } from "@/lib/code-map/code-maps"
import { CodeMapDatabase } from "@/lib/code-map/database"
import { scanInWorker } from "@/lib/code-map/scan-in-worker"
import { loadDesktopDatabase } from "@/lib/desktop-database"
import { createLocalReviewCopy } from "@/lib/local-source-snapshot"

import { openDeviceConnection } from "./bridge"
import { createToolListeners } from "./listeners"
import { desktopSystem, keepAwake } from "./platform"
import { createReviewDevice } from "./review-device"
import { ReviewCopyDatabase } from "./review-copies"
import { createDeviceToolService, type DeviceLogEntry } from "./service"

const ENDED_STATUSES = ["completed", "failed", "cancelled"]
const PROBLEMS = [
  "sign_in_needed",
  "stopped_refused",
  "stopped_replaced",
  "stopped_failed",
]

/** Codes only: no paths, queries or file text ever reach a log. */
function log(entry: DeviceLogEntry) {
  console.info(JSON.stringify(entry))
  const failed =
    entry.event === "device_tool"
      ? entry.outcome !== "ok"
      : PROBLEMS.includes(entry.outcome)
  if (failed) {
    logAnalytics("warn", entry.event, {
      action: entry.action ?? null,
      outcome: entry.outcome,
    })
  }
}

async function isReviewOver(reviewId: string) {
  try {
    const review = await reviewsApi.get(reviewId)
    return ENDED_STATUSES.includes(review.status)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return true
    }
    throw error
  }
}

function build() {
  const database = loadDesktopDatabase()
  let accountId: string | undefined

  const codeMaps = createCodeMaps({
    store: new CodeMapDatabase(database),
    listPaths: async (snapshotId) =>
      (
        await invoke<{ paths: string[] }>("desktop_snapshot_source_paths", {
          snapshotId,
        })
      ).paths,
    readFile: async (snapshotId, path) =>
      (
        await invoke<{ content: string }>("desktop_snapshot_read_file", {
          snapshotId,
          path,
        })
      ).content,
    scan: scanInWorker,
  })

  const service = createDeviceToolService({
    system: desktopSystem(),
    listeners: createToolListeners({
      invoke,
      queryCodeMap: (copy, parameters) => {
        if (!accountId) {
          return Promise.reject("snapshot_missing")
        }
        return codeMaps.query(accountId, copy, parameters)
      },
    }),
    keepAwake,
    open: openDeviceConnection,
    accountId: () => accountId,
    copies: new ReviewCopyDatabase(database),
    deleteSnapshot: (snapshotId) =>
      invoke("desktop_snapshot_delete", { snapshotId }),
    pruneCopies: (keep) => invoke("desktop_snapshot_prune", { keep }),
    isReviewOver,
    cancelReview: (reviewId) => reviewsApi.cancel(reviewId),
    signIn: () => authApi.refresh(),
    log,
  })

  const device = createReviewDevice({
    invoke,
    copyFolder: createLocalReviewCopy,
    codeMaps,
    newId: () => crypto.randomUUID(),
    log: (event) => logAnalytics("warn", event),
  })

  return {
    service,
    device,
    /** Another account never sees the previous account's copies. */
    setAccount(next: string | undefined) {
      if (next === accountId) {
        return
      }
      service.disconnect()
      accountId = next
    },
  }
}

let reviews: ReturnType<typeof build> | undefined

export function desktopReviews() {
  reviews ??= build()
  return reviews
}
