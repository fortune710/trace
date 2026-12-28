// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as api from "@/lib/api"
import { holdApiRequests, releaseApiRequests } from "@/lib/session-gate"
import type { DesktopRequest } from "@/lib/desktop-http"

const invoke = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke }))
vi.mock("@/lib/desktop-telemetry", () => ({
  desktopTelemetry: { record: vi.fn() },
}))

const page = { page: 1, pageSize: 10 }
const none = {} as never
const avatar = new File([new Uint8Array([1])], "avatar.png", {
  type: "image/png",
})

// These build a URL for the browser or the notification stream to open.
const urlBuilders = ["oauthUrl", "desktopOAuthUrl", "streamUrl"]

// The arguments for every method that sends a request.
const requests: Record<string, Record<string, unknown[]>> = {
  authApi: {
    session: [],
    updateAutomaticPullRequests: [true],
    refresh: [],
    login: ["user@example.test", "password"],
    register: ["user@example.test", "password"],
    verifyEmail: ["token"],
    recoverPassword: ["user@example.test"],
    resetPassword: ["token", "password"],
    logout: [],
    githubConnection: [],
    beginGitHubConnection: [],
    beginLinearConnection: [],
    exchangeDesktopOAuth: ["code", "verifier"],
  },
  projectsApi: {
    list: [page],
    get: ["project-1"],
    create: [none],
    issueTracking: ["project-1"],
    updateIssueTracking: ["project-1", none],
  },
  agentsApi: {
    list: [{ ...page, includeDisabled: false }],
    get: ["agent-1"],
    catalog: [],
    create: [none],
    update: ["agent-1", none],
    disable: ["agent-1"],
    uploadAvatar: ["agent-1", avatar, none],
    deleteAvatar: ["agent-1"],
    listSkills: ["agent-1"],
    attachSkill: ["agent-1", "owner/skill"],
    detachSkill: ["agent-1", "owner/skill"],
  },
  skillsApi: {
    list: [],
    search: [{ query: "review" }],
    curated: [],
  },
  reviewsApi: {
    list: [{ ...page, projectId: "project-1" }],
    create: [none, "idempotency-key"],
    get: ["review-1"],
    cancel: ["review-1"],
  },
  searchApi: {
    search: ["auth"],
  },
  findingsApi: {
    list: [{ ...page, reviewId: "review-1" }],
    get: ["finding-1"],
    updateStatus: ["finding-1", "accepted"],
    previewIssue: ["finding-1", "github"],
    listIssueLinks: ["finding-1"],
  },
  issueTrackingApi: {
    listLinearTeams: [],
    listLinearProjects: ["team-1"],
  },
  remediationsApi: {
    getPatch: ["remediation-1"],
    listForFinding: ["finding-1"],
    getPrompt: ["remediation-1"],
    createPullRequest: ["remediation-1"],
    completeLocalApply: ["remediation-1", none],
    createIssue: ["remediation-1", "github"],
  },
  notificationsApi: {
    list: [page],
    markRead: ["notification-1"],
    markAllRead: [],
  },
  credentialsApi: {
    list: [page],
    create: [none],
    rotate: ["credential-1", none],
    revoke: ["credential-1"],
  },
  repositoriesApi: {
    list: [{ page: 1 }],
    listBranches: [{ page: 1, repositoryId: "repository-1" }],
  },
}

type Method = (...args: unknown[]) => Promise<unknown>

const groups = Object.entries(api).filter(([name]) => name.endsWith("Api")) as
  Array<[string, Record<string, Method>]>

describe("API requests in the desktop app", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ csrf_token: "token" }),
      retryAfter: null,
      requestId: null,
    })
  })

  it("covers every method that sends a request", () => {
    const methods = groups.flatMap(([group, members]) =>
      Object.keys(members)
        .filter((method) => !urlBuilders.includes(method))
        .map((method) => `${group}.${method}`),
    )
    const covered = Object.entries(requests).flatMap(([group, members]) =>
      Object.keys(members).map((method) => `${group}.${method}`),
    )

    expect(covered.sort()).toEqual(methods.sort())
  })

  it.each(
    Object.entries(requests).flatMap(([group, members]) =>
      Object.entries(members).map(
        ([method, args]) => [`${group}.${method}`, group, method, args] as const,
      ),
    ),
  )("sends %s through the Rust command", async (_name, group, method, args) => {
    const members = Object.fromEntries(groups)[group]

    await members[method](...args)

    const sent = invoke.mock.calls.at(-1) as
      | [string, { request: DesktopRequest }]
      | undefined

    expect(sent?.[0]).toBe("desktop_http_request")
    // Rust only forwards these paths.
    expect(sent?.[1].request.path).toMatch(/^\/(auth|api\/v1)\//)
  })
})

describe("requests while the session is unconfirmed", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockResolvedValue({
      status: 200,
      body: "{}",
      retryAfter: null,
      requestId: null,
    })
  })

  afterEach(releaseApiRequests)

  it("waits to send a data request until the session has been checked", async () => {
    holdApiRequests()
    const request = api.agentsApi.get("agent-1")

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(invoke).not.toHaveBeenCalled()

    releaseApiRequests()
    await request
    expect(invoke).toHaveBeenCalledOnce()
  })

  it("sends the requests that check the session", async () => {
    holdApiRequests()

    await api.authApi.session()

    expect(invoke).toHaveBeenCalledOnce()
  })
})
