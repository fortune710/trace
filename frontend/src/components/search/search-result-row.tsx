import { Autocomplete } from "@base-ui/react/autocomplete"
import {
  Alert02Icon,
  BotIcon,
  Folder01Icon,
  PuzzleIcon,
} from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"

import { HighlightedName } from "@/components/search/highlighted-name"
import type { SearchItem } from "@/components/search/search-results"

const icons = {
  project: Folder01Icon,
  agent: BotIcon,
  finding: Alert02Icon,
  skill: PuzzleIcon,
}

export function SearchResultRow({
  item,
  query,
  onSelect,
}: {
  item: SearchItem
  query: string
  onSelect: (item: SearchItem) => void
}) {
  return (
    <Autocomplete.Item
      value={item}
      data-highlight-key={item.key}
      onClick={() => onSelect(item)}
      className="relative flex min-h-11 w-full items-center gap-3.5 rounded-md pr-3 pl-3.75 text-left text-sm outline-none select-none scroll-mt-7"
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <HugeiconsIcon
          icon={icons[item.type]}
          size={16}
          strokeWidth={2}
          aria-hidden="true"
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col py-1.5">
        <span className="truncate">
          <HighlightedName
            name={item.name}
            query={query}
          />
        </span>
        {item.meta ? (
          <span className="truncate text-xs text-muted-foreground">
            {item.meta}
          </span>
        ) : null}
      </span>
    </Autocomplete.Item>
  )
}
