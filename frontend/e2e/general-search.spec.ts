import { expect, test, type Locator, type Page, type Route } from "@playwright/test"

const apiBaseUrl = process.env.E2E_API_BASE_URL ?? "http://127.0.0.1:18000"

const results = {
  projects: [{ id: "project-1", name: "auth-service", match: "prefix" }],
  agents: [
    {
      id: "agent-1",
      name: "Auth Scout",
      review_category: "security",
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
      agents: [{ id: "agent-2", name: "Security Scout" }],
      match: "prefix",
    },
  ],
}

const agent = {
  id: "agent-2",
  name: "Security Scout",
  personality: null,
  review_category: "security",
  model_provider: "openai",
  model_name: "gpt-5.1",
  avatar: null,
  skills: [] as unknown[],
  credential_id: null,
  configuration_version: 1,
  created_at: "2026-10-21T00:00:00Z",
  updated_at: "2026-10-21T00:00:00Z",
  disabled_at: null,
}

const corsHeaders = {
  "access-control-allow-credentials": "true",
  "access-control-allow-origin": "http://127.0.0.1:5173",
  "access-control-allow-headers": "content-type, x-csrf-token",
}

type SearchReply = { json: unknown; status?: number }

async function fulfillJson(route: Route, json: unknown, status = 200) {
  await route.fulfill({
    contentType: "application/json",
    headers: corsHeaders,
    json,
    status,
  })
}

async function mockApi(
  page: Page,
  search: (query: string) => SearchReply | Promise<SearchReply>,
) {
  await page.route(`${apiBaseUrl}/**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())

    if (request.method() === "OPTIONS") {
      await route.fulfill({ headers: corsHeaders, status: 204 })
      return
    }
    if (url.pathname === "/auth/session") {
      await fulfillJson(route, { user_id: "user-1", session_id: "session-1" })
      return
    }
    if (url.pathname === "/auth/csrf") {
      await fulfillJson(route, { csrf_token: "csrf-token" })
      return
    }
    if (url.pathname === "/api/v1/projects") {
      await fulfillJson(route, { items: [], next_offset: null })
      return
    }
    if (url.pathname === "/api/v1/agents/agent-2") {
      await fulfillJson(route, agent)
      return
    }
    if (url.pathname === "/api/v1/search") {
      const reply = await search(url.searchParams.get("q") ?? "")
      await fulfillJson(route, reply.json, reply.status)
      return
    }

    await fulfillJson(route, { error: { code: "not_found" } }, 404)
  })
}

function searchDialog(page: Page) {
  return page.getByRole("dialog", { name: "Search Trace" })
}

async function openSearch(page: Page, query: string) {
  // The shortcut is heard only once the app shell is on screen.
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeVisible()
  await page.keyboard.press("ControlOrMeta+k")
  const dialog = searchDialog(page)
  await dialog.getByRole("combobox", { name: "Search" }).fill(query)
  return dialog
}

/** The one highlight sits exactly behind the given row. */
async function expectHighlightOn(dialog: Locator, row: Locator) {
  const highlight = dialog.getByTestId("sliding-highlight")
  await expect(row).toHaveAttribute("data-highlighted", "")
  await expect(highlight).toHaveCSS("opacity", "1")
  await expect
    .poll(async () => {
      const [behind, front] = await Promise.all([
        highlight.boundingBox(),
        row.boundingBox(),
      ])
      return Math.round(Math.abs(behind!.y - front!.y))
    })
    .toBe(0)
}

test("search shows grouped results and one highlight that follows", async ({
  page,
}) => {
  let release = () => {}
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  await mockApi(page, async () => {
    await ready
    return { json: results }
  })
  await page.goto("/projects")

  await page.getByRole("button", { name: "Search", exact: true }).click()
  const dialog = searchDialog(page)
  const input = dialog.getByRole("combobox", { name: "Search" })
  await expect(input).toBeFocused()
  await input.fill("auth")
  await expect(dialog.getByRole("status", { name: "Loading" })).toBeVisible()
  release()

  for (const group of ["Projects", "Agents", "Findings", "Skills"]) {
    await expect(dialog.getByRole("group", { name: group })).toBeVisible()
  }
  const options = dialog.getByRole("option")
  await expect(options).toHaveCount(4)
  await expectHighlightOn(dialog, options.nth(0))

  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  await expectHighlightOn(dialog, options.nth(2))

  await options.nth(3).hover()
  await expectHighlightOn(dialog, options.nth(3))
  await expect(input).toBeFocused()

  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
})

test("a long list scrolls to keep the highlighted result in view", async ({
  page,
}) => {
  const many = Array.from({ length: 5 }, (_, index) => index + 1)
  await mockApi(page, () => ({
    json: {
      projects: many.map((n) => ({
        id: `project-${n}`,
        name: `auth-project-${n}`,
        match: "prefix",
      })),
      agents: many.map((n) => ({
        ...results.agents[0],
        id: `agent-${n}`,
        name: `Auth Agent ${n}`,
      })),
      findings: many.map((n) => ({
        ...results.findings[0],
        id: `finding-${n}`,
      })),
      skills: many.map((n) => ({ ...results.skills[0], skill_id: `skill-${n}` })),
    },
  }))
  await page.goto("/projects")
  const dialog = await openSearch(page, "auth")
  const options = dialog.getByRole("option")
  await expect(options).toHaveCount(20)
  await expectHighlightOn(dialog, options.first())

  // Up from the first result wraps round to the last one.
  await page.keyboard.press("ArrowUp")

  await expectHighlightOn(dialog, options.last())
  await expect(options.last()).toBeInViewport()

  // And round again to the top, with the first group's label back in view.
  await page.keyboard.press("ArrowDown")
  await expectHighlightOn(dialog, options.first())
  await expect(dialog.getByText("Projects", { exact: true })).toBeInViewport({
    ratio: 1,
  })
})

for (const [name, url] of [
  ["auth-service", "/projects/project-1"],
  ["Auth Scout", "/agents/agent-1"],
  ["Auth token logged", "/reviews/review-1/findings/finding-1"],
  ["auth-hardening", "/agents/agent-2?tab=skills"],
]) {
  test(`choosing ${name} opens ${url}`, async ({ page }) => {
    await mockApi(page, () => ({ json: results }))
    await page.goto("/projects")
    const dialog = await openSearch(page, "auth")

    // The finding's row also names the project, so match from the start.
    await dialog.getByRole("option", { name: new RegExp(`^${name}`) }).click()

    await expect(page).toHaveURL(url)
    await expect(dialog).toHaveCount(0)
    if (url.endsWith("?tab=skills")) {
      await expect(page.getByRole("tab", { name: "Skills" })).toHaveAttribute(
        "aria-selected",
        "true",
      )
    }
  })
}

test("empty types are left out, and failures say what happened", async ({
  page,
}) => {
  await mockApi(page, (query) => {
    if (query === "limit") {
      return { json: { error: { code: "rate_limited" } }, status: 429 }
    }
    return {
      json: {
        projects: query === "auth" ? results.projects : [],
        agents: [],
        findings: [],
        skills: [],
      },
    }
  })
  await page.goto("/projects")
  const dialog = await openSearch(page, "auth")
  const input = dialog.getByRole("combobox", { name: "Search" })

  await expect(dialog.getByRole("group", { name: "Projects" })).toBeVisible()
  await expect(dialog.getByRole("group")).toHaveCount(1)

  await input.fill("nothing")
  await expect(dialog.getByText("No results for that search.")).toBeVisible()
  await expect(dialog.getByRole("group")).toHaveCount(0)

  await input.fill("limit")
  await expect(
    dialog.getByText("Too many searches. Try again in a few minutes."),
  ).toBeVisible()
})

/** Space above the first line of text in the list, and below the last one. */
async function textGaps(dialog: Locator) {
  return dialog.evaluate((popup) => {
    // Measured inside the dialog's own border, and unaffected by its animation.
    const list = popup.querySelector('[role="listbox"]')!
    const header = popup.querySelector("input")!.parentElement!
    const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT)
    const lines: DOMRect[] = []
    while (walker.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(walker.currentNode)
      lines.push(range.getBoundingClientRect())
    }
    const bottom = popup.getBoundingClientRect().bottom - popup.clientTop
    return {
      above: Math.min(...lines.map((line) => line.top)) -
        header.getBoundingClientRect().bottom,
      below: bottom - Math.max(...lines.map((line) => line.bottom)),
    }
  })
}

for (const [name, json] of [
  [
    "results that end in a two-line row",
    {
      ...results,
      findings: [
        results.findings[0],
        { ...results.findings[0], id: "finding-2" },
      ],
    },
  ],
  ["only one-line rows", { ...results, agents: [], findings: [], skills: [] }],
] as const) {
  test(`the list has even space above and below ${name}`, async ({ page }) => {
    await mockApi(page, () => ({ json }))
    await page.goto("/projects")
    const dialog = await openSearch(page, "auth")
    await expect(dialog.getByRole("option").first()).toBeVisible()

    await expect
      .poll(async () => {
        const { above, below } = await textGaps(dialog)
        return Math.abs(above - below)
      })
      .toBeLessThanOrEqual(1)
  })
}

test("search opens from the mobile sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockApi(page, () => ({ json: results }))
  await page.goto("/projects")

  await page.getByRole("button", { name: "Toggle Sidebar" }).click()
  await page.getByRole("button", { name: "Search", exact: true }).click()

  const dialog = searchDialog(page)
  await expect(page.getByRole("dialog", { name: "Sidebar" })).toHaveCount(0)
  const input = dialog.getByRole("combobox", { name: "Search" })
  await expect(input).toBeFocused()
  await input.fill("auth")
  await expect(dialog.getByRole("option")).toHaveCount(4)
})
