import type { SearchResults } from "@/lib/api"

export const noSearchResults: SearchResults = {
  projects: [],
  agents: [],
  findings: [],
  skills: [],
}

export const searchResults: SearchResults = {
  projects: [{ id: "project-1", name: "auth-service", match: "prefix" }],
  agents: [
    {
      id: "agent-1",
      name: "Auth Scout",
      review_category: "engineering",
      match: "prefix",
    },
  ],
  findings: [
    {
      id: "finding-1",
      review_id: "review-1",
      project_id: "project-1",
      project_name: "auth-service",
      title: "Auth token logged in plain text",
      severity: "high",
      status: "open",
      source_location: "auth/session.py:42",
      match: "prefix",
    },
  ],
  skills: [
    {
      skill_id: "supabase/agent-skills/auth-hardening",
      name: "auth-hardening",
      source: "supabase/agent-skills",
      agents: [
        { id: "agent-2", name: "Security Scout" },
        { id: "agent-1", name: "Auth Scout" },
      ],
      match: "prefix",
    },
  ],
}
