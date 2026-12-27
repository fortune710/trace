import { Link } from "react-router-dom"

import { ErrorState, type ErrorStateProps } from "@/components/errors/error-state"
import { isGone, requestErrorDescription } from "@/components/errors/request-errors"
import { Button } from "@/components/ui/button"

type RequestErrorStateProps = Pick<ErrorStateProps, "title" | "size" | "className"> & {
  error: unknown
  onRetry: () => void
  /** What to show instead when the item no longer exists. */
  notFound?: {
    title: string
    backTo: string
    backLabel: string
  }
  /** The request succeeded but the item was not there. */
  missing?: boolean
}

export function RequestErrorState({
  error,
  onRetry,
  notFound,
  missing = false,
  title,
  size,
  className,
}: RequestErrorStateProps) {
  if (notFound && (missing || isGone(error))) {
    return (
      <ErrorState
        size={size}
        className={className}
        title={notFound.title}
        description="It may have been deleted, or you may not have access to it."
        action={
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link to={notFound.backTo} />}
          >
            {notFound.backLabel}
          </Button>
        }
      />
    )
  }

  return (
    <ErrorState
      size={size}
      className={className}
      title={title}
      description={requestErrorDescription(error)}
      onRetry={onRetry}
    />
  )
}
