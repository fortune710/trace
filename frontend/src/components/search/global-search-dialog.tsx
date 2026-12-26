import { useMemo, useState } from "react"
import { Autocomplete } from "@base-ui/react/autocomplete"
import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"
import { cn } from "cn"
import { useNavigate } from "react-router-dom"

import { SlidingHighlight } from "@/components/agents/sliding-highlight"
import { SearchResultRow } from "@/components/search/search-result-row"
import {
  toSearchGroups,
  type SearchGroup,
  type SearchItem,
} from "@/components/search/search-results"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import {
  SEARCH_QUERY_MAX_LENGTH,
  useSearch,
  type SearchState,
} from "@/hooks/use-search"
import { trackEvent } from "@/lib/analytics"
import { ApiError } from "@/lib/api"

function waitLabel(seconds: number | undefined) {
  if (seconds === undefined) {
    return "a few minutes"
  }
  const [amount, unit] =
    seconds < 60 ? [seconds, "second"] : [Math.ceil(seconds / 60), "minute"]
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`
}

function Message({
  children,
  onRetry,
}: {
  children: string
  onRetry?: () => void
}) {
  return (
    <div className="grid justify-items-center gap-3 px-3 py-10 text-center text-sm text-muted-foreground">
      <p>{children}</p>
      {onRetry ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
        >
          Try again
        </Button>
      ) : null}
    </div>
  )
}

/** What to show in place of results, or nothing when there are some. */
function SearchStatus({ state }: { state: SearchState }) {
  switch (state.status) {
    case "idle":
      return <Message>Search projects, agents, findings and skills.</Message>
    case "too-short":
      return <Message>Type at least 2 characters.</Message>
    case "too-many-words":
      return <Message>Use 8 words or fewer.</Message>
    case "loading":
      return (
        <div className="flex justify-center py-20">
          <Spinner className="size-6 text-muted-foreground" />
        </div>
      )
    case "rate-limited":
      return (
        <Message>
          {`Too many searches. Try again in ${waitLabel(state.retryAfterSeconds)}.`}
        </Message>
      )
    case "error": {
      const { error, retry } = state
      const status = error instanceof ApiError ? error.status : undefined
      // Sending a refused search again would only be refused again.
      if (status === 400) {
        return <Message>{error.message}</Message>
      }
      return (
        <Message onRetry={retry}>
          {status === 503
            ? "Search is temporarily unavailable."
            : "Search failed."}
        </Message>
      )
    }
    case "success":
      return null
  }
}

function SearchPalette({
  onSelect,
}: {
  onSelect: (item: SearchItem) => void
}) {
  const [input, setInput] = useState("")
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const state = useSearch(input)
  const results = state.status === "success" ? state.results : null
  const groups = useMemo(
    () => (results ? toSearchGroups(results) : []),
    [results],
  )
  const query = state.status === "success" ? state.query : ""
  // Text sits 6px lower in a two-line row than a group label does, and 12px
  // lower in a one-line row. The space above the list makes up the difference.
  const lastItem = groups.at(-1)?.items.at(-1)
  const topPadding = !lastItem ? "pt-2" : lastItem.meta ? "pt-1.5" : "pt-3"

  return (
    <Autocomplete.Root
      inline
      open
      mode="none"
      autoHighlight="always"
      keepHighlight
      items={groups}
      value={input}
      onValueChange={(value, details) => {
        // Choosing a result leaves the typed text as it is.
        if (details.reason !== "item-press") {
          setInput(value)
        }
      }}
      onItemHighlighted={(item: SearchItem | undefined) =>
        setActiveKey(item?.key ?? null)
      }
    >
      <div className="flex h-14 items-center gap-3 border-b border-white/10 pr-3 pl-5">
        <HugeiconsIcon
          icon={Search01Icon}
          size={18}
          strokeWidth={2}
          className="shrink-0 text-muted-foreground"
        />
        <Autocomplete.Input
          placeholder="Search Trace…"
          aria-label="Search"
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          autoFocus
          className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
        />
        <DialogClose
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
            />
          }
        >
          <HugeiconsIcon
            icon={Cancel01Icon}
            size={18}
            strokeWidth={2}
          />
          <span className="sr-only">Close</span>
        </DialogClose>
      </div>

      {/* Padded outside the scrolling area, so that a long list is cut off short
          of the dialog's edge instead of running into it. */}
      <div className={cn("px-1 pb-2", topPadding)}>
        <div className="max-h-[min(28rem,60vh)] overflow-y-auto">
          <SearchStatus state={state} />
          {state.status === "success" && groups.length === 0 ? (
            <Message>No results for that search.</Message>
          ) : null}
          {groups.length > 0 ? (
            // Keyed so that a new set of results starts without a highlight.
            <SlidingHighlight
              key={query}
              activeKey={activeKey}
            >
              {/* The names are private: masked in replays, unseen by autocapture. */}
              <Autocomplete.List className="ph-mask ph-sensitive">
                {(group: SearchGroup) => (
                  <Autocomplete.Group
                    key={group.value}
                    items={group.items}
                  >
                    <Autocomplete.GroupLabel className="pt-2 pr-3 pb-1 pl-3.75 text-xs text-muted-foreground">
                      {group.value}
                    </Autocomplete.GroupLabel>
                    <Autocomplete.Collection>
                      {(item: SearchItem) => (
                        <SearchResultRow
                          key={item.key}
                          item={item}
                          query={query}
                          onSelect={onSelect}
                        />
                      )}
                    </Autocomplete.Collection>
                  </Autocomplete.Group>
                )}
              </Autocomplete.List>
            </SlidingHighlight>
          ) : null}
        </div>
      </div>
    </Autocomplete.Root>
  )
}

export function GlobalSearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()

  function select(item: SearchItem) {
    trackEvent("search_result_clicked", {
      result_type: item.type,
      position: item.position,
      match: item.match,
    })
    // Closed by hand: moving between two agents or two findings keeps the same
    // page, and so this dialog, mounted.
    onOpenChange(false)
    navigate(item.to)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
    >
      <DialogContent
        showCloseButton={false}
        className="top-[18%] max-w-2xl translate-y-0 grid-cols-[minmax(0,1fr)] gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">Search Trace</DialogTitle>
        <DialogDescription className="sr-only">
          Search projects, agents, findings and skills, then choose a result to
          open it.
        </DialogDescription>
        <SearchPalette onSelect={select} />
      </DialogContent>
    </Dialog>
  )
}
