import { useContext } from "react"

import { useSession } from "@/hooks/use-session"
import { DesktopCacheContext } from "@/lib/desktop-cache-context"

/**
 * Whose data may be shown: the signed-in account or, while the desktop app is
 * still checking, the last one. Changes to data need the session itself.
 */
export function useCacheAccountId(): string | undefined {
  const session = useSession()
  const cache = useContext(DesktopCacheContext)

  if (session.data) return session.data.user_id
  // Null is the server saying nobody is signed in.
  return session.data === null ? undefined : cache?.rememberedAccountId()
}
