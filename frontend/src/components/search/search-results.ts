import type { SearchMatch, SearchResults } from "@/lib/api"

export type SearchItem = {
  key: string
  type: "project" | "agent" | "finding" | "skill"
  name: string
  meta: string | null
  match: SearchMatch
  to: string
  /** Counted across all groups, starting at 1. */
  position: number
}

export type SearchGroup = {
  value: "Projects" | "Agents" | "Findings" | "Skills"
  items: SearchItem[]
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** The groups to list, leaving out every type that found nothing. */
export function toSearchGroups(results: SearchResults): SearchGroup[] {
  const id = encodeURIComponent
  let position = 0

  function item(values: Omit<SearchItem, "position">): SearchItem {
    position += 1
    return { ...values, position }
  }

  const groups: SearchGroup[] = [
    {
      value: "Projects",
      items: results.projects.map((project) =>
        item({
          key: `project:${project.id}`,
          type: "project",
          name: project.name,
          meta: null,
          match: project.match,
          to: `/projects/${id(project.id)}`,
        }),
      ),
    },
    {
      value: "Agents",
      items: results.agents.map((agent) =>
        item({
          key: `agent:${agent.id}`,
          type: "agent",
          name: agent.name,
          meta: capitalize(agent.review_category),
          match: agent.match,
          to: `/agents/${id(agent.id)}`,
        }),
      ),
    },
    {
      value: "Findings",
      items: results.findings.map((finding) =>
        item({
          key: `finding:${finding.id}`,
          type: "finding",
          name: finding.title,
          meta: [
            capitalize(finding.severity),
            capitalize(finding.status),
            finding.project_name,
            finding.source_location,
          ]
            .filter(Boolean)
            .join(" · "),
          match: finding.match,
          to: `/reviews/${id(finding.review_id)}/findings/${id(finding.id)}`,
        }),
      ),
    },
    {
      value: "Skills",
      items: results.skills.map((skill) => {
        // A skill has no page, so it opens on the first agent that has it.
        const [agent] = skill.agents
        return item({
          key: `skill:${skill.skill_id}`,
          type: "skill",
          name: skill.name,
          meta: [skill.source, skill.agents.map(({ name }) => name).join(", ")]
            .filter(Boolean)
            .join(" · "),
          match: skill.match,
          to: agent ? `/agents/${id(agent.id)}?tab=skills` : "/agents",
        })
      }),
    },
  ]

  return groups.filter((group) => group.items.length > 0)
}
