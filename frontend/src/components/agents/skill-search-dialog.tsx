import { useDeferredValue, useState } from "react"
import {
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"

import { SlidingHighlight } from "@/components/agents/sliding-highlight"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/components/ui/toast"
import {
  useAttachAgentSkill,
  useCuratedSkills,
  useSkillsSearch,
} from "@/hooks/use-agents"
import { ApiError, type SkillsCatalogSkill } from "@/lib/api"

function HighlightedName({ name, query }: { name: string; query: string }) {
  const start = query ? name.toLowerCase().indexOf(query.toLowerCase()) : -1

  if (start === -1) {
    return name
  }

  const end = start + query.length
  return (
    <>
      {name.slice(0, start)}
      <strong className="font-semibold">{name.slice(start, end)}</strong>
      {name.slice(end)}
    </>
  )
}

export function SkillSearchDialog({
  agentId,
  attachedSkillIds,
  disabled,
  open,
  onOpenChange,
}: {
  agentId: string
  attachedSkillIds: Set<string>
  disabled: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [query, setQuery] = useState("")
  const deferredQuery = useDeferredValue(query.trim())
  const isSearching = deferredQuery.length >= 2
  const search = useSkillsSearch(deferredQuery)
  const curated = useCuratedSkills(open && !isSearching)
  const attachSkill = useAttachAgentSkill(agentId)
  const { data, isLoading, isError } = isSearching ? search : curated
  const skills: SkillsCatalogSkill[] = data?.data ?? []

  function handleAttach(skill: SkillsCatalogSkill) {
    attachSkill.mutate(skill.id, {
      onSuccess: () => {
        toast.add({
          type: "success",
          title: "Skill attached",
          description: `${skill.name} is available for this agent’s reviews.`,
        })
      },
      onError: (error) => {
        toast.add({
          type: "error",
          title: "Could not attach skill",
          description:
            error instanceof ApiError
              ? error.message
              : "Please try again in a moment.",
        })
      },
    })
  }

  function renderResults() {
    if (isLoading) {
      return (
        <div className="flex justify-center py-20">
          <Spinner className="size-6 text-muted-foreground" />
        </div>
      )
    }

    if (skills.length === 0) {
      let message = isSearching
        ? "No skills matched that search."
        : "No curated skills were returned."
      if (isError) {
        message = "The skills catalog is temporarily unavailable."
      }
      return (
        <p className="px-3 py-10 text-center text-sm text-muted-foreground">
          {message}
        </p>
      )
    }

    // Keyed so that a new set of results starts without a highlight.
    return (
      <SlidingHighlight key={isSearching ? deferredQuery : ""}>
        <ol>
          {skills.map((skill, index) => {
            // Show the checkmark as soon as the skill is clicked, not only
            // once the refreshed agent arrives.
            const selected =
              attachedSkillIds.has(skill.id) ||
              (attachSkill.isPending && attachSkill.variables === skill.id)
            const unavailable = selected || attachSkill.isPending || disabled

            return (
              <li key={skill.id}>
                <button
                  type="button"
                  aria-pressed={selected}
                  aria-disabled={unavailable}
                  onClick={() => {
                    if (!unavailable) {
                      handleAttach(skill)
                    }
                  }}
                  className="relative flex min-h-11 w-full items-center gap-3.5 rounded-md pr-3 pl-3.75 text-left text-sm outline-none focus-visible:ring-1 focus-visible:ring-white/25 aria-disabled:cursor-default"
                >
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-xs text-muted-foreground tabular-nums"
                  >
                    {index + 1}.
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col py-1.5">
                    <span className="truncate">
                      <HighlightedName
                        name={skill.name}
                        query={isSearching ? deferredQuery : ""}
                      />
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {skill.source}
                      {typeof skill.installs === "number"
                        ? ` · ${skill.installs.toLocaleString()} installs`
                        : ""}
                    </span>
                  </span>
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    {selected ? (
                      <HugeiconsIcon
                        icon={Tick02Icon}
                        size={16}
                        strokeWidth={2.25}
                        data-testid="skill-selected-check"
                      />
                    ) : null}
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      </SlidingHighlight>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[18%] max-w-2xl translate-y-0 grid-cols-[minmax(0,1fr)] gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">Add skills from skills.sh</DialogTitle>
        <DialogDescription className="sr-only">
          Search the catalog or pick from curated skills. Select a skill to add
          it to this agent.
        </DialogDescription>

        <div className="flex h-14 items-center gap-3 border-b border-white/10 pr-3 pl-5">
          <HugeiconsIcon
            icon={Search01Icon}
            size={18}
            strokeWidth={2}
            className="shrink-0 text-muted-foreground"
          />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search skills…"
            aria-label="Search skills"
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
            <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
            <span className="sr-only">Close</span>
          </DialogClose>
        </div>

        <div className="max-h-[min(22rem,55vh)] overflow-y-auto px-1 py-2">
          {renderResults()}
        </div>
      </DialogContent>
    </Dialog>
  )
}
