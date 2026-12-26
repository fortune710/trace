import { describe, expect, it } from "vitest"

import { toSearchGroups } from "@/components/search/search-results"
import { noSearchResults, searchResults } from "@/test/search-fixtures"

describe("toSearchGroups", () => {
  it("groups results in a fixed order, numbering them across groups", () => {
    const groups = toSearchGroups(searchResults)

    expect(groups.map((group) => group.value)).toEqual([
      "Projects",
      "Agents",
      "Findings",
      "Skills",
    ])
    expect(
      groups.flatMap((group) => group.items).map((item) => item.position),
    ).toEqual([1, 2, 3, 4])
  })

  it("describes each result and says where it leads", () => {
    const items = toSearchGroups(searchResults).flatMap((group) => group.items)

    expect(items.map(({ type, meta, to }) => ({ type, meta, to }))).toEqual([
      { type: "project", meta: null, to: "/projects/project-1" },
      { type: "agent", meta: "Engineering", to: "/agents/agent-1" },
      {
        type: "finding",
        meta: "High · Open · auth-service · auth/session.py:42",
        to: "/reviews/review-1/findings/finding-1",
      },
      {
        type: "skill",
        meta: "supabase/agent-skills · Security Scout, Auth Scout",
        to: "/agents/agent-2?tab=skills",
      },
    ])
  })

  it("drops a type with no results", () => {
    const groups = toSearchGroups({
      ...searchResults,
      agents: [],
      skills: [],
    })

    expect(groups.map((group) => group.value)).toEqual(["Projects", "Findings"])
    expect(toSearchGroups(noSearchResults)).toEqual([])
  })

  it("leaves out a finding's location when there is none", () => {
    const [group] = toSearchGroups({
      ...noSearchResults,
      findings: [{ ...searchResults.findings[0], source_location: null }],
    })

    expect(group.items[0].meta).toBe("High · Open · auth-service")
  })
})
