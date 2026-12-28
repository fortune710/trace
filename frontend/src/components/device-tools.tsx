/**
 * Answers the server's questions about local folders while a review of one is
 * going, and says so on screen.
 */
import { useEffect, useSyncExternalStore } from "react"

import { Button } from "@/components/ui/button"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import { useSession } from "@/hooks/use-session"
import { desktopReviews } from "@/lib/device-tools/desktop"

/** A review can end while this computer is not connected to hear of it. */
const CHECK_ENDED_EVERY_MS = 30_000

function SignedInDeviceTools() {
  const accountId = useSession().data?.user_id
  const reviews = desktopReviews()
  const { service } = reviews
  const status = useSyncExternalStore(service.subscribe, service.status)
  const answering = status.reviews > 0

  useEffect(() => {
    reviews.setAccount(accountId)
    if (accountId) {
      // A failure here is retried the next time a review starts or the app does.
      void service.resume().catch(() => undefined)
    }
  }, [accountId, reviews, service])

  useEffect(() => {
    if (!answering) return

    const timer = setInterval(() => {
      void service.checkEnded().catch(() => undefined)
    }, CHECK_ENDED_EVERY_MS)
    return () => clearInterval(timer)
  }, [answering, service])

  if (!answering) {
    return null
  }

  return (
    <div
      data-slot="device-notice"
      role="status"
      className="fixed right-4 bottom-4 z-40 flex max-w-sm items-center gap-3 rounded-lg border border-border bg-card p-3 text-sm text-card-foreground shadow-lg"
    >
      <p>
        {status.state === "waiting"
          ? "Reconnecting to continue a local review…"
          : "Reading files for a local review. Keep Trace open."}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void service.stopReviews()}
      >
        {status.reviews === 1 ? "Stop review" : "Stop reviews"}
      </Button>
    </div>
  )
}

export function DeviceTools() {
  const { isTauri } = useRuntimeEnvironment()
  if (!isTauri) {
    return null
  }

  return <SignedInDeviceTools />
}
