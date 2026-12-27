import { useContext, useSyncExternalStore } from "react"

import { useSession } from "@/hooks/use-session"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"

// The web build has no cache to hear from.
const subscribeToNothing = () => () => undefined

/**
 * Whose data may be shown: the signed-in account or, while the desktop app is
 * still checking, the last one. Changes to data need the session itself.
 */
export function useCacheAccountId(): string | undefined {
  const session = useSession()
  const cache = useContext(DesktopCacheContext)
  const remembered = useSyncExternalStore(
    cache?.subscribe ?? subscribeToNothing,
    () => cache?.rememberedAccountId(),
  )

  if (session.data) return session.data.user_id
  // Null is the server saying nobody is signed in.
  return session.data === null ? undefined : remembered
}

/** Whether the disk is still being read, so the last account is not yet known. */
export function useIsCacheLoading(): boolean {
  const cache = useContext(DesktopCacheContext)
  return useSyncExternalStore(
    cache?.subscribe ?? subscribeToNothing,
    () => cache?.isLoading() ?? false,
  )
}
