import {
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { authApi, isUnauthenticated, type Session } from '@/lib/api'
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

async function loadSession(): Promise<Session | null> {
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
  } catch {
    return null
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

  return useMutation({
    mutationFn: authApi.logout,
    retry: false,
    onMutate: () => {
      boundary.markIntentionalLogout()
      trackEvent('auth_logout_clicked')
    },
    onError: () => boundary.clearIntentionalLogout(),
    onSettled: () => {
      resetAnalytics()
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
