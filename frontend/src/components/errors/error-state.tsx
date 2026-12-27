import type { ReactNode } from "react"
import { cn } from "cn"

import { ErrorIllustration } from "@/components/errors/error-illustration"
import { Button } from "@/components/ui/button"

export type ErrorStateProps = {
  title: string
  description: string
  /** `page` stands in for a whole page; `section` for one tab or panel of it. */
  size?: "page" | "section"
  onRetry?: () => void
  action?: ReactNode
  className?: string
}

export function ErrorState({
  title,
  description,
  size = "page",
  onRetry,
  action,
  className,
}: ErrorStateProps) {
  const isPage = size === "page"
  const Title = isPage ? "h1" : "p"

  return (
    <div
      role="alert"
      data-slot="error-state"
      data-size={size}
      className={cn(
        "flex w-full flex-col items-center justify-center text-center",
        isPage
          ? "min-h-[calc(100svh-7.5rem)] md:min-h-[calc(100svh-5rem)]"
          : "min-h-56 rounded-lg border border-border bg-card/30 p-6",
        className,
      )}
    >
      {isPage ? <ErrorIllustration className="mb-5 h-auto w-70 max-w-full" /> : null}
      <Title
        className={cn(
          "font-medium tracking-tight text-balance",
          isPage ? "text-xl" : "text-sm",
        )}
      >
        {title}
      </Title>
      <p className="mt-2 max-w-sm text-sm text-balance text-muted-foreground">
        {description}
      </p>
      {onRetry || action ? (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size={isPage ? "default" : "sm"}
              onClick={onRetry}
            >
              Try again
            </Button>
          ) : null}
          {action}
        </div>
      ) : null}
    </div>
  )
}
