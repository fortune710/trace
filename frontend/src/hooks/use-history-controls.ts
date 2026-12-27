import { useEffect, useState } from "react"
import { useLocation, useNavigate, useNavigationType } from "react-router-dom"

/**
 * Back and forward through the app's own history. How far forward the user had
 * been is also noted on the current entry, so a reload does not lose it.
 */
export function useHistoryControls() {
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const { key } = useLocation()
  // React Router numbers each history entry it creates.
  const index: number = window.history.state?.idx ?? 0
  const [seen, setSeen] = useState(() => ({
    key,
    furthest: Math.max(index, window.history.state?.furthest ?? 0),
  }))

  // Adjusted during render, so the buttons never paint out of date.
  if (seen.key !== key) {
    setSeen({
      key,
      // A push drops the forward entries; back, forward and replace keep them.
      furthest:
        navigationType === "PUSH" ? index : Math.max(seen.furthest, index),
    })
  }

  // Kept on the entry, not in storage, so it can never describe other history.
  useEffect(() => {
    window.history.replaceState(
      { ...window.history.state, furthest: seen.furthest },
      "",
    )
  }, [seen])

  const canGoBack = index > 0
  const canGoForward = index < seen.furthest

  return {
    canGoBack,
    canGoForward,
    // Guarded, because an entry before the first belongs to another document.
    goBack: () => {
      if (canGoBack) void navigate(-1)
    },
    goForward: () => {
      if (canGoForward) void navigate(1)
    },
  }
}
