/**
 * Brings the desktop app's top-level lists up to date as soon as the session is
 * confirmed, so they are fresh before their pages are opened.
 */
import { useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"

import { agentsListQueryOptions } from "@/hooks/use-agents"
import { useDesktopProjectSync } from "@/hooks/use-desktop-project-sync"
import { notificationsQueryOptions } from "@/hooks/use-notifications"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"

function SignedInPreload() {
  const queryClient = useQueryClient()
  const accountId = useSession().data?.user_id
  // Mounting this starts the project sync.
  useDesktopProjectSync()

  useEffect(() => {
    if (!accountId) return

    // Pages already open may have asked while there was no connection.
    void queryClient.refetchQueries(
      { type: "active", predicate: (query) => query.state.status === "error" },
      { cancelRefetch: false },
    )
    // Neither raises: a failure is left to the page that shows the list.
    void queryClient.prefetchQuery(agentsListQueryOptions(1))
    void queryClient.prefetchInfiniteQuery(notificationsQueryOptions)
  }, [accountId, queryClient])

  return null
}

export function DesktopPreload() {
  const { isTauri } = useRuntimeEnvironment()
  if (!isTauri) {
    return null
  }

  return <SignedInPreload />
}
