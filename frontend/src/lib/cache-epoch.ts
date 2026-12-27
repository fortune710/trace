/**
 * Counts wipes, and makes writes and wipes take turns. Work that started before
 * a wipe checks the count when its turn comes, so it cannot put back what was
 * just removed.
 */
let epoch = 0
let tail: Promise<unknown> = Promise.resolve()

export function currentCacheEpoch() {
  return epoch
}

export function advanceCacheEpoch() {
  epoch += 1
}

/** Runs after everything queued before it, whether or not that worked. */
export function queueCacheWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.catch(() => undefined)
  return result
}
