// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ProjectDetailsPage } from "@/app/projects/project-details-page"
import { useProject } from "@/hooks/use-projects"
import { useProjectReviews } from "@/hooks/use-reviews"
import { toast } from "@/components/ui/toast"
import { ApiError, type Project, type Review } from "@/lib/api"

vi.mock("@/hooks/use-projects", () => ({ useProject: vi.fn() }))
vi.mock("@/hooks/use-reviews", () => ({ useProjectReviews: vi.fn() }))
vi.mock("@/components/findings/review-findings", () => ({
  ReviewFindings: ({ review }: { review: Review }) => (
    <p>Findings for {review.id}</p>
  ),
}))
vi.mock("@/components/projects/project-issue-tracking", () => ({
  ProjectIssueTracking: () => <p>Issue tracker settings</p>,
}))
vi.mock("@/components/projects/folder-access-notice", () => ({
  FolderAccessNotice: ({ project }: { project: Project }) => (
    <p>Folder access for {project.id}</p>
  ),
}))
vi.mock("@/components/layout/app-shell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/reviews/review-submission-dialog", () => ({
  ReviewSubmissionDialog: ({ open }: { open: boolean }) =>
    open ? (
      <div role="dialog" aria-label="Start review dialog" />
    ) : null,
}))

const project: Project = {
  id: "project-a",
  name: "Trace",
  source: "github",
  external_repository_id: "123",
  external_repository_connection_id: "connection-a",
  repository_owner: "fortune710",
  repository_name: "trace",
  branch_name: "main",
  repository_visibility: "private",
  imported_at: "2026-10-21T00:00:00Z",
  source_hash: null,
  current_revision: "a".repeat(40),
  category: "productivity",
  auto_create_pull_requests: false,
  created_at: "2026-10-21T00:00:00Z",
  updated_at: "2026-10-21T00:00:00Z",
  archived_at: null,
}

const review: Review = {
  id: "review-a",
  project_id: "project-a",
  source_revision: "a".repeat(40),
  source_snapshot: {
    source_kind: "github",
    source_identifier: "123",
    integrity_algorithm: "git-commit-sha1-v1",
    revision: "a".repeat(40),
    captured_at: "2026-10-21T00:00:00Z",
  },
  status: "queued",
  started_at: null,
  completed_at: null,
  created_at: "2026-10-21T00:00:00Z",
  updated_at: "2026-10-21T00:00:00Z",
  agents: [],
}

const mockedUseProject = vi.mocked(useProject)
const mockedUseProjectReviews = vi.mocked(useProjectReviews)

function LocationProbe() {
  const location = useLocation()

  return <output data-testid="location">{location.search}</output>
}

function renderPage(initialEntry = "/projects/project-a") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/projects/:projectId"
          element={<ProjectDetailsPage />}
        />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  )
}

describe("ProjectDetailsPage", () => {
  beforeEach(() => {
    mockedUseProject.mockReturnValue({
      data: project,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProject>)
    mockedUseProjectReviews.mockReturnValue({
      data: { items: [review], next_offset: null },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("shows project details, review history, and the start review action", () => {
    renderPage()

    expect(screen.getByRole("navigation", { name: "breadcrumb" })).toBeTruthy()
    expect(screen.getByRole("link", { name: "Projects" }).getAttribute("href")).toBe("/projects")
    expect(screen.getByText("Trace", { selector: "[aria-current=page]" })).toBeTruthy()
    expect(screen.getByRole("heading", { name: "Trace" })).toBeTruthy()
    expect(screen.getByText("fortune710/trace")).toBeTruthy()
    expect(screen.getByText("main")).toBeTruthy()
    expect(screen.getByText("Source").closest("dl")?.className).toContain("grid-cols-1")
    expect(screen.getByText("Source").closest("dl")?.className).toContain("sm:grid-cols-2")
    expect(screen.getByText("Source").closest("dl")?.className).toContain("md:grid-cols-4")
    expect(screen.getByText("Source").closest("dl")?.className).not.toContain("rounded-lg")
    expect(screen.getByRole("link", { name: /review review-a/i }).getAttribute("href")).toBe(
      "/reviews/review-a",
    )
    expect(mockedUseProjectReviews).toHaveBeenCalledWith("project-a", 1)

    fireEvent.click(screen.getByRole("button", { name: "Start review" }))
    expect(screen.getByRole("dialog", { name: "Start review dialog" })).toBeTruthy()
  })

  it("says a review in the list is waiting, without capitalizing each word", () => {
    mockedUseProjectReviews.mockReturnValue({
      data: { items: [{ ...review, waiting_for_device: true }], next_offset: null },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)

    renderPage()

    expect(screen.getByText("Waiting for your computer").className).not.toContain("capitalize")
  })

  it("offers to restore folder access on the project page", () => {
    renderPage()

    expect(screen.getByText("Folder access for project-a")).toBeTruthy()
  })

  it("switches to the selected review's findings tab", () => {
    renderPage()

    fireEvent.click(screen.getByRole("tab", { name: "Findings" }))

    expect(screen.getByRole("tabpanel", { name: "Findings" })).toBeTruthy()
    expect(screen.getByText("Findings for review-a")).toBeTruthy()
    expect(screen.queryByRole("link", { name: /review review-a/i })).toBeNull()
  })

  it("shows the project Issues tab", () => {
    renderPage()

    fireEvent.click(screen.getByRole("tab", { name: "Issues" }))

    expect(screen.getByRole("tabpanel", { name: "Issues" })).toBeTruthy()
    expect(screen.getByText("Issue tracker settings")).toBeTruthy()
  })

  it("shows a findings-shaped skeleton while project reviews load", () => {
    mockedUseProjectReviews.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)

    renderPage()
    fireEvent.click(screen.getByRole("tab", { name: "Findings" }))

    const skeleton = screen.getByLabelText("Loading project findings")
    expect(skeleton).toBeTruthy()
    expect(skeleton.querySelector(".sm\\:grid-cols-2")).toBeTruthy()
    expect(skeleton.querySelector(".lg\\:grid-cols-4")).toBeTruthy()
  })

  it("clears finding filters and pagination when selecting another review", () => {
    const secondReview: Review = {
      ...review,
      id: "review-b",
    }
    mockedUseProjectReviews.mockReturnValue({
      data: { items: [review, secondReview], next_offset: null },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)

    renderPage(
      "/projects/project-a?finding_category=security&finding_severity=high&finding_status=open&finding_agent=agent-a&finding_page=2",
    )
    fireEvent.click(screen.getByRole("tab", { name: "Findings" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Review" }), {
      target: { value: "review-b" },
    })

    expect(screen.getByText("Findings for review-b")).toBeTruthy()
    expect(screen.getByTestId("location").textContent).toBe("")
  })

  it("uses the API project ID for a desktop-cached project", () => {
    mockedUseProject.mockReturnValue({
      data: { ...project, id: "api:account-a:project-a", api_project_id: "project-a" },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProject>)

    renderPage()

    expect(mockedUseProjectReviews).toHaveBeenCalledWith("project-a", 1)
  })

  it("moves through review history pages", () => {
    mockedUseProjectReviews.mockReturnValue({
      data: { items: [review], next_offset: 10 },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)

    renderPage()
    fireEvent.click(screen.getByRole("button", { name: "Next" }))

    expect(mockedUseProjectReviews).toHaveBeenCalledWith("project-a", 2)
  })

  function failProject(data: Project | undefined, status: number) {
    mockedUseProject.mockReturnValue({
      data,
      error: new ApiError(status, {}),
      isLoading: false,
      isError: true,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProject>)
  }

  it("keeps a loaded project on screen when a refresh fails", () => {
    const add = vi.spyOn(toast, "add")
    failProject(project, 500)

    renderPage()

    expect(screen.getByRole("heading", { name: "Trace" })).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't refresh this project" }),
    )
  })

  it("replaces the page when the first load fails", () => {
    failProject(undefined, 500)

    renderPage()

    expect(screen.getByRole("heading", { name: "Couldn't load this project" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy()
    expect(screen.queryByRole("navigation", { name: "breadcrumb" })).toBeNull()
  })

  it("drops a loaded project that the server says is gone", () => {
    failProject(project, 404)

    renderPage()

    expect(screen.getByRole("heading", { name: "Project not found" })).toBeTruthy()
    expect(screen.queryByRole("heading", { name: "Trace" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })

  it("shows a review-load error instead of an empty state after a failed refetch", () => {
    mockedUseProjectReviews.mockReturnValue({
      data: { items: [], next_offset: null },
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useProjectReviews>)

    renderPage()

    expect(screen.getByText("Couldn't load this project’s reviews")).toBeTruthy()
    expect(screen.queryByText("No reviews yet")).toBeNull()
  })
})
