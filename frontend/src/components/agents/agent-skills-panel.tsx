import { useState } from "react"
import { Cancel01Icon, PlusSignIcon } from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"

import { AgentTabHeading } from "@/components/agents/agent-tab-heading"
import { SkillSearchDialog } from "@/components/agents/skill-search-dialog"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import { toast } from "@/components/ui/toast"
import { useDetachAgentSkill } from "@/hooks/use-agents"
import { trackEvent } from "@/lib/analytics"
import type { Agent, AgentSkill } from "@/lib/api"

function skillName(skill: AgentSkill, index: number) {
  if (typeof skill === "string") {
    return skill
  }
  if (typeof skill.name === "string" && skill.name.trim()) {
    return skill.name
  }
  if (typeof skill.id === "string" && skill.id.trim()) {
    return skill.id
  }
  return `Configured skill ${index + 1}`
}

function skillSource(skill: AgentSkill) {
  if (typeof skill === "string") {
    return "Custom label"
  }
  if (typeof skill.source === "string" && skill.source.trim()) {
    return skill.source
  }
  if (skill.provider === "skills.sh") {
    return "skills.sh"
  }
  return "Configured skill"
}

function skillId(skill: AgentSkill) {
  if (
    typeof skill === "object" &&
    skill.provider === "skills.sh" &&
    typeof skill.id === "string"
  ) {
    return skill.id
  }
  return null
}

function attachedIds(skills: AgentSkill[]) {
  return new Set(
    skills
      .map((skill) => skillId(skill))
      .filter((value): value is string => Boolean(value)),
  )
}

export function AgentSkillsPanel({
  agent,
  disabled,
  title,
  description,
}: {
  agent: Agent
  disabled: boolean
  title: string
  description: string
}) {
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const detachSkill = useDetachAgentSkill(agent.id)

  function openPicker() {
    trackEvent("agent_skills_picker_opened", { agent_id: agent.id })
    setIsDialogOpen(true)
  }

  function handleDetach(id: string, name: string) {
    detachSkill.mutate(id, {
      onSuccess: () => {
        toast.add({
          type: "success",
          title: "Skill removed",
          description: `${name} will no longer be used for new reviews.`,
        })
      },
      onError: () => {
        toast.add({
          type: "error",
          title: "Could not remove skill",
          description: "Please try again in a moment.",
        })
      },
    })
  }

  return (
    <section
      role="tabpanel"
      id="agent-skills-panel"
      aria-labelledby="agent-skills-tab"
    >
      <AgentTabHeading
        title={title}
        description={description}
        action={
          agent.skills.length > 0 && !disabled ? (
            <Button type="button" onClick={openPicker}>
              <HugeiconsIcon icon={PlusSignIcon} size={16} strokeWidth={2} />
              Add skills
            </Button>
          ) : null
        }
      />

      <div className="mt-4">
        {agent.skills.length === 0 ? (
          <Empty className="min-h-56 border-white/14 bg-[#0a0a0c]">
            <EmptyHeader>
              <EmptyTitle className="text-base">No skills configured</EmptyTitle>
              <EmptyDescription>
                Browse skills.sh and attach expertise this agent can apply during
                reviews.
              </EmptyDescription>
            </EmptyHeader>
            {disabled ? null : (
              <EmptyContent className="mt-2">
                <Button type="button" onClick={openPicker}>
                  <HugeiconsIcon icon={PlusSignIcon} size={16} strokeWidth={2} />
                  Add skills
                </Button>
              </EmptyContent>
            )}
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-lg border border-white/14 bg-[#0a0a0c]">
            {agent.skills.map((skill, index) => {
              const id = skillId(skill)
              return (
                <div
                  key={`${skillName(skill, index)}-${index}`}
                  className={`flex min-h-20 items-center justify-between gap-4 px-5 ${
                    index > 0 ? "border-t border-white/8" : ""
                  }`}
                >
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-medium">
                      {skillName(skill, index)}
                    </h3>
                    <p className="mt-1 truncate text-sm text-muted-foreground">
                      {skillSource(skill)}
                    </p>
                  </div>
                  {id && !disabled ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${skillName(skill, index)}`}
                      disabled={detachSkill.isPending}
                      onClick={() => handleDetach(id, skillName(skill, index))}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={2} />
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <SkillSearchDialog
        agentId={agent.id}
        attachedSkillIds={attachedIds(agent.skills)}
        disabled={disabled}
        open={isDialogOpen}
        onOpenChange={setIsDialogOpen}
      />
    </section>
  )
}
