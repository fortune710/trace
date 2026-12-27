import { useEffect, useRef } from "react"

import { toast } from "@/components/ui/toast"

/**
 * For a refresh that failed while earlier content is still on screen: leave the
 * content alone and offer a retry. The notice dismisses itself so that it does
 * not stay on top of that content.
 */
export function useRefreshErrorToast(
  failed: boolean,
  title: string,
  onRetry: () => void,
) {
  const retry = useRef(onRetry)

  useEffect(() => {
    retry.current = onRetry
  })

  useEffect(() => {
    if (!failed) return

    const id = toast.add({
      type: "warning",
      title,
      description: "Showing what loaded earlier.",
      timeout: 8000,
      actionProps: {
        children: "Retry",
        onClick: () => retry.current(),
      },
    })

    return () => toast.close(id)
  }, [failed, title])
}
