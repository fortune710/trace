/**
 * Counts wipes. Work that started before a wipe compares this before writing,
 * so it cannot put back what was just removed.
 */
let epoch = 0

export function currentCacheEpoch() {
  return epoch
}

export function advanceCacheEpoch() {
  epoch += 1
}
