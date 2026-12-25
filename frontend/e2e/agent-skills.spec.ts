import { expect, test, type Page, type Route } from "@playwright/test"

const apiBaseUrl = process.env.E2E_API_BASE_URL ?? "http://127.0.0.1:18000"

const agent = {
  id: "agent-1",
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

const skill = {
  id: "supabase/agent-skills/postgres-best-practices",
  slug: "postgres-best-practices",
  name: "postgres-best-practices",
  source: "supabase/agent-skills",
  installs: 18240,
}

const otherSkill = {
  id: "vercel-labs/skills/find-skills",
  slug: "find-skills",
  name: "find-skills",
  source: "vercel-labs/skills",
  installs: 98310,
}

const corsHeaders = {
  "access-control-allow-credentials": "true",
  "access-control-allow-origin": "http://127.0.0.1:5173",
  "access-control-allow-headers": "content-type, x-csrf-token",
}

async function fulfillJson(route: Route, json: unknown, status = 200) {
  await route.fulfill({
    contentType: "application/json",
    headers: corsHeaders,
    json,
    status,
  })
}

async function mockAgentApi(page: Page, catalogReady: Promise<void>) {
  let attached: unknown[] = []

  await page.route(`${apiBaseUrl}/**`, async (route) => {
    const request = route.request()
    const { pathname } = new URL(request.url())

    if (request.method() === "OPTIONS") {
      await route.fulfill({ headers: corsHeaders, status: 204 })
      return
    }
    if (pathname === "/auth/session") {
      await fulfillJson(route, { user_id: "user-1", session_id: "session-1" })
      return
    }
    if (pathname === "/auth/csrf") {
      await fulfillJson(route, { csrf_token: "csrf-token" })
      return
    }
    if (pathname === "/api/v1/agents/agent-1") {
      await fulfillJson(route, { ...agent, skills: attached })
      return
    }
    if (pathname === "/api/v1/skills/curated") {
      await catalogReady
      await fulfillJson(route, { data: [skill, otherSkill] })
      return
    }
    if (
      request.method() === "POST" &&
      pathname === "/api/v1/agents/agent-1/skills"
    ) {
      expect(request.postDataJSON()).toEqual({ skill_id: skill.id })
      attached = [{ provider: "skills.sh", ...skill }]
      await fulfillJson(route, { skill_id: skill.id }, 201)
      return
    }

    await fulfillJson(route, { error: { code: "not_found" } }, 404)
  })
}

test("selecting a skill from the search popover attaches and checks it", async ({
  page,
}) => {
  let releaseCatalog = () => {}
  const catalogReady = new Promise<void>((resolve) => {
    releaseCatalog = resolve
  })
  await mockAgentApi(page, catalogReady)

  await page.goto("/agents/agent-1")
  await page.getByRole("tab", { name: "Skills" }).click()
  await page.getByRole("button", { name: /add skill/i }).click()

  const dialog = page.getByRole("dialog", { name: "Add skills from skills.sh" })
  await expect(dialog.getByRole("status", { name: "Loading" })).toBeVisible()
  releaseCatalog()

  const option = dialog.getByRole("button", { name: /postgres-best-practices/ })
  await expect(option).toHaveAttribute("aria-pressed", "false")
  await expect(dialog.getByTestId("skill-selected-check")).toHaveCount(0)

  const highlight = dialog.getByTestId("sliding-highlight")
  for (const row of [
    option,
    dialog.getByRole("button", { name: /find-skills/ }),
  ]) {
    await row.hover()
    await expect(highlight).toHaveCSS("opacity", "1")
    await expect
      .poll(async () => (await highlight.boundingBox())?.y)
      .toBeCloseTo((await row.boundingBox())!.y, 0)
  }

  await option.click()

  await expect(option).toHaveAttribute("aria-pressed", "true")
  await expect(dialog.getByTestId("skill-selected-check")).toBeVisible()

  await dialog.getByRole("button", { name: "Close" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Add skills" })).toBeVisible()
  await expect(
    page.getByRole("heading", { name: "postgres-best-practices" }),
  ).toBeVisible()
})
