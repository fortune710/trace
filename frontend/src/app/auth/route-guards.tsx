import { useState } from "react"
import { Navigate, Outlet, useLocation } from "react-router-dom"

import { rememberReturnTo } from "@/app/auth/return-to"
import { AuthLoading } from "@/components/auth/layout"
import { CrashState } from "@/components/errors/crash-state"
import { ErrorBoundary } from "@/components/errors/error-boundary"
import { AppShell } from "@/components/layout/app-shell"
import { useSessionBoundary } from "@/components/auth/session-boundary-context"
import {
  useCacheAccountId,
  useIsCacheLoading,
} from "@/hooks/use-cache-account"
import { NotificationStream } from "@/hooks/use-notifications"
import { useSession } from "@/hooks/use-session"

const pageCrash = (
  <AppShell>
    <section className="mx-auto w-full max-w-6xl px-6 py-8 md:px-10 md:py-10">
      <CrashState onReload={() => window.location.reload()} />
    </section>
  </AppShell>
)

export function AuthenticatedOnly() {
  const session = useSession()
  const location = useLocation()
  const boundary = useSessionBoundary()
  const accountId = useCacheAccountId()
  const isCacheLoading = useIsCacheLoading()
  // The desktop app shows the last account's data until the session is known.
  const showingCache = session.data === undefined && accountId !== undefined
  // A slow disk can still be reading when the check has already failed.
  const awaitingCache =
    session.data === undefined && accountId === undefined && isCacheLoading

  // Pages are rebuilt for a different account, so that none of the last one's
  // rows stay up. They stay as they are when a session merely ends.
  const [pageAccountId, setPageAccountId] = useState(accountId)
  if (accountId && accountId !== pageAccountId) {
    setPageAccountId(accountId)
  }

  if ((session.isPending && !showingCache) || awaitingCache) {
    return <AuthLoading />
  }

  if (!session.data && !showingCache && !boundary.isSessionExpired) {
    rememberReturnTo(`${location.pathname}${location.search}`)
    return <Navigate to="/sign-in" replace />
  }

  return (
    <>
      <NotificationStream />
      <ErrorBoundary
        key={pageAccountId}
        fallback={pageCrash}
        resetKey={location.pathname}
      >
        <Outlet />
      </ErrorBoundary>
    </>
  )
}

export function GuestOnly() {
  const session = useSession()

  if (session.isPending) {
    return <AuthLoading />
  }

  if (session.data) {
    return <Navigate to="/account" replace />
  }

  return <Outlet />
}
