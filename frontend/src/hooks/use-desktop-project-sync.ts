import { useContext } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"

import { currentCacheEpoch } from "@/lib/cache-epoch"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"
import { desktopProjectsQueryKey } from "@/lib/desktop-project-queries"
import { DesktopApiProjectSynchronizer } from "@/lib/desktop-project-sync"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"

export const desktopProjectSyncQueryKey = ["desktop-project-sync"] as const
const inFlightSyncs = new Map<string, ReturnType<DesktopApiProjectSynchronizer["sync"]>>()

function syncAccount(
  accountId: string,
  mayStore: (accountId: string) => boolean,
) {
  // A sync from before a wipe is discarded, so it is not one to join.
  const key = `${currentCacheEpoch()}:${accountId}`
  const current = inFlightSyncs.get(key)
  if (current) return current

  const sync = getLocalProjectsDatabase()
    .then((database) =>
      new DesktopApiProjectSynchronizer(database, undefined, mayStore).sync(
        accountId,
      ),
    )
    .finally(() => {
      inFlightSyncs.delete(key)
    })
  inFlightSyncs.set(key, sync)
  return sync
}

export function useDesktopProjectSync() {
  const runtime = useRuntimeEnvironment()
  const session = useSession()
  const queryClient = useQueryClient()
  const cache = useContext(DesktopCacheContext)
  const accountId = session.data?.user_id
  const queryKey = [...desktopProjectSyncQueryKey, accountId]
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await syncAccount(
        accountId!,
        (id) => cache?.canStore(id) ?? true,
      )
      if (result.status === "fresh") {
        cache?.markProjectsSynced(accountId!)
      }
      // Stored projects are on screen already, so read them again. A read still
      // under way began before the sync wrote, so it is dropped, not joined.
      // Waiting means a finished sync is never seen beside the old list.
      await queryClient.cancelQueries({ queryKey: desktopProjectsQueryKey })
      await queryClient.invalidateQueries({ queryKey: desktopProjectsQueryKey })
      return result
    },
    enabled: runtime.isTauri && Boolean(accountId),
    staleTime: Infinity,
    retry: false,
  })

  const syncNow = async () => {
    // A sync already running began before this call, so it may miss the change.
    // Refetching alone would only join it when it is the first one.
    if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") {
      await query.refetch({ cancelRefetch: false })
    }
    const result = await query.refetch()
    return result.data
  }

  return {
    ...query,
    accountId,
    isSyncing: query.isFetching,
    error: query.data?.error ?? query.error ?? null,
    syncNow,
  }
}
