import { ErrorState } from "@/components/errors/error-state"
import { Button } from "@/components/ui/button"

export function CrashState({
  onReload,
  className,
}: {
  onReload: () => void
  className?: string
}) {
  return (
    <ErrorState
      className={className}
      title="Something went wrong"
      description="Trace hit an unexpected error. Reload the page to continue."
      action={
        <Button
          type="button"
          variant="outline"
          onClick={onReload}
        >
          Reload
        </Button>
      }
    />
  )
}
