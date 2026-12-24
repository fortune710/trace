// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { BrowserRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import App from "@/app/App"
import { authApi } from "@/lib/api"

vi.mock("@/hooks/use-session", () => ({
  sessionQueryKey: ["session"],
  useSession: () => ({
    data: null,
    isPending: false,
    isSuccess: true,
  }),
}))

function renderApp(url: string) {
  window.history.replaceState(null, "", url)
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>,
  )
}

describe("password reset links", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  // The emailed path is built in backend/auth/email_delivery.py.
  it.each(["/auth/reset-password", "/reset-password"])(
    "opens %s and submits the token from the fragment",
    async (path) => {
      const resetPassword = vi
        .spyOn(authApi, "resetPassword")
        .mockResolvedValue({ message: "ok" })
      const user = userEvent.setup()

      renderApp(`${path}#token=reset%2Ftoken`)

      expect(screen.getByRole("heading", { name: "Choose a new password" })).toBeTruthy()
      expect(window.location.pathname).toBe(path)
      expect(window.location.hash).toBe("#token=reset%2Ftoken")

      await user.type(screen.getByLabelText("Password"), "correct-horse-battery")
      await user.click(screen.getByRole("button", { name: "Reset password" }))

      expect(resetPassword).toHaveBeenCalledWith("reset/token", "correct-horse-battery")
    },
  )
})
