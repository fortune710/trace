import { useState } from "react"
import { useLocation, useNavigate, useNavigationType } from "react-router-dom"

/**
 * Back and forward through the app's own history. It has to stay mounted across
 * page changes, or it forgets how far forward the user had been.
 */
export function useHistoryControls() {
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const { key } = useLocation()
  // React Router numbers each history entry it creates.
  const index: number = window.history.state?.idx ?? 0
  const [seen, setSeen] = useState({ key, furthest: index })

  // Adjusted during render, so the buttons never paint out of date.
  if (seen.key !== key) {
    setSeen({
      key,
      // A push drops the forward entries; back, forward and replace keep them.
      furthest:
        navigationType === "PUSH" ? index : Math.max(seen.furthest, index),
    })
  }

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
