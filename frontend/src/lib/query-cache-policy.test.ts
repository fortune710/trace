import { describe, expect, it } from "vitest"

import { isPersistableQueryKey, toStoredData } from "@/lib/query-cache-policy"

const filters = { excludeStatus: "dismissed" }

describe("isPersistableQueryKey", () => {
  it.each([
    ["a project's reviews", ["reviews", "project", "project-a", 1]],
    ["a review", ["reviews", "review-a"]],
    ["a review's findings", ["findings", "review", "review-a", 1, filters, false]],
    ["a finding", ["findings", "detail", "finding-a"]],
    ["a finding's remediations", ["findings", "remediation", "finding-a"]],
    ["an agent list", ["agents", 1, 9, "all"]],
    ["an agent", ["agents", "detail", "agent-a"]],
    ["the agents a review can use", ["agents", "review-enabled"]],
    ["the model list", ["agents", "catalog"]],
    ["notifications", ["notifications", 20]],
    ["a finding's issue links", ["issue-tracking", "finding", "finding-a"]],
    ["a project's issue destination", ["issue-tracking", "project", "project-a"]],
  ])("saves %s", (_name, queryKey) => {
    expect(isPersistableQueryKey(queryKey)).toBe(true)
  })

  it.each([
    ["the session", ["auth", "session"]],
    ["provider credentials", ["credentials", "active"]],
    ["a remediation prompt", ["findings", "remediation", "remediation-a", "prompt"]],
    ["a skills search", ["agents", "skills-search", "lint"]],
    ["curated skills", ["agents", "skills-curated"]],
    ["search results", ["search", "payroll"]],
    ["the search rate limit", ["search-rate-limit"]],
    ["an issue preview", ["issue-tracking", "preview", "finding-a", "linear"]],
    ["Linear teams", ["issue-tracking", "linear", "teams"]],
    ["Linear projects", ["issue-tracking", "linear", "teams", "team-a", "projects"]],
    ["repositories", ["repositories", "github", ""]],
    ["branches", ["branches", "github", "repository-a", ""]],
    ["the GitHub connection", ["github", "connection"]],
    ["the project sync", ["desktop-project-sync", "account-a"]],
    ["projects, which have their own tables", ["projects", "desktop", "account-a", 1, 9]],
  ])("never saves %s", (_name, queryKey) => {
    expect(isPersistableQueryKey(queryKey)).toBe(false)
  })

  it.each([
    [["something-new", "a"]],
    [["reviews"]],
    [["reviews", undefined]],
    [["findings", "detail"]],
    [["findings", "detail", undefined]],
    [["agents", "something-new"]],
  ])("refuses the unknown or incomplete key %j", (queryKey) => {
    expect(isPersistableQueryKey(queryKey)).toBe(false)
  })
})

describe("toStoredData", () => {
  it("keeps only the first page of notifications", () => {
    const data = {
      pages: [{ items: ["first"] }, { items: ["second"] }],
      pageParams: [1, 2],
    }

    expect(toStoredData(["notifications", 20], data)).toEqual({
      pages: [{ items: ["first"] }],
      pageParams: [1],
    })
  })

  it("stores everything else as it is", () => {
    const data = { items: ["first", "second"], next_offset: null }

    expect(toStoredData(["reviews", "project", "project-a", 1], data)).toBe(data)
  })
})
