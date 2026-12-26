import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"

import {
  forgetPreviousAccountsData,
  sessionQueryKey,
} from "@/hooks/use-session"

const results = ["search", "payroll"]

function client() {
  const queryClient = new QueryClient()
  forgetPreviousAccountsData(queryClient)
  return queryClient
}

function signIn(queryClient: QueryClient, userId: string | null) {
  queryClient.setQueryData(
    sessionQueryKey,
    userId ? { user_id: userId } : null,
  )
}

describe("forgetPreviousAccountsData", () => {
  it("drops one account's data as soon as another signs in", () => {
    const queryClient = client()
    signIn(queryClient, "alice")
    queryClient.setQueryData(results, "alice's results")

    signIn(queryClient, null)
    signIn(queryClient, "bob")

    expect(queryClient.getQueryData(results)).toBeUndefined()
    expect(queryClient.getQueryData(sessionQueryKey)).toEqual({
      user_id: "bob",
    })
  })

  it("keeps the data when the same account signs in again", () => {
    const queryClient = client()
    signIn(queryClient, "alice")
    queryClient.setQueryData(results, "alice's results")

    // An expired session leaves the page behind its dialog as it was.
    signIn(queryClient, null)
    signIn(queryClient, "alice")

    expect(queryClient.getQueryData(results)).toBe("alice's results")
  })

  it("remembers the account after the session entry is discarded", () => {
    const queryClient = client()
    signIn(queryClient, "alice")
    queryClient.setQueryData(results, "alice's results")

    queryClient.removeQueries({ queryKey: sessionQueryKey })
    signIn(queryClient, "bob")

    expect(queryClient.getQueryData(results)).toBeUndefined()
  })
})
