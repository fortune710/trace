import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { useContext } from 'react'
import { ApiError, authApi, isUnauthenticated, type Session } from '@/lib/api'
import { getRuntimeKind } from '@/hooks/use-runtime-environment'
import { releaseApiRequests } from '@/lib/session-gate'
import { DesktopCacheContext } from '@/lib/desktop-cache-context'
import { useSessionBoundary } from '@/components/auth/session-boundary-context'
import { resetAnalytics, trackEvent } from '@/lib/analytics'

export const sessionQueryKey = ['auth', 'session'] as const

/**
 * Cached data is not keyed by account, so drop it all when a different account
 * signs in. This runs as the session is stored, before any page can read it.
 */
export function forgetPreviousAccountsData(queryClient: QueryClient) {
  const sessionHash = hashKey(sessionQueryKey)
  let accountId: string | undefined

  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.queryHash !== sessionHash) {
      return
    }
    const next = (event.query.state.data as Session | null | undefined)?.user_id
    if (!next || next === accountId) {
      return
    }
    if (accountId) {
      queryClient.removeQueries({
        predicate: (query) => query.queryHash !== sessionHash,
      })
    }
    accountId = next
  })
}

let refreshInFlight: Promise<void> | undefined

function refreshOnce() {
  refreshInFlight ??= authApi
    .refresh()
    .then(() => undefined)
    .finally(() => {
      refreshInFlight = undefined
    })

  return refreshInFlight
}

/** The server did not say no: it could not be reached, or could not answer. */
function isUnanswered(error: unknown) {
  return !(error instanceof ApiError) || error.status === 429 || error.status >= 500
}

async function checkSession(): Promise<Session | null> {
  try {
    return await authApi.session()
  } catch (error) {
    if (!isUnauthenticated(error)) {
      throw error
    }
  }

  try {
    await refreshOnce()
    return await authApi.session()
  } catch (error) {
    // The desktop app drops its cached data when signed out, so there only a
    // real refusal counts.
    if (getRuntimeKind() === 'tauri' && isUnanswered(error)) {
      throw error
    }
    return null
  }
}

async function loadSession() {
  try {
    return await checkSession()
  } finally {
    releaseApiRequests()
  }
}

export function useSession() {
  return useQuery({
    queryKey: sessionQueryKey,
    queryFn: loadSession,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
}

export function useLogout() {
  const queryClient = useQueryClient()
  const boundary = useSessionBoundary()
  const cache = useContext(DesktopCacheContext)

  return useMutation({
    mutationFn: authApi.logout,
    retry: false,
    onMutate: () => {
      boundary.markIntentionalLogout()
      trackEvent('auth_logout_clicked')
    },
    onError: () => boundary.clearIntentionalLogout(),
    onSettled: async () => {
      resetAnalytics()
      // Whether or not the server heard, nothing of this account stays here.
      // The session is cleared once the disk is clean, so that quitting on the
      // sign-in page leaves nothing behind. A wipe that failed is tried again
      // as the session clears.
      await cache?.signOut().catch(() => undefined)
      queryClient.setQueryData(sessionQueryKey, null)
    },
  })
}

export function useUpdateAutomaticPullRequests() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: authApi.updateAutomaticPullRequests,
    retry: false,
    onSuccess: ({ automatic_pull_requests }) => {
      trackEvent('settings_automatic_prs_toggled', {
        enabled: automatic_pull_requests,
      })
      queryClient.setQueryData<Session | null>(sessionQueryKey, (session) =>
        session
          ? { ...session, automatic_pull_requests }
          : session,
      )
    },
  })
}
